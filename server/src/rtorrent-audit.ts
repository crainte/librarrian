import { db } from "./db.ts";
import { hashId, recordFindings } from "./findings.ts";
import { ruleSeverity } from "./rules.ts";
import { pool, type Target } from "./arr.ts";
import { rtorrentCleanupTorrents, rtorrentTrackerHosts, type CleanupTorrent } from "./rtorrent.ts";

export type Field = "ratio" | "ageDays" | "sizeGiB" | "label" | "tracker" | "state";
export interface Condition { type: "condition"; field: Field; operator: "gte" | "lte" | "eq" | "neq"; value: number | string }
export interface Group { type: "group"; mode: "all" | "any"; children: RuleNode[] }
export type RuleNode = Group | Condition;
export interface AuditRule { id: string; name: string; enabled: boolean; root: Group }
export interface AuditConfig { enabled: boolean; rules: AuditRule[] }
export interface AuditItem { hash: string; name: string; ratio: number | null; ageDays: number | null; label: string | null; matchedRules: string[] }
const defaults: AuditConfig = { enabled: false, rules: [] };
const running = new Set<string>();
const RULE_ID = "torrent-cleanup";

/** Bound hostile payloads and reject empty groups, invalid operators and credentials in tracker conditions. */
export function validAuditConfig(v: unknown): v is AuditConfig {
  if (!v || typeof v !== "object") return false;
  const c = v as Partial<AuditConfig>;
  if (typeof c.enabled !== "boolean" || !Array.isArray(c.rules) || c.rules.length > 100) return false;
  let count = 0;
  const validNode = (n: unknown, depth: number): boolean => {
    if (!n || typeof n !== "object" || ++count > 512) return false;
    const x = n as Record<string, unknown>;
    if (x.type === "group" && depth > 64) return false;
    if (x.type === "group") return (x.mode === "all" || x.mode === "any") && Array.isArray(x.children) && x.children.length > 0 && x.children.every((child) => validNode(child, depth + 1));
    if (x.type !== "condition") return false;
    if (x.field === "ratio" || x.field === "ageDays" || x.field === "sizeGiB") return (x.operator === "gte" || x.operator === "lte") && typeof x.value === "number" && Number.isFinite(x.value) && x.value >= 0 && x.value <= 1e12;
    if (x.operator !== "eq" && x.operator !== "neq") return false;
    if (x.field === "state") return x.value === "active" || x.value === "stopped";
    if (x.field === "label") return typeof x.value === "string" && x.value.length <= 500;
    if (x.field === "tracker") return typeof x.value === "string" && x.value.length > 0 && x.value.length <= 253 && /^[a-z0-9.-]+$/i.test(x.value) && !x.value.startsWith(".") && !x.value.endsWith(".");
    return false;
  };
  if (c.enabled && !c.rules.some((r) => r && r.enabled === true)) return false;
  const ids = new Set<string>();
  for (const r of c.rules) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id || r.id.length > 100 || ids.has(r.id) || typeof r.name !== "string" || !r.name.trim() || r.name.length > 120 || typeof r.enabled !== "boolean" || r.root?.type !== "group" || !validNode(r.root, 1)) return false;
    ids.add(r.id);
  }
  return true;
}

/** Translate the earlier fixed AND settings without changing their meaning or silently enabling new rules. */
export function configOf(raw: unknown): AuditConfig {
  try {
    const c: unknown = JSON.parse(String(raw));
    if (validAuditConfig(c)) return c;
    if (!c || typeof c !== "object") return defaults;
    const old = c as Record<string, unknown>;
    if (typeof old.enabled !== "boolean" || typeof old.minRatio !== "number" || !Number.isFinite(old.minRatio) || old.minRatio < 0 || typeof old.minAgeDays !== "number" || !Number.isFinite(old.minAgeDays) || old.minAgeDays < 0 || typeof old.includeLabel !== "string" || typeof old.excludeLabels !== "string") return defaults;
    const children: RuleNode[] = [
      { type: "condition", field: "ratio", operator: "gte", value: old.minRatio },
      { type: "condition", field: "ageDays", operator: "gte", value: old.minAgeDays },
    ];
    if (old.includeLabel) children.push({ type: "condition", field: "label", operator: "eq", value: old.includeLabel });
    for (const label of old.excludeLabels.split(",").map((s) => s.trim()).filter(Boolean)) children.push({ type: "condition", field: "label", operator: "neq", value: label });
    const converted: AuditConfig = { enabled: old.enabled, rules: [{ id: "legacy", name: "Existing criteria", enabled: true, root: { type: "group", mode: "all", children } }] };
    return validAuditConfig(converted) ? converted : defaults;
  } catch { return defaults; }
}

