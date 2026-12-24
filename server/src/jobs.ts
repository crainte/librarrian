import { db } from "./db.ts";
import { auditInstance, isAuditing } from "./audit.ts";
import { arrChecks } from "./checks/downloads.ts";
import { ruleEnabled } from "./rules.ts";
import { syncInstance } from "./sync.ts";
import { isTorrentKind } from "./torrents.ts";
import type { Kind, Target } from "./arr.ts";
import { logEvent } from "./events.ts";
import { searchMissingSweep } from "./fixes.ts";
import { auditRtorrent } from "./rtorrent-audit.ts";

export type Trigger = "manual" | "schedule";

const LABEL = { sync: "Sync", audit: "Audit", queue: "Queue check", search: "Backfill", "rtorrent-audit": "rTorrent cleanup audit" } as const;
const nameOf = (id: string): string | null => {
  const r = db.prepare("SELECT name FROM instances WHERE id = ?").get(id);
  return r ? String(r.name) : null;
};

/** Record a run in the jobs table around fn. A null summary means it was already running and is not recorded. */
async function record(kind: keyof typeof LABEL, instanceId: string, trigger: Trigger, fn: () => Promise<string | null>): Promise<boolean> {
  const row = db.prepare("INSERT INTO jobs (kind, instance_id, status, trigger, started_at) VALUES (?, ?, 'running', ?, ?)")
    .run(kind, instanceId, trigger, new Date().toISOString());
  const jobId = Number(row.lastInsertRowid);
  const finish = db.prepare("UPDATE jobs SET status = ?, summary = ?, error = ?, finished_at = ? WHERE id = ?");
  try {
    const summary = await fn();
    if (summary === null) {
      db.prepare("DELETE FROM jobs WHERE id = ?").run(jobId);
      return false;
    }
    finish.run("ok", summary, null, new Date().toISOString(), jobId);
    logEvent("job", `${LABEL[kind]} finished`, { detail: summary, status: "ok", instance: nameOf(instanceId), trigger });
    return true;
  } catch (e) {
    finish.run("failed", null, (e as Error).message, new Date().toISOString(), jobId);
    logEvent("job", `${LABEL[kind]} failed`, { detail: (e as Error).message, status: "failed", instance: nameOf(instanceId), trigger });
    return false;
  }
}

export const runSync = (id: string, t: Target, trigger: Trigger = "manual") => record("sync", id, trigger, () => syncInstance(id, t));
export const runAudit = (id: string, t: Target, trigger: Trigger = "manual") => record("audit", id, trigger, () => auditInstance(id, t));

/**
 * Look at the arr's download queue only: stuck downloads and blocked imports. One API call, so it takes seconds where
 * a full audit takes minutes. Skipped (not recorded) if a full audit is already running, since that does the same.
 */
export const runQueueCheck = (id: string, t: Target, trigger: Trigger = "manual") => record("queue", id, trigger, async () => {
  if (isAuditing(id)) return null;
  const rules = { download: ruleEnabled("download-stuck"), imports: ruleEnabled("import-stuck"), missing: false };
  if (!rules.download && !rules.imports) return "Both queue rules are switched off";
  return (await arrChecks(id, t, new Date().toISOString(), rules)).join("; ");
});

/** Search a small batch of what is missing, within the limits in Settings. See searches.ts. */
export const runSearchMissing = (id: string, trigger: Trigger = "manual") => record("search", id, trigger, () => searchMissingSweep(id));

/** Refresh one instance: sync, then audit only if the sync succeeded. Bazarr has nothing to audit. */
export async function refreshInstance(id: string, t: Target, trigger: Trigger = "manual") {
  const synced = await runSync(id, t, trigger);
  if (synced && t.kind !== "bazarr" && !isTorrentKind(t.kind)) await runAudit(id, t, trigger);
}

export function recentJobs(limit = 50) {
  return db.prepare(`SELECT j.id, j.kind, j.instance_id AS instanceId, i.name AS instanceName, i.kind AS instanceKind,
      j.status, j.trigger, j.summary, j.error, j.started_at AS startedAt, j.finished_at AS finishedAt
    FROM jobs j JOIN instances i ON i.id = j.instance_id ORDER BY j.id DESC LIMIT ?`).all(limit);
}

// A server restart kills any in-flight run; mark those jobs failed instead of leaving them "running".
db.prepare("UPDATE jobs SET status = 'failed', error = 'Interrupted by restart', finished_at = ? WHERE status = 'running'").run(new Date().toISOString());

export const JOB_IDS = ["refresh", "sync", "queue", "search", "audit", "rtorrent-audit"] as const;
export type JobId = (typeof JOB_IDS)[number];

/**
 * Start one job type on every enabled instance it applies to, or on one. Returns how many were started; the work runs in
 * the background. Used by the Run button and by schedules, so both do exactly the same thing.
 */
export function startJobs(type: JobId, trigger: Trigger, only?: string): number {
  const rows = db.prepare("SELECT id, kind, url, api_key, username FROM instances WHERE enabled = 1").all()
    .filter((r) => (!only || r.id === only) && (type === "rtorrent-audit" ? r.kind === "rtorrent" : type === "sync" || type === "refresh" ? !isTorrentKind(String(r.kind)) : r.kind === "sonarr" || r.kind === "radarr"));
  for (const r of rows) {
    const id = String(r.id);
    const t: Target = { kind: r.kind as Kind, url: String(r.url ?? ""), apiKey: String(r.api_key ?? ""), username: String(r.username ?? "") };
    if (type === "sync") void runSync(id, t, trigger);
    else if (type === "audit") void runAudit(id, t, trigger);
    else if (type === "queue") void runQueueCheck(id, t, trigger);
    else if (type === "search") void runSearchMissing(id, trigger);
    else if (type === "rtorrent-audit") void record("rtorrent-audit", id, trigger, () => auditRtorrent(id, t));
    else void refreshInstance(id, t, trigger);
  }
  return rows.length;
}
