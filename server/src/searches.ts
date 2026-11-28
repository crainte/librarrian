import { db } from "./db.ts";
import { VISIBLE } from "./findings.ts";

/**
 * Limits on how much librarrian asks an arr to search for. Searching everything at once would hammer indexers and private
 * trackers, so a search takes a small batch, never repeats an item inside the cooldown, and gives up on an item after a
 * set number of tries. Nothing in this file talks to an arr: it only decides what is eligible and in what order.
 */
export interface SearchLimits { batch: number; cooldownDays: number; maxAttempts: number }
const DEFAULTS: SearchLimits = { batch: 5, cooldownDays: 7, maxAttempts: 5 };
const RANGE = { batch: [1, 50], cooldownDays: [1, 90], maxAttempts: [1, 100] } as const;
const clamp = (n: number, key: keyof SearchLimits, fallback: number) =>
  Number.isFinite(n) ? Math.min(RANGE[key][1], Math.max(RANGE[key][0], Math.round(n))) : fallback;

export function searchLimits(): SearchLimits {
  const v = new Map(db.prepare("SELECT key, value FROM settings WHERE key LIKE 'search.%'").all().map((r) => [String(r.key), Number(r.value)]));
  const get = (k: keyof SearchLimits) => clamp(v.get(`search.${k}`) ?? DEFAULTS[k], k, DEFAULTS[k]);
  return { batch: get("batch"), cooldownDays: get("cooldownDays"), maxAttempts: get("maxAttempts") };
}

export function setSearchLimits(p: Partial<SearchLimits>): SearchLimits {
  const cur = searchLimits();
  const next: SearchLimits = {
    batch: clamp(p.batch ?? cur.batch, "batch", cur.batch),
    cooldownDays: clamp(p.cooldownDays ?? cur.cooldownDays, "cooldownDays", cur.cooldownDays),
    maxAttempts: clamp(p.maxAttempts ?? cur.maxAttempts, "maxAttempts", cur.maxAttempts),
  };
  const up = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  for (const k of Object.keys(next) as (keyof SearchLimits)[]) up.run(`search.${k}`, String(next[k]));
  return next;
}

export type SearchStatus = "ready" | "cooling" | "excluded";
export interface ItemState {
  attempts: number; lastAt: number | null; manual: boolean;
  /** Why it is not searched, when it is excluded: you chose it, or it has been tried the maximum number of times. */
  excludedBy: "you" | "attempts" | null;
  status: SearchStatus; nextEligible: number | null;
}

/**
 * Attempts are searches librarrian made for the item since it was last restored. They are counted from the replacements log,
 * and an item being "excluded after N tries" is worked out from that count each time, so raising N brings items back.
 */
function statesFor(instanceId: string, limits: SearchLimits, nowMs: number): (subject: number) => ItemState {
  const stateRows = new Map(db.prepare("SELECT subject, manual FROM search_state WHERE instance_id = ?").all(instanceId).map((r) => [Number(r.subject), Number(r.manual) === 1]));
  const attempts = new Map(db.prepare(`SELECT r.subject, COUNT(*) AS n FROM replacements r
      LEFT JOIN search_state s ON s.instance_id = r.instance_id AND s.subject = r.subject
      WHERE r.instance_id = ? AND r.fix_id = 'search-missing' AND r.started_at > COALESCE(s.baseline_at, '')
      GROUP BY r.subject`).all(instanceId).map((r) => [Number(r.subject), Number(r.n)]));
  const last = new Map(db.prepare("SELECT subject, MAX(started_at) AS at FROM replacements WHERE instance_id = ? AND fix_id = 'search-missing' GROUP BY subject")
    .all(instanceId).map((r) => [Number(r.subject), Date.parse(String(r.at))]));
  const cooldownMs = limits.cooldownDays * 86400_000;
  return (subject) => {
    const n = attempts.get(subject) ?? 0, lastAt = last.get(subject) ?? null, manual = stateRows.get(subject) ?? false;
    const excludedBy = manual ? "you" : n >= limits.maxAttempts ? "attempts" : null;
    const coolUntil = lastAt !== null ? lastAt + cooldownMs : null;
    const status: SearchStatus = excludedBy ? "excluded" : coolUntil !== null && coolUntil > nowMs ? "cooling" : "ready";
    return { attempts: n, lastAt, manual, excludedBy, status, nextEligible: status === "cooling" ? coolUntil : null };
  };
}

/** Never-searched items first, then the ones searched longest ago, so every run reaches new ground. Ties keep the caller's order. */
const byOldestSearch = (a: ItemState, b: ItemState) => (a.lastAt ?? 0) - (b.lastAt ?? 0);