type Verdict = boolean | null;
function conditionValue(c: Condition, t: CleanupTorrent, nowSec: number): Verdict {
  if (c.field === "tracker") {
    if (!t.trackers || typeof c.value !== "string") return null;
    const found = t.trackers.hosts.includes(c.value.toLowerCase());
    if (!found && !t.trackers.complete) return null;
    return c.operator === "eq" ? found : !found;
  }
  const value = c.field === "ratio" ? t.ratio : c.field === "ageDays" ? (t.finishedAt !== null && t.finishedAt <= nowSec ? (nowSec - t.finishedAt) / 86400 : null)
    : c.field === "sizeGiB" ? (t.sizeBytes === null ? null : t.sizeBytes / 1073741824)
    : c.field === "label" ? t.label : t.active === null ? null : t.active ? "active" : "stopped";
  if (value === null) return null;
  if (typeof value === "number" && typeof c.value === "number") return c.operator === "gte" ? value >= c.value : value <= c.value;
  if (typeof value === "string" && typeof c.value === "string") return c.operator === "eq" ? value === c.value : value !== c.value;
  return null;
}

/** Three-valued AND/OR: a decisive result wins over unknown evidence. */
export function evaluateRule(node: RuleNode, torrent: CleanupTorrent, nowSec: number): Verdict {
  if (node.type === "condition") return conditionValue(node, torrent, nowSec);
  let unknown = false;
  for (const child of node.children) {
    const result = evaluateRule(child, torrent, nowSec);
    if (result === null) unknown = true;
    else if (node.mode === "all" && !result) return false;
    else if (node.mode === "any" && result) return true;
  }
  return unknown ? null : node.mode === "all";
}

/** Only complete torrents are candidates. Unknown fields never become a match by default. */
export function selectCleanup(torrents: CleanupTorrent[], config: AuditConfig, nowSec: number): { items: AuditItem[]; unknown: number; unknownHashes: string[] } {
  const items: AuditItem[] = [];
  const unknownHashes: string[] = [];
  let unknown = 0;
  const rules = config.rules.filter((r) => r.enabled);
  for (const t of torrents) {
    if (t.complete === false || rules.length === 0) continue;
    if (t.complete === null || !t.hash || !t.name) { unknown++; if (t.hash) unknownHashes.push(t.hash); continue; }
    const evaluations = rules.map((r) => ({ name: r.name, result: evaluateRule(r.root, t, nowSec) }));
    const matchedRules = evaluations.filter((x) => x.result === true).map((x) => x.name);
    if (matchedRules.length) items.push({ hash: t.hash, name: t.name, ratio: t.ratio,
      ageDays: t.finishedAt !== null && t.finishedAt <= nowSec ? (nowSec - t.finishedAt) / 86400 : null, label: t.label, matchedRules });
    else if (evaluations.some((x) => x.result === null)) { unknown++; unknownHashes.push(t.hash); }
  }
  return { items, unknown, unknownHashes };
}

export function listRtorrentAudits() {
  return db.prepare(`SELECT i.id, i.name, a.config, a.last_run, a.results, a.unknown
    FROM instances i LEFT JOIN rtorrent_audits a ON a.instance_id = i.id WHERE i.kind = 'rtorrent' ORDER BY i.name`).all().map((r) => {
    let items: unknown = [];
    try { items = JSON.parse(String(r.results ?? "[]")); } catch { /* damaged snapshot */ }
    // Older snapshots predate matchedRules; their results were produced by the single legacy rule.
    const normalized = Array.isArray(items) ? items.map((item) => item && typeof item === "object" ? { ...item, matchedRules: Array.isArray(item.matchedRules) ? item.matchedRules : ["Existing criteria"] } : item) : [];
    return { instanceId: String(r.id), instanceName: String(r.name), ...configOf(r.config), lastRun: r.last_run ?? null,
      items: normalized, unknown: Number(r.unknown ?? 0) };
  });
}

