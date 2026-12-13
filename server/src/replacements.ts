import { db } from "./db.ts";
import { get, type Kind, type Target } from "./arr.ts";
import { isTorrentKind, torrentsByHash, torrentState } from "./torrents.ts";

/**
 * Following replacements. When a fix asks an arr to search for something, one row per episode or movie is recorded here.
 * Where each one has got to is read live from the arr's download queue and history, then enriched from the torrent client.
 * Nothing in this file writes to an arr or to qBittorrent.
 */

const KEEP_DAYS = 14;
/** How long a search can run before "nothing yet" is a fair thing to say. Searches ask every indexer and can be slow. */
const SEARCH_GRACE_MS = 15 * 60_000;
/** Librarrian's own blocklist step marks the old release failed. That is not a replacement failing. */
const OWN_FAILURE = "Manually marked as failed";

export function trackReplacements(instanceId: string, fixId: string, location: string, startedAt: string, items: { subject: number; label: string }[]) {
  const ins = db.prepare("INSERT INTO replacements (started_at, fix_id, instance_id, location, label, subject) VALUES (?,?,?,?,?,?)");
  db.exec("BEGIN");
  try {
    for (const it of items) ins.run(startedAt, fixId, instanceId, location, it.label.slice(0, 200), it.subject);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---- classification (pure, so it can be tested with fixtures) ----

export interface QueueRec {
  id: number; episodeId?: number; movieId?: number; downloadId?: string; title?: string; status?: string;
  trackedDownloadStatus?: string; trackedDownloadState?: string; size?: number; sizeleft?: number; timeleft?: string;
  protocol?: string; downloadClient?: string; indexer?: string; errorMessage?: string; added?: string;
  statusMessages?: { title?: string; messages?: string[] }[];
}
export interface HistRec {
  id: number; episodeId?: number; movieId?: number; eventType: string; date: string; sourceTitle?: string; downloadId?: string;
  data?: { indexer?: string; downloadClient?: string; downloadClientName?: string; message?: string; protocol?: string };
}

export type ReplState = "searching" | "nothing" | "downloading" | "waiting" | "blocked" | "failed" | "grabbed" | "imported" | "unknown";
export interface Status {
  state: ReplState; text: string; progress: number | null; release: string | null; indexer: string | null;
  client: string | null; protocol: string | null; at: string | null; downloadId: string | null;
}

const blank: Status = { state: "unknown", text: "", progress: null, release: null, indexer: null, client: null, protocol: null, at: null, downloadId: null };
const messagesOf = (q: QueueRec): string =>
  q.errorMessage ?? (q.statusMessages ?? []).flatMap((m) => [m.title, ...(m.messages ?? [])]).filter((x): x is string => !!x).join(" · ");

function fromQueue(q: QueueRec, arr: string): Status {
  const base: Status = { ...blank, release: q.title ?? null, indexer: q.indexer ?? null, client: q.downloadClient ?? null, protocol: q.protocol ?? null, downloadId: q.downloadId ?? null, at: q.added ?? null };
  const state = q.trackedDownloadState ?? "", status = q.status ?? "", why = messagesOf(q);
  const progress = q.size && q.size > 0 ? Math.max(0, Math.min(1, (q.size - (q.sizeleft ?? 0)) / q.size)) : null;
  if (state === "importBlocked" || state === "importFailed") return { ...base, state: "blocked", progress: 1, text: `Downloaded, but ${arr} cannot import it${why ? `: ${why}` : "."}` };
  if (status === "failed" || state === "downloadFailed" || state === "failedPending") return { ...base, state: "failed", progress, text: `Download failed${why ? `: ${why}` : "."}` };
  if (state === "importPending" || state === "importing" || status === "completed") return { ...base, state: "waiting", progress: 1, text: `Downloaded, waiting for ${arr} to import it.` };
  if (status === "paused") return { ...base, state: "downloading", progress, text: "Paused in the download client." };
  if (status === "queued") return { ...base, state: "downloading", progress, text: "Queued in the download client." };
  if (status === "delay") return { ...base, state: "downloading", progress: null, text: "Found, but held back by a release delay." };
  const pct = progress === null ? "" : ` ${Math.round(progress * 100)}%`;
  const left = q.timeleft && q.timeleft !== "00:00:00" ? `, ${q.timeleft} left` : "";
  return { ...base, state: "downloading", progress, text: `Downloading${pct}${left}${status === "warning" && why ? `. Warning: ${why}` : ""}` };
}

/** Where one episode or movie has got to. `queue` and `hist` hold only the records for that item. */
export function classify(startedAt: string, nowMs: number, queue: QueueRec[], hist: HistRec[], arr: string): Status {
  const since = Date.parse(startedAt) - 60_000;
  const events = hist
    .filter((h) => Date.parse(h.date) >= since && ["grabbed", "downloadFolderImported", "downloadFailed"].includes(h.eventType)
      && !(h.eventType === "downloadFailed" && h.data?.message === OWN_FAILURE))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || b.id - a.id);
  const top = events[0];
  const grabFor = (id?: string) => (id ? events.find((e) => e.eventType === "grabbed" && e.downloadId === id) : undefined);

  if (top?.eventType === "downloadFolderImported") {
    const g = grabFor(top.downloadId);
    return { ...blank, state: "imported", text: `Imported into ${arr}.`, release: top.sourceTitle ?? null, indexer: g?.data?.indexer ?? null,
      client: g?.data?.downloadClientName ?? g?.data?.downloadClient ?? null, protocol: g?.data?.protocol ?? null, at: top.date, downloadId: top.downloadId ?? null };
  }
  const q = [...queue].sort((a, b) => Date.parse(b.added ?? "") - Date.parse(a.added ?? ""))[0];
  if (q) return fromQueue(q, arr);
  if (top?.eventType === "grabbed") {
    return { ...blank, state: "grabbed", text: `${arr} grabbed a release, but it is no longer in the queue and was not imported. It may have been removed.`,
      release: top.sourceTitle ?? null, indexer: top.data?.indexer ?? null, client: top.data?.downloadClientName ?? top.data?.downloadClient ?? null, protocol: top.data?.protocol ?? null, at: top.date, downloadId: top.downloadId ?? null };
  }
  if (top?.eventType === "downloadFailed") {
    return { ...blank, state: "failed", text: `The download failed${top.data?.message ? `: ${top.data.message}` : "."}`, release: top.sourceTitle ?? null, at: top.date, downloadId: top.downloadId ?? null };
  }
  if (nowMs - Date.parse(startedAt) < SEARCH_GRACE_MS) return { ...blank, state: "searching", text: `${arr} is searching.` };
  return { ...blank, state: "nothing", text: `${arr} has not grabbed anything since the search started.` };
}

// ---- live view ----

interface Row { id: number; started_at: string; fix_id: string; instance_id: string; location: string; label: string; subject: number }
interface InstRow { id: string; kind: Kind; name: string; url: string; api_key: string; username: string }

export interface TorrentView {
  name: string; state: string; progress: number; ratio: number; uploaded: number; seedingSecs: number; seeds: number; tags: string; instanceName: string;
}
export interface ReplacementView {
  id: number; startedAt: string; fixId: string; instanceName: string; kind: Kind; location: string; label: string; status: Status; torrent: TorrentView | null;
  /** For a backfill search: which attempt at this title it was (1 = first). */
  attempt: number;
}

const HASH = /^[0-9a-f]{40}$/i;

async function fetchQueue(t: Target): Promise<QueueRec[]> {
  const all: QueueRec[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await get<{ totalRecords: number; records: QueueRec[] }>(t, `/api/v3/queue?page=${page}&pageSize=500`, 30000);
    all.push(...res.records);
    if (all.length >= res.totalRecords || res.records.length === 0) break;
  }
  return all;
}

type Listing = { items: ReplacementView[]; warnings: string[] };
let cache: { at: number; value: Listing } | null = null;
let inflight: Promise<Listing> | null = null;
let generation = 0;

/**
 * History kept in memory per instance. Sonarr takes seconds to list a few days of history, so the first load fetches it all
 * and every later load asks only for events since the last look (with a few minutes of overlap, merged by id).
 */
const OVERLAP_MS = 300_000;
const histories = new Map<string, { from: number; fetchedAt: number; events: Map<number, HistRec> }>();

async function historyOf(instanceId: string, t: Target, oldest: string): Promise<HistRec[]> {
  const need = Date.parse(oldest) - OVERLAP_MS;
  let h = histories.get(instanceId);
  // Start over if there is nothing yet, or an older replacement now needs history we never fetched.
  if (!h || h.from > need) { h = { from: need, fetchedAt: 0, events: new Map() }; histories.set(instanceId, h); }
  const since = h.fetchedAt > 0 ? h.fetchedAt - OVERLAP_MS : need;
  const startedAt = Date.now();
  const recs = await get<HistRec[]>(t, `/api/v3/history/since?date=${encodeURIComponent(new Date(since).toISOString())}`, 60000);
  for (const r of recs) h.events.set(r.id, r);
  h.fetchedAt = startedAt;
  // Forget what no tracked replacement can need any more.
  for (const [id, r] of h.events) if (Date.parse(r.date) < need) h.events.delete(id);
  return [...h.events.values()];
}

/** Every tracked replacement from the last two weeks, with its live status. Cached for a few seconds. */
/** One load at a time: requests that arrive while it runs share its answer instead of each asking the arrs again. */
export function listReplacements(): Promise<Listing> {
  if (cache && Date.now() - cache.at < 8000) return Promise.resolve(cache.value);
  inflight ??= loadReplacements().finally(() => { inflight = null; });
  return inflight;
}

async function loadReplacements(): Promise<Listing> {
  const gen = generation;
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400_000).toISOString();
  // SAFETY: the SELECT lists exactly the columns of Row.
  const rows = db.prepare("SELECT id, started_at, fix_id, instance_id, location, label, subject FROM replacements WHERE started_at > ? ORDER BY started_at DESC, id").all(cutoff) as unknown as Row[];
  const warnings: string[] = [];
  const now = Date.now();
  // SAFETY: the SELECT lists exactly the columns of InstRow; kind is constrained by the table to Kind values.
  const insts = new Map((db.prepare("SELECT id, kind, name, url, api_key, username FROM instances").all() as unknown as InstRow[]).map((i) => [i.id, i]));

  const statusOf = new Map<number, Status>();
  for (const instanceId of new Set(rows.map((r) => r.instance_id))) {
    const inst = insts.get(instanceId);
    const mine = rows.filter((r) => r.instance_id === instanceId);
    if (!inst) continue;
    const t: Target = { kind: inst.kind, url: inst.url, apiKey: inst.api_key };
    const key = inst.kind === "sonarr" ? "episodeId" : "movieId";
    try {
      const oldest = mine.reduce((m, r) => (r.started_at < m ? r.started_at : m), mine[0].started_at);
      const [queue, hist] = await Promise.all([fetchQueue(t), historyOf(instanceId, t, oldest)]);
      const qBy = new Map<number, QueueRec[]>(), hBy = new Map<number, HistRec[]>();
      for (const q of queue) { const k = q[key]; if (k !== undefined) qBy.set(k, [...(qBy.get(k) ?? []), q]); }
      for (const h of hist) { const k = h[key]; if (k !== undefined) hBy.set(k, [...(hBy.get(k) ?? []), h]); }
      for (const r of mine) statusOf.set(r.id, classify(r.started_at, now, qBy.get(r.subject) ?? [], hBy.get(r.subject) ?? [], inst.name));
    } catch (e) {
      warnings.push(`${inst.name}: ${(e as Error).message}`);
      for (const r of mine) statusOf.set(r.id, { ...blank, text: `Could not ask ${inst.name}: ${(e as Error).message}` });
    }
  }

  // A title searched again and again has one row per search, and the arr history cannot say which search found it.
  // An event that happened after a later search started belongs to that later search, so earlier rows get "nothing".
  const attemptOf = new Map<number, number>();
  const searches = new Map<string, Row[]>();
  for (const r of rows) if (r.fix_id === "search-missing") searches.set(`${r.instance_id}:${r.subject}`, [...(searches.get(`${r.instance_id}:${r.subject}`) ?? []), r]);
  for (const list of searches.values()) {
    list.sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id);
    list.forEach((r, i) => {
      attemptOf.set(r.id, i + 1);
      const next = list[i + 1], st = statusOf.get(r.id);
      if (next && st?.at && Date.parse(st.at) >= Date.parse(next.started_at)) {
        statusOf.set(r.id, { ...blank, state: "nothing", text: "This search found nothing. The title was searched again later." });
      }
    });
  }

  // Torrent details from the torrent client, for anything whose download id is a torrent hash.
  const hashes = [...new Set([...statusOf.values()].map((s) => s.downloadId).filter((d): d is string => !!d && HASH.test(d)))];
  const torrents = new Map<string, TorrentView>();
  if (hashes.length > 0) {
    for (const q of insts.values()) {
      if (!isTorrentKind(q.kind)) continue;
      const enabled = db.prepare("SELECT enabled FROM instances WHERE id = ?").get(q.id);
      if (!enabled || !enabled.enabled) continue;
      try {
        for (const x of await torrentsByHash({ kind: q.kind, url: q.url, apiKey: q.api_key, username: q.username }, hashes)) {
          torrents.set(x.hash.toLowerCase(), { name: x.name, state: torrentState(x.state), progress: x.progress, ratio: x.ratio, uploaded: x.uploaded, seedingSecs: x.seeding_time, seeds: x.num_seeds, tags: x.tags, instanceName: q.name });
        }
      } catch (e) {
        warnings.push(`${q.name}: ${(e as Error).message}`);
      }
    }
  }

  const items = rows.flatMap((r): ReplacementView[] => {
    const inst = insts.get(r.instance_id), status = statusOf.get(r.id);
    if (!inst || !status) return [];
    return [{
      id: r.id, startedAt: r.started_at, fixId: r.fix_id, instanceName: inst.name, kind: inst.kind, location: r.location, label: r.label, status,
      torrent: status.downloadId ? torrents.get(status.downloadId.toLowerCase()) ?? null : null,
      attempt: attemptOf.get(r.id) ?? 1,
    }];
  });
  const value = { items, warnings };
  // A fix that ran while this load was in flight has already invalidated it; do not cache the stale answer.
  if (gen === generation) cache = { at: Date.now(), value };
  return value;
}

