import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { db } from "./db.ts";
import { isSyncing, testInstance } from "./sync.ts";
import { JOB_IDS, recentJobs, refreshInstance, runAudit, runSync, startJobs } from "./jobs.ts";
import { TIMEZONE, listSchedules, setSchedule, startScheduler } from "./scheduler.ts";
import type { Kind, Target } from "./arr.ts";
import { listRules, updateRule, type Severity } from "./rules.ts";
import { logEvent, recentEvents } from "./events.ts";
import type { ProbeResult } from "./probe.ts";
import { VISIBLE } from "./findings.ts";
import { searchLimits, searchQueue, setExcluded, setSearchLimits } from "./searches.ts";
import { listSubtitleSearches } from "./subtitles.ts";
import { backfillPastReplacements, listReplacements } from "./replacements.ts";
import { resetQbitSessions } from "./qbit.ts";
import { isTorrentKind } from "./torrents.ts";
import { awards, record, recordAwards } from "./awards.ts";
import { refreshMetrics, sampleMemory } from "./metrics.ts";
import { fixesFor, planFix, runFix } from "./fixes.ts";
import { hardlinkEnabled, setHardlinkEnabled } from "./hardlink.ts";
import { setTorrentRemoveEnabled, torrentRemoveEnabled } from "./torrentclean.ts";
import { listTrash, restoreTrash, setTrashEnabled, trashEnabled } from "./orphanfix.ts";
import { stream } from "hono/streaming";
import { audioFlagEnabled, seedVerdict, setAudioFlagEnabled } from "./audioflag.ts";
import { seedState } from "./checks/defaultaudio.ts";
import { connectHook, disconnectHook, hookBase, hookStatus, receive, secretMatches, setHookBase } from "./hooks.ts";
import { Busy, RECHECK_RULES, recheckFolder, recheckLogged } from "./recheck.ts";
import { isAuditing } from "./audit.ts";
import { changePassword, disableAuth, enableAuth, guard, login, logout, setup, status as authStatus } from "./auth.ts";
import { listMaps, saveMaps, verifyMaps, type PathMap } from "./paths.ts";
import { LANGUAGES } from "./checks/profile-subtitles.ts";
import { torrentMatches, listRtorrentAudits, saveRtorrentAudit, validAuditConfig } from "./rtorrent-audit.ts";

const KINDS: Kind[] = ["sonarr", "radarr", "bazarr", "qbittorrent", "rtorrent"];
const LABELS: Record<Kind, string> = { sonarr: "Sonarr", radarr: "Radarr", bazarr: "Bazarr", qbittorrent: "qBittorrent", rtorrent: "rTorrent" };
const app = new Hono();

app.onError((e, c) => c.json({ error: e.message }, 500));

// Sign-in. Everything under /api needs a session once a password is set, except these, the health probe and the arr webhooks.
app.use("/api/*", guard);
app.get("/api/auth/status", authStatus);
app.post("/api/auth/setup", setup);
app.post("/api/auth/login", login);
app.post("/api/auth/logout", logout);
app.post("/api/auth/password", changePassword);
app.post("/api/auth/disable", disableAuth);
app.post("/api/auth/enable", enableAuth);

interface Row {
  id: string; kind: Kind; name: string; url: string; api_key: string; username: string; enabled: number;
  reachable: number | null; version: string | null; error: string | null; tested_at: string | null;
  sync_status: string | null; sync_stage: string | null; sync_done: number | null; sync_total: number | null;
  sync_started: string | null; sync_finished: string | null; sync_error: string | null;
  a_status: string | null; a_done: number | null; a_total: number | null; a_skipped: number | null;
  a_started: string | null; a_finished: string | null; a_error: string | null; open_findings: number; rt_last_run: string | null;
  files: number; media: number;
}

const SELECT = `
  SELECT i.*, s.reachable, s.version, s.error, s.tested_at, s.sync_status, s.sync_stage, s.sync_done, s.sync_total,
         s.sync_started, s.sync_finished, s.sync_error,
         a.status AS a_status, a.done AS a_done, a.total AS a_total, a.skipped AS a_skipped,
         a.started_at AS a_started, a.finished_at AS a_finished, a.error AS a_error,
         (SELECT COUNT(*) FROM findings x WHERE x.instance_id = i.id AND x.resolved_at IS NULL AND ${VISIBLE("x")}) AS open_findings,
         (SELECT r.last_run FROM rtorrent_audits r WHERE r.instance_id = i.id) AS rt_last_run,
         (SELECT COUNT(*) FROM files f WHERE f.instance_id = i.id) AS files,
         (SELECT COUNT(*) FROM media m WHERE m.instance_id = i.id) AS media
  FROM instances i LEFT JOIN instance_state s ON s.instance_id = i.id
  LEFT JOIN audit_state a ON a.instance_id = i.id`;