/** The saved match for one torrent, for display next to its issue. Null when the audit has since been cleared. */
export function torrentMatches(instanceId: string): Map<string, AuditItem> {
  const row = db.prepare("SELECT results FROM rtorrent_audits WHERE instance_id = ?").get(instanceId);
  try {
    const items: unknown = JSON.parse(String(row?.results ?? "[]"));
    return new Map(Array.isArray(items) ? items.filter((i): i is AuditItem => !!i && typeof i.name === "string").map((i) => [i.name, i]) : []);
  } catch { return new Map(); }
}

export function saveRtorrentAudit(id: string, config: AuditConfig) {
  db.prepare(`INSERT INTO rtorrent_audits (instance_id, config) VALUES (?, ?)
    ON CONFLICT(instance_id) DO UPDATE SET config = excluded.config, last_run = NULL, results = NULL, unknown = 0`).run(id, JSON.stringify(config));
  // Old matches were made under the old rules. They stay out of Issues until the audit runs again.
  db.prepare("UPDATE findings SET resolved_at = ? WHERE instance_id = ? AND check_id = ? AND resolved_at IS NULL").run(new Date().toISOString(), id, RULE_ID);
}

const usesTracker = (node: RuleNode): boolean => node.type === "condition" ? node.field === "tracker" : node.children.some(usesTracker);

/** Fresh matches from the live client under the saved rules. Tracker URLs are read only to get hostnames, and stay in memory. */
export async function currentMatches(target: Target, rawConfig: unknown) {
  const config = configOf(rawConfig);
  const torrents = await rtorrentCleanupTorrents(target);
  const nowSec = Date.now() / 1000;
  const active = config.rules.filter((r) => r.enabled);
  await pool(torrents.filter((t) => t.complete === true && t.hash && active.some((r) => usesTracker(r.root) && evaluateRule(r.root, t, nowSec) === null)), 4, async (t) => {
    try { t.trackers = await rtorrentTrackerHosts(target, t.hash); } catch { t.trackers = null; }
  });
  return { config, ...selectCleanup(torrents, config, nowSec) };
}

export async function auditRtorrent(id: string, target: Target): Promise<string | null> {
  if (running.has(id)) return null;
  const row = db.prepare("SELECT config FROM rtorrent_audits WHERE instance_id = ?").get(id);
  if (!configOf(row?.config).enabled) return "Audit is disabled in Settings";
  running.add(id);
  try {
    const result = await currentMatches(target, row?.config);
    const now = new Date().toISOString();
    const saved = db.prepare("UPDATE rtorrent_audits SET last_run = ?, results = ?, unknown = ? WHERE instance_id = ? AND config = ?")
      .run(now, JSON.stringify(result.items), result.unknown, id, String(row?.config));
    if (!saved.changes) return "Settings changed during audit; results discarded";
    const facts = (i: AuditItem) => `Matched ${i.matchedRules.join(", ")}. Ratio ${i.ratio === null ? "unknown" : i.ratio.toFixed(2)}, ${i.ageDays === null ? "unknown" : i.ageDays.toFixed(1)} days since completion, label ${i.label === null ? "unknown" : i.label || "none"}.`;
    // path carries the torrent hash so the remove action can find it again.
    recordFindings(id, RULE_ID, ruleSeverity(RULE_ID), "Torrent cleanup candidate", now,
      result.items.map((i) => ({ subject: hashId(i.hash), location: i.name, path: i.hash, reason: facts(i) })), null, null, result.unknownHashes.map(hashId));
    return `${result.items.length} matching torrents; ${result.unknown} unknown; nothing removed`;
  } finally { running.delete(id); }
}
