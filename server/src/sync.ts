import { db } from "./db.ts";
import { get, pool, testConnection, type Kind, type Target } from "./arr.ts";
import { clientVersion, isTorrentKind } from "./torrents.ts";

const running = new Set<string>();

const COLUMNS = new Set([
  "reachable", "version", "error", "tested_at", "sync_status", "sync_stage", "sync_done", "sync_total",
  "sync_started", "sync_finished", "sync_error",
]);

const setState = (id: string, patch: Record<string, string | number | null>) => {
  db.prepare("INSERT OR IGNORE INTO instance_state (instance_id) VALUES (?)").run(id);
  for (const [col, val] of Object.entries(patch)) {
    if (!COLUMNS.has(col)) throw new Error(`Unknown instance_state column: ${col}`);
    // SAFETY: col is checked against the COLUMNS allowlist above; the value is bound.
    db.prepare(`UPDATE instance_state SET ${col} = ? WHERE instance_id = ?`).run(val, id);
  }
};

export async function testInstance(id: string, t: Target) {
  try {
    const version = isTorrentKind(t.kind) ? await clientVersion(t) : await testConnection(t);
    setState(id, { reachable: 1, version, error: null, tested_at: new Date().toISOString() });
  } catch (e) {
    setState(id, { reachable: 0, error: (e as Error).message, tested_at: new Date().toISOString() });
  }
}

export const isSyncing = (id: string) => running.has(id);

/** Runs a sync to completion. Resolves to a one-line summary; rejects on failure. Returns null if already running. */
export async function syncInstance(id: string, t: Target): Promise<string | null> {
  if (running.has(id)) return null;
  running.add(id);
  setState(id, {
    sync_status: "running", sync_stage: "Connecting", sync_done: 0, sync_total: 0,
    sync_started: new Date().toISOString(), sync_finished: null, sync_error: null,
  });
  try {
    await run(id, t);
    setState(id, { sync_status: "ok", sync_stage: null, sync_finished: new Date().toISOString() });
    const c = db.prepare("SELECT (SELECT COUNT(*) FROM media WHERE instance_id = ?) AS m, (SELECT COUNT(*) FROM files WHERE instance_id = ?) AS f").get(id, id) as { m: number; f: number };
    return t.kind === "bazarr" ? `${((db.prepare("SELECT COUNT(*) AS n FROM bazarr_files WHERE instance_id = ?").get(id) as { n: number }).n).toLocaleString()} files known to Bazarr` : `${c.m.toLocaleString()} titles, ${c.f.toLocaleString()} files`;
  } catch (e) {
    setState(id, { sync_status: "failed", sync_stage: null, sync_error: (e as Error).message, sync_finished: new Date().toISOString() });
    throw e;
  } finally {
    running.delete(id);
  }
}

async function run(id: string, t: Target) {
  await testInstance(id, t);
  const st = db.prepare("SELECT reachable, error FROM instance_state WHERE instance_id = ?").get(id) as any;
  if (!st.reachable) throw new Error(st.error ?? "Unreachable");
  if (isTorrentKind(t.kind)) return;   // nothing to sync: it is only read when following a replacement
  if (t.kind !== "bazarr") {
    await syncRootFolders(id, t);
    await syncQualityProfiles(id, t);
  }
  if (t.kind === "sonarr") return syncSonarr(id, t);
  if (t.kind === "radarr") return syncRadarr(id, t);
  if (t.kind === "bazarr") return syncBazarr(id, t);
}

interface BzSub { code3?: string; code2?: string; path?: string | null; forced?: boolean; hi?: boolean }
interface BzItem { path?: string; monitored?: boolean; profileId?: number | null; subtitles?: BzSub[]; missing_subtitles?: BzSub[]; sonarrSeriesId?: number }

const bzSubs = (list: BzSub[] = []) =>
  JSON.stringify(list.map((s) => ({ lang: (s.code3 ?? s.code2 ?? "und").toLowerCase(), embedded: !s.path, forced: !!s.forced, hi: !!s.hi })));
const bzMissing = (list: BzSub[] = []) => JSON.stringify(list.map((s) => (s.code3 ?? s.code2 ?? "und").toLowerCase()));