/** The API key is never returned; only whether one is set. */
const view = (r: Row) => ({
  id: r.id, kind: r.kind, name: r.name, url: r.url, username: r.username, enabled: !!r.enabled, hasKey: !!r.api_key,
  reachable: r.reachable === null ? null : !!r.reachable, version: r.version, error: r.error, testedAt: r.tested_at,
  sync: {
    status: isSyncing(r.id) ? "running" : (r.sync_status === "running" ? "failed" : r.sync_status ?? "idle"),
    stage: r.sync_stage, done: r.sync_done ?? 0, total: r.sync_total ?? 0,
    startedAt: r.sync_started, finishedAt: r.sync_finished, error: r.sync_error,
  },
  counts: { media: r.media, files: r.files },
  audit: {
    // rTorrent has no audit_state row; its own audit counts as the audit.
    status: r.kind === "rtorrent" ? (r.rt_last_run ? "ok" : "idle") : isAuditing(r.id) ? "running" : r.a_status === "running" ? "failed" : r.a_status ?? "idle",
    done: r.a_done ?? 0, total: r.a_total ?? 0, skipped: r.a_skipped ?? 0,
    startedAt: r.a_started, finishedAt: r.kind === "rtorrent" ? r.rt_last_run : r.a_finished, error: r.a_error, openFindings: r.open_findings,
  },
});

// SAFETY: SELECT lists exactly the columns of Row (instances + instance_state + counts).
const load = (id: string) => db.prepare(SELECT + " WHERE i.id = ?").get(id) as unknown as Row | undefined;
const target = (r: Row): Target => ({ kind: r.kind, url: r.url, apiKey: r.api_key, username: r.username });

app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/instances", (c) => {
  // SAFETY: same SELECT as load(); columns match Row.
  const rows = db.prepare(SELECT + " ORDER BY i.kind, i.created_at").all() as unknown as Row[];
  return c.json(rows.map(view));
});

app.post("/api/instances", async (c) => {
  const b = await c.req.json<{ kind: Kind; name?: string }>();
  if (!KINDS.includes(b.kind)) return c.json({ error: "Unknown kind" }, 400);
  const id = randomUUID();
  const n = (db.prepare("SELECT COUNT(*) AS n FROM instances WHERE kind = ?").get(b.kind) as any).n + 1;
  const label = LABELS[b.kind];
  const name = b.name ?? `${label} ${n}`;
  db.prepare("INSERT INTO instances (id, kind, name) VALUES (?,?,?)").run(id, b.kind, name);
  logEvent("instance", `Added ${b.kind} instance`, { instance: name });
  return c.json(view(load(id)!), 201);
});

app.patch("/api/instances/:id", async (c) => {
  const id = c.req.param("id");
  if (!load(id)) return c.json({ error: "Not found" }, 404);
  const b = await c.req.json<{ name?: string; url?: string; apiKey?: string; username?: string; enabled?: boolean }>();
  const present = b.name !== undefined || b.url !== undefined || b.username !== undefined || !!b.apiKey || b.enabled !== undefined;
  if (present) {
    const before = load(id)!;
    // One fixed statement: a null leaves that column as it is. An empty API key also means "keep the existing one".
    db.prepare(`UPDATE instances SET name = COALESCE(?, name), url = COALESCE(?, url), username = COALESCE(?, username),
        api_key = COALESCE(?, api_key), enabled = COALESCE(?, enabled) WHERE id = ?`)
      .run(b.name ?? null, b.url?.trim() ?? null, b.username?.trim() ?? null, b.apiKey?.trim() || null, b.enabled === undefined ? null : b.enabled ? 1 : 0, id);
    resetQbitSessions();   // new settings deserve a fresh login attempt
    // Never log the key itself, only that it changed.
    const changed = [
      b.name !== undefined && b.name !== before.name && `name "${before.name}" to "${b.name}"`,
      b.url !== undefined && b.url.trim() !== before.url && "URL",
      b.username !== undefined && b.username.trim() !== before.username && "username",
      b.apiKey && (isTorrentKind(before.kind) ? "password" : "API key"),
      b.enabled !== undefined && Boolean(before.enabled) !== b.enabled && (b.enabled ? "enabled" : "disabled"),
    ].filter(Boolean);
    if (changed.length) logEvent("instance", "Changed instance", { detail: changed.join(", "), instance: b.name ?? before.name });
  }
  return c.json(view(load(id)!));
});

app.delete("/api/instances/:id", (c) => {
  const gone = load(c.req.param("id"));
  db.prepare("DELETE FROM instances WHERE id = ?").run(c.req.param("id"));
  if (gone) logEvent("instance", `Removed ${gone.kind} instance`, { instance: gone.name });
  return c.body(null, 204);
});

app.post("/api/instances/:id/test", async (c) => {
  const r = load(c.req.param("id"));
  if (!r) return c.json({ error: "Not found" }, 404);
  await testInstance(r.id, target(r));
  const after = view(load(r.id)!);
  logEvent("instance", "Tested connection", {
    instance: r.name, status: after.reachable ? "ok" : "failed",
    detail: after.reachable ? `Connected${after.version ? `, version ${after.version}` : ""}` : (after.error ?? "Could not connect"),
  });
  return c.json(after);
});

app.post("/api/instances/:id/sync", (c) => {
  const r = load(c.req.param("id"));
  if (!r) return c.json({ error: "Not found" }, 404);
  void runSync(r.id, target(r));
  return c.json(view(load(r.id)!), 202);
});

app.post("/api/instances/:id/audit", (c) => {
  const r = load(c.req.param("id"));
  if (!r) return c.json({ error: "Not found" }, 404);
  void runAudit(r.id, target(r));
  return c.json(view(load(r.id)!), 202);
});

app.get("/api/language-profiles", (c) => c.json(db.prepare(`SELECT p.instance_id AS instanceId, i.name AS instanceName,
  p.profile_id AS profileId, p.name AS profileName, lp.language AS language
  FROM quality_profiles p JOIN instances i ON i.id = p.instance_id
  LEFT JOIN language_profiles lp ON lp.instance_id = p.instance_id AND lp.profile_id = p.profile_id
  ORDER BY i.name, p.name`).all()));