export interface Batch<T> { batch: T[]; cooling: number; excluded: number; waiting: number; limits: SearchLimits }

/** Choose what to search now from what is missing. */
export function pickBatch<T extends { subject: number }>(instanceId: string, rows: T[], nowMs = Date.now()): Batch<T> {
  const limits = searchLimits();
  const state = statesFor(instanceId, limits, nowMs);
  const withState = rows.map((r) => ({ r, s: state(r.subject) }));
  const ready = withState.filter((x) => x.s.status === "ready").sort((a, b) => byOldestSearch(a.s, b.s));
  const batch = ready.slice(0, limits.batch).map((x) => x.r);
  return {
    batch, limits, waiting: ready.length - batch.length,
    cooling: withState.filter((x) => x.s.status === "cooling").length,
    excluded: withState.filter((x) => x.s.status === "excluded").length,
  };
}

// Fixed text built once from constants (VISIBLE is a fixed fragment); no request value is ever spliced into it.
const QUEUE_SQL = "SELECT f.instance_id, f.file_ext_id, f.location, f.reason, i.name, i.kind, i.url, m.link_slug " +
  "FROM findings f JOIN instances i ON i.id = f.instance_id " +
  "LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id " +
  "WHERE f.resolved_at IS NULL AND f.check_id = 'missing-media' AND i.enabled = 1 AND " + VISIBLE("f") + " " +
  "ORDER BY f.instance_id, f.id";

export interface QueueItem {
  instanceId: string; instanceName: string; kind: string; url: string; slug: string | null;
  subject: number; location: string; reason: string;
  attempts: number; lastSearchedAt: string | null; status: "queued" | "cooling" | "excluded";
  /** 1-based place in this instance's order of search, for queued items. */
  position: number | null; nextEligible: string | null; excludedBy: "you" | "attempts" | null;
}

/** Every open missing-media finding with where it stands in the order of search. Queued first, then cooling, then excluded. */
export function searchQueue(nowMs = Date.now()): { items: QueueItem[]; limits: SearchLimits } {
  const limits = searchLimits();
  const rows = db.prepare(QUEUE_SQL).all();
  const byInstance = new Map<string, typeof rows>();
  for (const r of rows) byInstance.set(String(r.instance_id), [...(byInstance.get(String(r.instance_id)) ?? []), r]);

  const out: QueueItem[] = [];
  for (const [instanceId, list] of byInstance) {
    const state = statesFor(instanceId, limits, nowMs);
    const items = list.map((r) => ({ r, s: state(Number(r.file_ext_id)) }));
    const ready = items.filter((x) => x.s.status === "ready").sort((a, b) => byOldestSearch(a.s, b.s));
    const place = new Map(ready.map((x, i) => [x, i + 1]));
    for (const x of items) {
      out.push({
        instanceId, instanceName: String(x.r.name), kind: String(x.r.kind), url: String(x.r.url ?? ""), slug: x.r.link_slug === null ? null : String(x.r.link_slug),
        subject: Number(x.r.file_ext_id), location: String(x.r.location), reason: String(x.r.reason),
        attempts: x.s.attempts, lastSearchedAt: x.s.lastAt === null ? null : new Date(x.s.lastAt).toISOString(),
        status: x.s.status === "ready" ? "queued" : x.s.status, position: place.get(x) ?? null,
        nextEligible: x.s.nextEligible === null ? null : new Date(x.s.nextEligible).toISOString(), excludedBy: x.s.excludedBy,
      });
    }
  }
  const rank = { queued: 0, cooling: 1, excluded: 2 } as const;
  // Queued items interleave by place in line (everyone's first, then everyone's second...), so each run's batch sits together at the top.
  out.sort((a, b) => rank[a.status] - rank[b.status] || (a.position ?? 0) - (b.position ?? 0) || a.instanceName.localeCompare(b.instanceName)
    || (a.nextEligible ?? "").localeCompare(b.nextEligible ?? "") || b.attempts - a.attempts);
  return { items: out, limits };
}

/** Stop (or resume) searching for one item. Resuming also gives it a fresh set of tries. */
export function setExcluded(instanceId: string, subject: number, excluded: boolean) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO search_state (instance_id, subject, manual, baseline_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (instance_id, subject) DO UPDATE SET manual = excluded.manual, baseline_at = CASE WHEN excluded.manual = 0 THEN excluded.baseline_at ELSE search_state.baseline_at END`)
    .run(instanceId, subject, excluded ? 1 : 0, excluded ? null : now);
}