export const forgetReplacementCache = () => { cache = null; generation++; };

// ---- catching up on replacements run before tracking existed ----

/**
 * The History log records each Replace that was run, and the findings it resolved name the files. For Sonarr the old file
 * names carry SxxEyy, which maps back to episodes. Rows are added only where a title has none yet, so this is safe to repeat.
 */
export async function backfillPastReplacements(): Promise<number> {
  const events = db.prepare("SELECT at, title, instance_name FROM events WHERE category = 'fix' AND status = 'ok' AND title LIKE 'Replace files: %'").all();
  let added = 0;
  for (const ev of events) {
    const location = String(ev.title).slice("Replace files: ".length);
    // SAFETY: the SELECT lists columns of InstRow (username is not read here); kind is constrained by the table.
    const inst = db.prepare("SELECT id, kind, name, url, api_key FROM instances WHERE name = ? AND kind IN ('sonarr','radarr')").get(String(ev.instance_name)) as unknown as InstRow | undefined;
    if (!inst) continue;
    if (db.prepare("SELECT 1 FROM replacements WHERE instance_id = ? AND location = ? AND fix_id = 'replace-file' LIMIT 1").get(inst.id, location)) continue;
    const at = Date.parse(String(ev.at));
    const found = db.prepare(`SELECT path, media_ext_id FROM findings WHERE instance_id = ? AND check_id = 'original-audio' AND location = ?
        AND resolved_at BETWEEN ? AND ?`).all(inst.id, location, new Date(at - 30 * 60_000).toISOString(), new Date(at + 60_000).toISOString());
    if (found.length === 0) continue;
    const items: { subject: number; label: string }[] = [];
    if (inst.kind === "radarr") {
      for (const f of found) items.push({ subject: Number(f.media_ext_id), label: String(f.path ?? "").split("/").pop() ?? location });
    } else {
      const t: Target = { kind: inst.kind, url: inst.url, apiKey: inst.api_key };
      const seriesIds = [...new Set(found.map((f) => Number(f.media_ext_id)))];
      for (const sid of seriesIds) {
        const eps = await get<{ id: number; seasonNumber: number; episodeNumber: number }[]>(t, `/api/v3/episode?seriesId=${sid}`, 60000);
        for (const f of found.filter((x) => Number(x.media_ext_id) === sid)) {
          const name = String(f.path ?? "").split("/").pop() ?? "";
          const m = /S(\d+)E(\d+)/i.exec(name);
          const ep = m ? eps.find((e) => e.seasonNumber === Number(m[1]) && e.episodeNumber === Number(m[2])) : undefined;
          if (ep) items.push({ subject: ep.id, label: name });
        }
      }
    }
    if (items.length > 0) { trackReplacements(inst.id, "replace-file", location, String(ev.at), items); added += items.length; }
  }
  return added;
}