app.put("/api/language-profiles", async (c) => {
  const b = await c.req.json<{ instanceId: string; profileId: number; language: string | null }>();
  if (typeof b.instanceId !== "string" || !Number.isInteger(b.profileId) || (b.language !== null && !Object.hasOwn(LANGUAGES, b.language))) return c.json({ error: "Invalid language profile" }, 400);
  const profile = db.prepare("SELECT p.name, i.name AS instance_name FROM quality_profiles p JOIN instances i ON i.id = p.instance_id WHERE p.instance_id = ? AND p.profile_id = ?").get(b.instanceId, b.profileId);
  if (!profile) return c.json({ error: "Quality profile not found. Sync the instance first." }, 404);
  if (b.language === null) db.prepare("DELETE FROM language_profiles WHERE instance_id = ? AND profile_id = ?").run(b.instanceId, b.profileId);
  else db.prepare("INSERT INTO language_profiles (instance_id, profile_id, language) VALUES (?, ?, ?) ON CONFLICT (instance_id, profile_id) DO UPDATE SET language = excluded.language").run(b.instanceId, b.profileId, b.language);
  logEvent("instance", "Changed language expectation", { instance: String(profile.instance_name), detail: `${String(profile.name)}: ${b.language === null ? "not configured" : LANGUAGES[b.language]}` });
  return c.body(null, 204);
});

app.get("/api/rules", (c) => c.json(listRules()));