/** Bazarr's view of every episode and movie: subtitles it has, subtitles it still wants, monitored, language profile. */
async function syncBazarr(id: string, t: Target) {
  setState(id, { sync_stage: "Reading series" });
  const series = (await get<{ data: BzItem[] }>(t, "/api/series?start=0&length=-1", 120000)).data;
  setState(id, { sync_stage: "Reading episodes", sync_done: 0, sync_total: series.length });
  const profileOf = new Map(series.map((s) => [s.sonarrSeriesId, s.profileId ?? null]));
  const rows: { path: string; monitored: boolean; profile: number | null; subs: string; missing: string }[] = [];
  const ids = series.map((s) => s.sonarrSeriesId).filter((x): x is number => typeof x === "number");
  const batches: number[][] = [];
  for (let i = 0; i < ids.length; i += 25) batches.push(ids.slice(i, i + 25));
  let done = 0;
  await pool(batches, 4, async (batch) => {
    const res = await get<{ data: BzItem[] }>(t, `/api/episodes?${batch.map((x) => `seriesid[]=${x}`).join("&")}`, 120000);
    for (const e of res.data) {
      if (e.path) rows.push({ path: e.path, monitored: !!e.monitored, profile: profileOf.get(e.sonarrSeriesId) ?? null, subs: bzSubs(e.subtitles), missing: bzMissing(e.missing_subtitles) });
    }
    done += batch.length;
    setState(id, { sync_done: done });
  });
  setState(id, { sync_stage: "Reading movies" });
  for (const m of (await get<{ data: BzItem[] }>(t, "/api/movies?start=0&length=-1", 120000)).data) {
    if (m.path) rows.push({ path: m.path, monitored: !!m.monitored, profile: m.profileId ?? null, subs: bzSubs(m.subtitles), missing: bzMissing(m.missing_subtitles) });
  }
  setState(id, { sync_stage: "Saving" });
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM bazarr_files WHERE instance_id = ?").run(id);
    const ins = db.prepare("INSERT OR REPLACE INTO bazarr_files (instance_id, path, monitored, profile_id, subs, missing) VALUES (?,?,?,?,?,?)");
    for (const r of rows) ins.run(id, r.path, r.monitored ? 1 : 0, r.profile, r.subs, r.missing);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const secs = (s?: string): number | null => {
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(s ?? "");
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
};
const langs = (v?: string) => JSON.stringify((v ?? "").split("/").map((x) => x.trim()).filter(Boolean));

/** The library folders this arr manages. The orphan check only ever looks inside these. */
async function syncRootFolders(id: string, t: Target) {
  const roots = await get<{ path: string }[]>(t, "/api/v3/rootfolder", 30000);
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM root_folders WHERE instance_id = ?").run(id);
    const ins = db.prepare("INSERT OR IGNORE INTO root_folders (instance_id, path) VALUES (?, ?)");
    for (const r of roots) ins.run(id, r.path.replace(/\/+$/, ""));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

async function syncQualityProfiles(id: string, t: Target) {
  const profiles = await get<{ id: number; name: string }[]>(t, "/api/v3/qualityprofile", 30000);
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM quality_profiles WHERE instance_id = ?").run(id);
    const insert = db.prepare("INSERT INTO quality_profiles (instance_id, profile_id, name) VALUES (?, ?, ?)");
    for (const p of profiles) insert.run(id, p.id, p.name);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

async function syncRadarr(id: string, t: Target) {
  setState(id, { sync_stage: "Reading movies" });
  const movies = await get<any[]>(t, "/api/v3/movie", 120000);
  const insM = db.prepare("INSERT OR REPLACE INTO media (instance_id, ext_id, title, year, path, monitored, original_language, link_slug, quality_profile_id) VALUES (?,?,?,?,?,?,?,?,?)");
  const insF = db.prepare(`INSERT OR REPLACE INTO files
    (instance_id, ext_id, media_ext_id, path, size, runtime_secs, quality, audio_langs, sub_langs, video_codec)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM files WHERE instance_id = ?").run(id);
    db.prepare("DELETE FROM media WHERE instance_id = ?").run(id);
    movies.forEach((m, i) => {
      insM.run(id, m.id, m.title, m.year ?? null, m.path ?? null, m.monitored ? 1 : 0, m.originalLanguage?.name ?? null, m.tmdbId ? String(m.tmdbId) : null, m.qualityProfileId ?? null);
      const f = m.movieFile;
      if (f) {
        const mi = f.mediaInfo ?? {};
        insF.run(id, f.id, m.id, f.path ?? "", f.size ?? null, secs(mi.runTime), f.quality?.quality?.name ?? null,
          langs(mi.audioLanguages), langs(mi.subtitles), mi.videoCodec ?? null);
      }
      if (i % 200 === 0) setState(id, { sync_stage: "Reading movies", sync_done: i, sync_total: movies.length });
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  setState(id, { sync_done: movies.length, sync_total: movies.length });
}

async function syncSonarr(id: string, t: Target) {
  setState(id, { sync_stage: "Reading series" });
  const series = await get<any[]>(t, "/api/v3/series", 120000);
  setState(id, { sync_stage: "Reading episode files", sync_done: 0, sync_total: series.length });

  // Fetch concurrently (async I/O), write on the single sync thread afterwards.
  const results = new Map<number, any[]>();
  let done = 0;
  await pool(series, 6, async (s) => {
    results.set(s.id, await get<any[]>(t, `/api/v3/episodefile?seriesId=${s.id}`, 60000));
    setState(id, { sync_done: ++done });
  });

  const insM = db.prepare("INSERT OR REPLACE INTO media (instance_id, ext_id, title, year, path, monitored, original_language, link_slug, quality_profile_id) VALUES (?,?,?,?,?,?,?,?,?)");
  const insF = db.prepare(`INSERT OR REPLACE INTO files
    (instance_id, ext_id, media_ext_id, path, size, runtime_secs, quality, audio_langs, sub_langs, video_codec)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  setState(id, { sync_stage: "Saving" });
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM files WHERE instance_id = ?").run(id);
    db.prepare("DELETE FROM media WHERE instance_id = ?").run(id);
    for (const s of series) {
      insM.run(id, s.id, s.title, s.year ?? null, s.path ?? null, s.monitored ? 1 : 0, s.originalLanguage?.name ?? null, s.titleSlug ?? null, s.qualityProfileId ?? null);
      for (const f of results.get(s.id) ?? []) {
        const mi = f.mediaInfo ?? {};
        insF.run(id, f.id, s.id, f.path ?? "", f.size ?? null, secs(mi.runTime), f.quality?.quality?.name ?? null,
          langs(mi.audioLanguages), langs(mi.subtitles), mi.videoCodec ?? null);
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Raised when the arr no longer has the title (it was deleted there). */
export class TitleGone extends Error {}

/**
 * Re-read one series or movie and replace just its rows. A bulk sync wipes and rewrites the whole instance; this
 * touches only the title, so it is safe to run while nothing else is syncing. Throws TitleGone on a 404.
 */
export async function resyncTitle(id: string, t: Target, mediaId: number): Promise<void> {
  const insM = db.prepare("INSERT OR REPLACE INTO media (instance_id, ext_id, title, year, path, monitored, original_language, link_slug, quality_profile_id) VALUES (?,?,?,?,?,?,?,?,?)");
  const insF = db.prepare(`INSERT OR REPLACE INTO files
    (instance_id, ext_id, media_ext_id, path, size, runtime_secs, quality, audio_langs, sub_langs, video_codec)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const fileArgs = (f: any, mediaExtId: number) => {
    const mi = f.mediaInfo ?? {};
    return [id, f.id, mediaExtId, f.path ?? "", f.size ?? null, secs(mi.runTime), f.quality?.quality?.name ?? null,
      langs(mi.audioLanguages), langs(mi.subtitles), mi.videoCodec ?? null] as const;
  };
  try {
    if (t.kind === "radarr") {
      const m = await get<any>(t, `/api/v3/movie/${mediaId}`, 30000);
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM files WHERE instance_id = ? AND media_ext_id = ?").run(id, mediaId);
        insM.run(id, m.id, m.title, m.year ?? null, m.path ?? null, m.monitored ? 1 : 0, m.originalLanguage?.name ?? null, m.tmdbId ? String(m.tmdbId) : null, m.qualityProfileId ?? null);
        if (m.movieFile) insF.run(...fileArgs(m.movieFile, m.id));
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } else {
      const [s, files] = await Promise.all([
        get<any>(t, `/api/v3/series/${mediaId}`, 30000),
        get<any[]>(t, `/api/v3/episodefile?seriesId=${mediaId}`, 60000),
      ]);
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM files WHERE instance_id = ? AND media_ext_id = ?").run(id, mediaId);
        insM.run(id, s.id, s.title, s.year ?? null, s.path ?? null, s.monitored ? 1 : 0, s.originalLanguage?.name ?? null, s.titleSlug ?? null, s.qualityProfileId ?? null);
        for (const f of files) insF.run(...fileArgs(f, s.id));
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    }
  } catch (e) {
    if (/HTTP 404/.test((e as Error).message)) throw new TitleGone(`${t.kind} no longer has id ${mediaId}`);
    throw e;
  }
}

export type { Kind };
