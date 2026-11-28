import { db } from "./db.ts";
import { get, pool, type Kind, type Target } from "./arr.ts";

/**
 * Following "Find subtitles". Bazarr's history has no ids and its times carry no zone, so rather than read it we
 * compare Bazarr's own state: which of a title's files had no subtitles when the search was sent, and which have
 * some now. Bazarr searches in the background, so "nothing yet" turns into "found nothing" only after a grace period.
 */

db.exec(`CREATE TABLE IF NOT EXISTS subtitle_searches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at   TEXT NOT NULL,
  instance_id  TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,  -- the Sonarr or Radarr the title belongs to
  location     TEXT NOT NULL,
  media_ext_id INTEGER NOT NULL,
  without      TEXT NOT NULL                                              -- JSON: paths with no subtitles when sent
);
CREATE INDEX IF NOT EXISTS subtitle_searches_started ON subtitle_searches (started_at);`);

const GRACE_MS = 15 * 60 * 1000;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

interface BzSub { code3?: string; code2?: string; path?: string | null; forced?: boolean; hi?: boolean }
interface BzItem { path?: string; monitored?: boolean; profileId?: number | null; subtitles?: BzSub[]; missing_subtitles?: BzSub[] }
export interface BzFile { path: string; monitored: boolean; profile: number | null; subs: string; missing: string; hasSubs: boolean }

const subsJson = (list: BzSub[] = []) =>
  JSON.stringify(list.map((s) => ({ lang: (s.code3 ?? s.code2 ?? "und").toLowerCase(), embedded: !s.path, forced: !!s.forced, hi: !!s.hi })));
const missingJson = (list: BzSub[] = []) => JSON.stringify(list.map((s) => (s.code3 ?? s.code2 ?? "und").toLowerCase()));

export function bazarrTarget(): { id: string; name: string; target: Target } | null {
  const r = db.prepare("SELECT id, name, url, api_key FROM instances WHERE kind = 'bazarr' AND enabled = 1 ORDER BY created_at LIMIT 1").get();
  return r ? { id: String(r.id), name: String(r.name), target: { kind: "bazarr", url: String(r.url ?? ""), apiKey: String(r.api_key ?? "") } } : null;
}

const upsert = db.prepare("INSERT OR REPLACE INTO bazarr_files (instance_id, path, monitored, profile_id, subs, missing) VALUES (?,?,?,?,?,?)");

/** Bazarr's current view of one series or movie. Also refreshes our copy of it, so the next recheck sees what Bazarr sees. */
export async function refreshBazarrTitle(arrKind: Kind, mediaId: number): Promise<BzFile[]> {
  const bz = bazarrTarget();
  if (!bz) throw new Error("No enabled Bazarr instance.");
  const path = arrKind === "sonarr" ? `/api/episodes?seriesid[]=${mediaId}` : `/api/movies?radarrid[]=${mediaId}`;
  const items = (await get<{ data: BzItem[] }>(bz.target, path, 60000)).data;
  const files: BzFile[] = [];
  for (const e of items) {
    if (!e.path) continue;
    files.push({
      path: e.path, monitored: !!e.monitored, profile: e.profileId ?? null,
      subs: subsJson(e.subtitles), missing: missingJson(e.missing_subtitles), hasSubs: (e.subtitles ?? []).length > 0,
    });
  }
  db.exec("BEGIN");
  try {
    for (const f of files) upsert.run(bz.id, f.path, f.monitored ? 1 : 0, f.profile, f.subs, f.missing);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return files;
}

/** Record that a search is about to be sent for a title. Returns false if Bazarr could not be read first. */
export async function startSubtitleSearch(instanceId: string, arrKind: Kind, mediaId: number, location: string, startedAt: string): Promise<boolean> {
  try {
    const files = await refreshBazarrTitle(arrKind, mediaId);
    const without = files.filter((f) => !f.hasSubs).map((f) => f.path);
    db.prepare("INSERT INTO subtitle_searches (started_at, instance_id, location, media_ext_id, without) VALUES (?,?,?,?,?)")
      .run(startedAt, instanceId, location, mediaId, JSON.stringify(without));
    return true;
  } catch {
    return false;
  }
}

export type SubtitleState = "searching" | "found" | "partial" | "nothing" | "unknown";
export interface SubtitleSearch {
  id: number; startedAt: string; instanceId: string; instanceName: string; location: string;
  files: number; found: number; state: SubtitleState; note: string;
}

const rows = db.prepare(`SELECT s.id, s.started_at, s.instance_id, s.location, s.media_ext_id, s.without, i.name AS instance_name, i.kind
  FROM subtitle_searches s JOIN instances i ON i.id = s.instance_id ORDER BY s.started_at DESC LIMIT 40`);

let cache: { at: number; items: SubtitleSearch[] } | null = null;
export const forgetSubtitleCache = () => { cache = null; };

export async function listSubtitleSearches(): Promise<SubtitleSearch[]> {
  if (cache && Date.now() - cache.at < 15000) return cache.items;
  db.prepare("DELETE FROM subtitle_searches WHERE started_at < ?").run(new Date(Date.now() - KEEP_MS).toISOString());
  const list = rows.all();
  const now = Date.now();
  const live = new Map<string, Promise<BzFile[] | null>>();
  const read = (kind: Kind, id: number) => {
    const k = `${kind}|${id}`;
    if (!live.has(k)) live.set(k, refreshBazarrTitle(kind, id).catch(() => null));
    return live.get(k)!;
  };
  const items: SubtitleSearch[] = [];
  await pool(list, 4, async (r) => {
    const without: string[] = JSON.parse(String(r.without));
    const base = { id: Number(r.id), startedAt: String(r.started_at), instanceId: String(r.instance_id), instanceName: String(r.instance_name), location: String(r.location), files: without.length };
    const now_ = await read(r.kind as Kind, Number(r.media_ext_id));
    if (!now_) { items.push({ ...base, found: 0, state: "unknown", note: "Bazarr could not be reached." }); return; }
    const has = new Set(now_.filter((f) => f.hasSubs).map((f) => f.path));
    const found = without.filter((p) => has.has(p)).length;
    const waiting = now - Date.parse(base.startedAt) < GRACE_MS;
    let state: SubtitleState, note: string;
    if (without.length === 0) { state = "nothing"; note = "Every file already had subtitles when this was sent."; }
    else if (found === without.length) { state = "found"; note = "Subtitles found for every file."; }
    else if (found > 0) { state = waiting ? "searching" : "partial"; note = `Found for ${found} of ${without.length} files${waiting ? ", still searching" : ""}.`; }
    else if (waiting) { state = "searching"; note = "Bazarr is searching."; }
    else { state = "nothing"; note = "Bazarr found nothing for these files."; }
    items.push({ ...base, found, state, note });
  });
  items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  cache = { at: Date.now(), items };
  return items;
}