app.patch("/api/rules/:id", async (c) => {
  const b = await c.req.json<{ enabled?: boolean; severity?: Severity }>();
  try {
    const before = listRules().find((x) => x.id === c.req.param("id"));
    updateRule(c.req.param("id"), b);
    const name = before?.name ?? c.req.param("id");
    if (b.enabled !== undefined && b.enabled !== before?.enabled) logEvent("rule", `${b.enabled ? "Enabled" : "Disabled"} rule`, { detail: name });
    if (b.severity && b.severity !== before?.severity) logEvent("rule", "Changed rule severity", { detail: `${name}: ${before?.severity} to ${b.severity}` });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  return c.json(listRules());
});

app.get("/api/rtorrent-audits", (c) => c.json(listRtorrentAudits()));
app.put("/api/rtorrent-audits/:id", async (c) => {
  const instance = db.prepare("SELECT name FROM instances WHERE id = ? AND kind = 'rtorrent'").get(c.req.param("id"));
  if (!instance) return c.json({ error: "rTorrent instance not found" }, 404);
  const config: unknown = await c.req.json();
  if (!validAuditConfig(config)) return c.json({ error: "Invalid audit criteria" }, 400);
  saveRtorrentAudit(c.req.param("id"), config);
  logEvent("instance", "Changed rTorrent audit criteria", { instance: String(instance.name) });
  return c.body(null, 204);
});

app.get("/api/jobs", (c) => c.json(recentJobs()));

app.get("/api/events", (c) =>
  c.json(recentEvents(Math.min(Number(c.req.query("limit") ?? 50), 200), Number(c.req.query("offset") ?? 0), c.req.query("category") || undefined)));

/** What can be started by hand. The UI lists these; adding a job here adds a card there. */
const JOB_TYPES = [
  { id: "refresh", name: "Refresh", description: "Sync the library from the arr, then run every enabled rule on it. This is what scheduled runs will do." },
  { id: "queue", name: "Check queue", description: "Look at the arr's download queue only: stuck downloads and blocked imports. Takes seconds, and clears findings for things you have since removed or fixed." },
  { id: "search", name: "Backfill", description: "Ask the arr to search for a small batch of missing episodes or movies that are out, skipping anything searched recently or already tried too many times. Limited by the batch size, cooldown and try limit in Settings, so trackers are not flooded." },
  { id: "rtorrent-audit", name: "rTorrent cleanup audit", description: "List completed torrents matching the rules on the Rules page; matches appear on Issues. Read-only: no torrents or files are removed." },
  { id: "sync", name: "Sync library", description: "Re-read titles and files from the arr only. Findings are not re-checked. Refresh already does this, so it is not schedulable.", manualOnly: true },
  { id: "audit", name: "Audit", description: "Run every enabled rule against the last synced library, without syncing first. Handy after changing a rule. Refresh already does this, so it is not schedulable.", manualOnly: true },
] as const;

app.get("/api/job-types", (c) => {
  // SAFETY: same SELECT as load(), so each row has exactly the columns of Row.
  const rows = db.prepare(SELECT + " ORDER BY i.kind, i.created_at").all() as unknown as Row[];
  return c.json(JOB_TYPES.map((t) => ({
    ...t,
    manualOnly: "manualOnly" in t,
    // Only Sonarr and Radarr are audited; Bazarr can be synced; qBittorrent is only read on demand.
    instances: rows.filter((r) => r.enabled && (t.id === "rtorrent-audit" ? r.kind === "rtorrent" : t.id === "sync" ? !isTorrentKind(r.kind) : (r.kind === "sonarr" || r.kind === "radarr"))).map((r) => ({ id: r.id, name: r.name, kind: r.kind })),
    // The latest run on each instance, so one instance's result never hides another's.
    runs: rows.filter((r) => r.enabled && (t.id === "rtorrent-audit" ? r.kind === "rtorrent" : t.id === "sync" ? !isTorrentKind(r.kind) : (r.kind === "sonarr" || r.kind === "radarr"))).flatMap((r) => {
      const j = db.prepare(`SELECT status, summary, error, started_at AS startedAt, finished_at AS finishedAt FROM jobs
                            WHERE kind = ? AND instance_id = ? ORDER BY id DESC LIMIT 1`).get(t.id === "refresh" ? "audit" : t.id, r.id);
      return j ? [{ instanceId: r.id, instanceName: r.name, ...j }] : [];
    }),
  })));
});

/** Start one job type now, on one instance or on every eligible one. Returns at once; progress shows in the instance state. */
app.post("/api/jobs/run", async (c) => {
  const b = await c.req.json<{ type: string; instance?: string }>();
  const type = JOB_IDS.find((t) => t === b.type);
  if (!type) return c.json({ error: "Unknown job" }, 400);
  const started = startJobs(type, "manual", b.instance);
  if (started === 0) return c.json({ error: "Nothing to run on" }, 400);
  return c.json({ started }, 202);
});

/** One optional cron schedule per job type. Everything is off until a person turns it on. */
app.get("/api/schedules", (c) => c.json({ timezone: TIMEZONE, items: listSchedules() }));
app.put("/api/schedules/:type", async (c) => {
  const type = JOB_IDS.find((t) => t === c.req.param("type"));
  if (!type) return c.json({ error: "Unknown job" }, 400);
  if (JOB_TYPES.some((t) => t.id === type && "manualOnly" in t)) return c.json({ error: "This job can only be started by hand. Schedule Refresh instead." }, 400);
  const b = await c.req.json<{ cron?: string; enabled?: boolean }>();
  try {
    setSchedule(type, String(b.cron ?? ""), Boolean(b.enabled));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  const name = JOB_TYPES.find((t) => t.id === type)?.name ?? type;
  logEvent("job", `Schedule ${b.enabled ? "on" : "off"}: ${name}`, { detail: `${String(b.cron).trim()} (${TIMEZONE})`, status: "info" });
  return c.json({ ok: true });
});

/** Refresh (sync, then audit) every enabled instance, or just one with ?instance=<id>. Returns immediately. */
app.post("/api/jobs/refresh", (c) => {
  const only = c.req.query("instance");
  // SAFETY: same SELECT as load(), so each row has exactly the columns of Row.
  const rows = db.prepare(SELECT + " WHERE i.enabled = 1").all() as unknown as Row[];
  const picked = rows.filter((r) => !only || r.id === only);
  for (const r of picked) void refreshInstance(r.id, target(r));
  return c.json({ started: picked.length }, 202);
});

// HIDDEN, SEV and the WHERE/extra fragments below are constants built in this file. Request values are only ever bound
// parameters (@check, @instance, @location, @limit, @offset); nothing from the request is concatenated into SQL.
/** Where the arr's own page for a title lives. Sonarr: /series/<slug>. Radarr: /movie/<tmdbId>. */
const titleLink = (kind: unknown, url: unknown, slug: unknown): string | null =>
  slug ? `${String(url).replace(/\/+$/, "")}/${kind === "sonarr" ? "series" : "movie"}/${String(slug)}` : null;

/** Bazarr's page for a title. Bazarr numbers titles by the arr id: /series/<Sonarr series id>, /movies/<Radarr movie id>. */
const bazarrUrl = (): string | null => {
  const r = db.prepare("SELECT url FROM instances WHERE kind = 'bazarr' ORDER BY name LIMIT 1").get();
  return r ? String(r.url).replace(/\/+$/, "") : null;
};
const bazarrLink = (checkId: unknown, kind: unknown, extId: unknown): string | null => {
  const base = bazarrUrl();
  return base && (checkId === "no-subtitles" || checkId === "profile-subtitles") && extId != null ? `${base}/${kind === "sonarr" ? "series" : "movies"}/${Number(extId)}` : null;
};

// Rules whose finding is about one file the arr lists (subject = file id), so file facts apply.
const FILE_RULES = "('missing-file','empty-file','unreadable-media','wrong-container','not-hardlinked','original-audio','default-audio','no-subtitles','profile-subtitles')";

/** The stored ffprobe result, or null if absent or damaged. A bad row hides the probe; it must not break the findings list. */
const storedProbe = (v: unknown): ProbeResult | null => {
  try {
    // SAFETY: only probe.ts writes this column, always from a ProbeResult.
    return v ? (JSON.parse(String(v)) as ProbeResult) : null;
  } catch {
    return null;
  }
};

const HIDDEN = VISIBLE("f");
const SEV = "CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END";

// The queries below are fixed text built once from constants. Optional filters are bound parameters:
// a null parameter means "no filter", so no request value is ever spliced into the SQL.
const GROUP_COUNT_SQL = "SELECT COUNT(*) AS n FROM (SELECT 1 FROM findings f WHERE f.resolved_at IS NULL AND " + HIDDEN +
  " AND (@check IS NULL OR f.check_id = @check) AND (@instance IS NULL OR f.instance_id = @instance) GROUP BY f.check_id, f.instance_id, f.location)";
const GROUP_ITEMS_SQL = `SELECT f.check_id AS checkId, f.title, f.instance_id AS instanceId, i.name AS instanceName, f.location,
      COUNT(*) AS count, MIN(${SEV}) AS rank, MIN(f.reason) AS sampleReason, MIN(f.first_seen) AS firstSeen,
      i.kind AS kind, i.url AS url, MIN(m.link_slug) AS slug, MIN(m.ext_id) AS extId
    FROM findings f JOIN instances i ON i.id = f.instance_id
    LEFT JOIN media m ON m.instance_id = f.instance_id
      AND (m.ext_id = f.media_ext_id OR (f.media_ext_id IS NULL AND f.check_id = 'orphan-file' AND m.path LIKE '%/' || f.location))
    WHERE f.resolved_at IS NULL AND ${HIDDEN} AND (@check IS NULL OR f.check_id = @check) AND (@instance IS NULL OR f.instance_id = @instance)
    GROUP BY f.check_id, f.instance_id, f.location
    ORDER BY rank, count DESC, f.location LIMIT @limit OFFSET @offset`;
const groupCount = db.prepare(GROUP_COUNT_SQL);
const groupItems = db.prepare(GROUP_ITEMS_SQL);

/** Open findings collapsed to one row per rule + instance + title (a show, a movie, a folder). */
app.get("/api/finding-groups", (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 500);
  const offset = Number(c.req.query("offset") ?? 0);
  const check = c.req.query("check") ?? null;
  const instance = c.req.query("instance") ?? null;
  const total = (groupCount.get({ check, instance }) as { n: number }).n;
  const items = groupItems.all({ check, instance, limit, offset });
  const names = ["critical", "high", "medium", "low"];
  return c.json({ total, items: items.map(({ kind, url, slug, extId, ...g }) => ({ ...g, link: titleLink(kind, url, slug), bazarrLink: bazarrLink(g.checkId, kind, extId), recheck: RECHECK_RULES.includes(String(g.checkId)), fixes: fixesFor(String(g.checkId)).map((f) => ({ id: f.id, button: f.button, destructive: f.destructive, unavailable: f.unavailable?.() ?? null })), severity: names[Number(g.rank)], rank: undefined })) });
});

/** Open findings per rule, for the filter chips. */
const COUNTS_SQL = "SELECT f.check_id AS checkId, f.title, COUNT(*) AS count FROM findings f WHERE f.resolved_at IS NULL AND " + HIDDEN +
  " AND (@instance IS NULL OR f.instance_id = @instance) GROUP BY f.check_id ORDER BY count DESC";
const counts = db.prepare(COUNTS_SQL);
app.get("/api/finding-counts", (c) => c.json(counts.all({ instance: c.req.query("instance") ?? null })));

const FINDINGS_FILTER = " AND (@check IS NULL OR f.check_id = @check) AND (@instance IS NULL OR f.instance_id = @instance) AND (@location IS NULL OR f.location = @location)";
// @resolved is 1 for resolved findings and 0 for open ones.
const FINDINGS_STATE = "((@resolved = 1 AND f.resolved_at IS NOT NULL) OR (@resolved = 0 AND f.resolved_at IS NULL)) AND " + HIDDEN;
const FINDINGS_COUNT_SQL = "SELECT COUNT(*) AS n FROM findings f WHERE " + FINDINGS_STATE + FINDINGS_FILTER;
const FINDINGS_ITEMS_SQL = `SELECT f.id, f.instance_id AS instanceId, i.name AS instanceName, i.kind, f.check_id AS checkId,
      f.severity, f.title, f.location, f.reason, f.path, f.first_seen AS firstSeen, f.resolved_at AS resolvedAt,
      i.url AS url, m.link_slug AS slug, m.original_language AS originalLanguage,
      fl.size AS size, fl.runtime_secs AS runtime, fl.quality AS quality, fl.audio_langs AS audio, fl.sub_langs AS subs, fl.video_codec AS codec,
      fl.ext_id AS fileId, pr.result AS probe
    FROM findings f JOIN instances i ON i.id = f.instance_id
    LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
    LEFT JOIN file_probes pr ON pr.path = f.path AND f.check_id IN ('original-audio','unreadable-media','no-subtitles','default-audio','profile-subtitles')
    LEFT JOIN files fl ON fl.instance_id = f.instance_id AND fl.ext_id = f.file_ext_id AND f.check_id IN ${FILE_RULES}
    WHERE ${FINDINGS_STATE}${FINDINGS_FILTER}
    ORDER BY ${SEV}, i.name, f.location, f.path LIMIT @limit OFFSET @offset`;
const findingsCount = db.prepare(FINDINGS_COUNT_SQL);
const findingsItems = db.prepare(FINDINGS_ITEMS_SQL);

/** Would "Fix default audio" change this file, and if not, why. Mirrors the checks in audioflag.ts. */
function audioFixOf(instanceId: string, fileId: number, probe: ProbeResult | null) {
  const seed = seedState(instanceId, fileId);
  const blocked = seedVerdict(seed.state, seed.torrent);
  const torrent = seed.state === "linked" ? seed.torrent : null;
  let why: string | null = null;
  if (probe !== null && !probe.container.includes("matroska")) why = "not an MKV";
  else if (blocked !== null) why = seed.state === "linked" ? "seeded" : "seed state unclear";
  return { seed: seed.state, torrent, fixable: why === null, why };
}

app.get("/api/findings", (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 500);
  const offset = Number(c.req.query("offset") ?? 0);
  const filters = {
    resolved: c.req.query("status") === "resolved" ? 1 : 0,
    check: c.req.query("check") ?? null, instance: c.req.query("instance") ?? null, location: c.req.query("location") ?? null,
  };
  const total = (findingsCount.get(filters) as { n: number }).n;
  const items = findingsItems.all({ ...filters, limit, offset });
  const matches = new Map<string, ReturnType<typeof torrentMatches>>();
  const torrentOf = (f: Record<string, unknown>) => {
    if (f.checkId !== "torrent-cleanup") return null;
    const id = String(f.instanceId);
    if (!matches.has(id)) matches.set(id, torrentMatches(id));
    const m = matches.get(id)?.get(String(f.location));
    return m ? { ratio: m.ratio, ageDays: m.ageDays, label: m.label, matchedRules: m.matchedRules } : null;
  };
  const list = (v: unknown): string[] => { try { const x: unknown = JSON.parse(String(v ?? "[]")); return Array.isArray(x) ? x.map(String) : []; } catch { return []; } };
  return c.json({
    total,
    items: items.map(({ url, slug, originalLanguage, size, runtime, quality, audio, subs, codec, fileId, probe, ...f }) => ({
      ...f,
      // ffprobe's own reading of the file, when the audit has probed it. Null means not probed (not "fine").
      probe: storedProbe(probe),
      torrent: torrentOf(f),
      // Default-audio only: whether a torrent shares the file, and whether the fix would change it. The same
      // rules the fix applies, so the list cannot promise something the fix then skips.
      audioFix: f.checkId === "default-audio" && fileId !== null ? audioFixOf(String(f.instanceId), Number(fileId), storedProbe(probe)) : null,
      link: titleLink(f.kind, url, slug),
      // What the arr reported for the file, shown verbatim so a finding can be checked by eye. Null when the finding is not about a file.
      details: fileId === null ? null : {
        originalLanguage: originalLanguage ?? null, audio: list(audio), subtitles: list(subs), codec: codec ?? null,
        quality: quality ?? null, size: size ?? null, runtimeSecs: runtime ?? null,
      },
    })),
  });
});

/** Preview what a fix would do for one group of findings. Changes nothing. */
app.post("/api/fixes/plan", async (c) => {
  const b = await c.req.json<{ checkId: string; instanceId: string; location: string; fixId?: string }>();
  try {
    return c.json(await planFix(b.checkId, b.instanceId, b.location, b.fixId));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

/** Carry out a fix the person has confirmed. `expect` is the count shown in the preview. */
app.post("/api/fixes/run", async (c) => {
  const b = await c.req.json<{ checkId: string; instanceId: string; location: string; expect: number; fixId?: string }>();
  // With ?stream=1 the answer is one JSON object per line: {line}, as each step happens, then {result} or {error}.
  if (c.req.query("stream") === "1") {
    c.header("Content-Type", "application/x-ndjson");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return stream(c, async (out) => {
      const send = (ev: unknown) => out.write(`${JSON.stringify(ev)}\n`);
      try {
        await send({ result: await runFix(b.checkId, b.instanceId, b.location, Number(b.expect), b.fixId, (line) => { void send({ line }); }) });
      } catch (e) {
        await send({ error: (e as Error).message });
      }
    });
  }
  try {
    return c.json(await runFix(b.checkId, b.instanceId, b.location, Number(b.expect), b.fixId));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});

/** Pointless trophies computed from real library and activity numbers. Read-only. */
app.get("/api/awards", (c) => c.json(awards()));
app.get("/api/awards/record", (c) => c.json(record(Math.min(50, Number(c.req.query("limit")) || 6))));

/** Titles being left alone, with how many open findings each currently hides. */
app.get("/api/ignores", (c) =>
  c.json(db.prepare(`SELECT ig.id, ig.check_id AS checkId, ig.location, ig.note, ig.created_at AS createdAt, i.name AS instanceName,
      (SELECT COUNT(*) FROM findings f WHERE f.instance_id = ig.instance_id AND f.check_id = ig.check_id AND f.location = ig.location AND f.resolved_at IS NULL) AS hidden,
      (SELECT MIN(f.title) FROM findings f WHERE f.instance_id = ig.instance_id AND f.check_id = ig.check_id) AS title
    FROM ignores ig JOIN instances i ON i.id = ig.instance_id ORDER BY ig.created_at DESC`).all()));

app.post("/api/ignores", async (c) => {
  const b = await c.req.json<{ checkId: string; instanceId: string; location: string; note?: string }>();
  const open = db.prepare(`SELECT COUNT(*) AS n, MIN(f.title) AS title, MIN(i.name) AS instance FROM findings f JOIN instances i ON i.id = f.instance_id
    WHERE f.instance_id = ? AND f.check_id = ? AND f.location = ? AND f.resolved_at IS NULL`).get(b.instanceId, b.checkId, b.location) as { n: number; title: string | null; instance: string | null };
  if (open.n === 0) return c.json({ error: "There are no open issues in that group." }, 400);
  db.prepare("INSERT OR IGNORE INTO ignores (instance_id, check_id, location, note, created_at) VALUES (?,?,?,?,?)")
    .run(b.instanceId, b.checkId, b.location, (b.note ?? "").trim().slice(0, 300), new Date().toISOString());
  logEvent("rule", `Ignored: ${b.location}`, { instance: open.instance, detail: `${open.title ?? b.checkId}, ${open.n} finding${open.n === 1 ? "" : "s"} hidden${b.note?.trim() ? `. Note: ${b.note.trim().slice(0, 300)}` : ""}` });
  return c.json({ ok: true, hidden: open.n }, 201);
});

app.delete("/api/ignores/:id", (c) => {
  const row = db.prepare("SELECT ig.location, ig.check_id, i.name FROM ignores ig JOIN instances i ON i.id = ig.instance_id WHERE ig.id = ?").get(c.req.param("id"));
  db.prepare("DELETE FROM ignores WHERE id = ?").run(c.req.param("id"));
  if (row) logEvent("rule", `Stopped ignoring: ${String(row.location)}`, { instance: String(row.name), detail: String(row.check_id) });
  return c.body(null, 204);
});

/** Everything librarrian has asked an arr to replace or search for in the last two weeks, with where each one has got to. */
app.get("/api/subtitle-searches", async (c) => c.json({ items: await listSubtitleSearches() }));
app.get("/api/replacements", async (c) => c.json(await listReplacements()));

/** Where an arr's webhook delivers events. The secret in the address is the only credential, so wrong guesses look like a missing page. */
app.post("/api/hooks/:id/:secret", async (c) => {
  const r = load(c.req.param("id"));
  if (!r || !secretMatches(c.req.param("secret"))) return c.json({ error: "Not found" }, 404);
  const payload = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json({ result: receive(r.id, target(r), payload, r.name) });
});

app.get("/api/webhooks", async (c) => {
  // SAFETY: same SELECT as load(); columns match Row.
  const arrs = (db.prepare(SELECT + " ORDER BY i.kind, i.created_at").all() as unknown as Row[]).filter((r) => r.kind === "sonarr" || r.kind === "radarr");
  return c.json({ baseUrl: hookBase(), items: await Promise.all(arrs.map((r) => hookStatus(r.id, target(r)))) });
});
app.put("/api/webhooks", async (c) => {
  const b = await c.req.json<{ baseUrl?: string }>();
  try {
    const url = setHookBase(String(b.baseUrl ?? ""));
    logEvent("instance", "Webhook address changed", { detail: url || "cleared", status: "info" });
    return c.json({ baseUrl: url });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.post("/api/webhooks/:id/connect", async (c) => {
  const r = load(c.req.param("id"));
  if (!r) return c.json({ error: "Not found" }, 404);
  try {
    return c.json({ result: await connectHook(r.id, target(r), r.name) });
  } catch (e) {
    logEvent("instance", `Webhook setup failed in ${r.name}`, { detail: (e as Error).message, status: "failed", instance: r.name });
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.delete("/api/webhooks/:id", async (c) => {
  const r = load(c.req.param("id"));
  if (!r) return c.json({ error: "Not found" }, 404);
  try {
    return c.json({ removed: await disconnectHook(target(r), r.name) });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

/** Re-read one title (the series or movie behind an Issues group) and re-check it. Other titles are not touched. */
const GROUP_MEDIA = db.prepare(`SELECT DISTINCT media_ext_id AS id FROM findings
  WHERE instance_id = ? AND check_id = ? AND location = ? AND resolved_at IS NULL AND media_ext_id IS NOT NULL LIMIT 10`);
// Path ends with "/<folder>": compared by length so a % or _ in a name is not a wildcard.
const OWNER_OF_FOLDER = db.prepare("SELECT ext_id AS id FROM media WHERE instance_id = ? AND path IS NOT NULL AND substr(path, -length(?) - 1) = '/' || ? LIMIT 10");
app.post("/api/recheck", async (c) => {
  const b = await c.req.json<{ checkId?: string; instanceId?: string; location?: string }>();
  const r = load(String(b.instanceId ?? ""));
  if (!r) return c.json({ error: "Unknown instance" }, 404);
  if (!RECHECK_RULES.includes(String(b.checkId))) return c.json({ error: "This kind of issue is only re-checked by a full audit." }, 400);
  const location = String(b.location ?? "");
  let ids = GROUP_MEDIA.all(r.id, String(b.checkId), location).map((x) => Number(x.id));
  // Unknown videos belong to a folder, not a title: find the series or movie whose folder it is.
  if (ids.length === 0 && b.checkId === "orphan-file") ids = OWNER_OF_FOLDER.all(r.id, location, location).map((x) => Number(x.id));
  const folderOnly = ids.length === 0 && b.checkId === "orphan-file";
  if (ids.length === 0 && !folderOnly) return c.json({ error: "There are no open issues in that group." }, 400);
  try {
    const results = [];
    if (folderOnly) results.push(await recheckFolder(r.id, target(r), location));
    for (const id of ids) results.push(await recheckLogged(r.id, target(r), id, "manual"));
    return c.json({ results });
  } catch (e) {
    return c.json({ error: (e as Error).message }, e instanceof Busy ? 409 : 500);
  }
});

const features = () => ({ hardlink: hardlinkEnabled(), defaultAudio: audioFlagEnabled(), trash: trashEnabled(), torrentRemove: torrentRemoveEnabled() });
app.get("/api/features", (c) => c.json(features()));
app.put("/api/features", async (c) => {
  const b = await c.req.json<{ hardlink?: boolean; defaultAudio?: boolean; trash?: boolean; torrentRemove?: boolean }>();
  if (typeof b.hardlink === "boolean" && b.hardlink !== hardlinkEnabled()) {
    setHardlinkEnabled(b.hardlink);
    logEvent("rule", b.hardlink ? "Hardlink fix enabled" : "Hardlink fix disabled", { detail: "Feature switch in Settings", status: "info" });
  }
  if (typeof b.defaultAudio === "boolean" && b.defaultAudio !== audioFlagEnabled()) {
    setAudioFlagEnabled(b.defaultAudio);
    logEvent("rule", b.defaultAudio ? "Default audio fix enabled" : "Default audio fix disabled", { detail: "Feature switch in Settings", status: "info" });
  }
  if (typeof b.trash === "boolean" && b.trash !== trashEnabled()) {
    setTrashEnabled(b.trash);
    logEvent("rule", b.trash ? "Trash fix enabled" : "Trash fix disabled", { detail: "Feature switch in Settings", status: "info" });
  }
  if (typeof b.torrentRemove === "boolean" && b.torrentRemove !== torrentRemoveEnabled()) {
    setTorrentRemoveEnabled(b.torrentRemove);
    logEvent("rule", b.torrentRemove ? "Torrent removal enabled" : "Torrent removal disabled", { detail: "Feature switch in Settings", status: "info" });
  }
  return c.json(features());
});

app.get("/api/trash", (c) => c.json(listTrash()));
app.post("/api/trash/:id/restore", async (c) => {
  try {
    const name = await restoreTrash(Number(c.req.param("id")));
    logEvent("fix", `Restored from trash: ${name}`, { status: "ok" });
    return c.json({ ok: true, name });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});

app.get("/api/search-limits", (c) => c.json(searchLimits()));
app.put("/api/search-limits", async (c) => {
  const b = await c.req.json<{ batch?: number; cooldownDays?: number; maxAttempts?: number }>();
  const before = searchLimits(), after = setSearchLimits(b);
  if (before.batch !== after.batch || before.cooldownDays !== after.cooldownDays || before.maxAttempts !== after.maxAttempts) {
    logEvent("rule", "Search limits changed", {
      detail: `Batch ${before.batch} to ${after.batch}, cooldown ${before.cooldownDays} to ${after.cooldownDays} days, give up after ${before.maxAttempts} to ${after.maxAttempts} tries`, status: "info",
    });
  }
  return c.json(after);
});

/** What missing media will be searched, in what order, and what is cooling down or excluded. Read-only. */
app.get("/api/search-queue", (c) => {
  const status = c.req.query("status") ?? null;
  const instance = c.req.query("instance") ?? null;
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
  const offset = Number(c.req.query("offset") ?? 0);
  const { items, limits } = searchQueue();
  const scoped = instance ? items.filter((i) => i.instanceId === instance) : items;
  const count = (s: string) => scoped.filter((i) => i.status === s).length;
  const shown = status ? scoped.filter((i) => i.status === status) : scoped;
  return c.json({
    limits,
    summary: { queued: count("queued"), cooling: count("cooling"), excluded: count("excluded") },
    total: shown.length,
    items: shown.slice(offset, offset + limit).map(({ kind, url, slug, ...i }) => ({ ...i, instanceKind: kind, link: titleLink(kind, url, slug) })),
  });
});

/** Stop searching for one item (excluded: true), or start again with a fresh set of tries (excluded: false). */
app.post("/api/search-queue/exclude", async (c) => {
  const b = await c.req.json<{ instanceId: string; subject: number; excluded: boolean; label?: string }>();
  const inst = db.prepare("SELECT name FROM instances WHERE id = ?").get(String(b.instanceId));
  if (!inst || !Number.isInteger(b.subject)) return c.json({ error: "Unknown item" }, 400);
  setExcluded(String(b.instanceId), b.subject, Boolean(b.excluded));
  logEvent("rule", b.excluded ? "Excluded from searching" : "Searching restored", { detail: String(b.label ?? b.subject).slice(0, 200), instance: String(inst.name), status: "info" });
  return c.json({ ok: true });
});

app.get("/api/path-maps", (c) => c.json(listMaps()));

app.put("/api/path-maps", async (c) => {
  try {
    const maps = await c.req.json<PathMap[]>();
    saveMaps(maps);
    logEvent("paths", "Saved library paths", { detail: maps.map((m) => `${m.remote} to ${m.local}`).join("; ") || "none" });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  return c.json(listMaps());
});

app.post("/api/path-maps/verify", async (c) => {
  const r = await verifyMaps();
  logEvent("paths", "Verified library paths", { detail: JSON.stringify(r).slice(0, 300) });
  return c.json(r);
});

// Production: the image carries the built web app in ./public. Serve it, with index.html for any other page address
// so a refresh on /issues works. In development there is no ./public and Vite serves the app instead.
if (existsSync("public/index.html")) {
  app.use("/*", serveStatic({ root: "./public" }));
  const page = serveStatic({ path: "./public/index.html" });
  app.get("*", async (c, next) => {
    // Unknown API paths and missing asset files are real 404s, not the app shell.
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/assets/")) return c.notFound();
    return page(c, next);
  });
}

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () => console.log(`librarrian api on :${port}`));

startScheduler();

// Log newly earned awards shortly after boot and every ten minutes, so the record has honest dates.
// Memory is sampled every 30s (a scan peak is short); torrents and disk every ten minutes, then awards are checked.
setInterval(sampleMemory, 30_000);
const sampleAll = () => void refreshMetrics().then((p) => { if (p.length) console.warn("metrics:", p.join("; ")); recordAwards(); });
setTimeout(sampleAll, 5_000);
// Warm the replacements history so the first visit to that page is quick.
setTimeout(() => void listReplacements().catch(() => undefined), 8_000);
setInterval(sampleAll, 10 * 60_000);

// Pick up replacements run before they were tracked. Quiet if an arr is down: it simply tries again on the next start.
setTimeout(() => {
  backfillPastReplacements().then(
    (n) => { if (n > 0) console.log(`Tracked ${n} earlier replacements`); },
    (e: Error) => console.log(`Could not backfill earlier replacements: ${e.message}`),
  );
}, 3000);
