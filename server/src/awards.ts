import { db } from "./db.ts";
import { NOT_IGNORED } from "./findings.ts";
import { listRules } from "./rules.ts";
import { NAMES } from "./award-names.ts";
import { metric } from "./metrics.ts";

/**
 * Pointless, honest trophies. Every award is a tier on a ladder, and every ladder reads one number that librarrian really
 * measured (nothing is invented). A tier is earned when the number reaches its threshold. Thresholds grow geometrically
 * from `start` by `factor`, so a ladder is easy at the bottom and silly at the top.
 */
interface Ladder {
  id: string;
  group: string;
  label: string;
  /** What the number counts, e.g. "files". Shown after the number. */
  unit: string;
  start: number;
  factor: number;
  /** Whole numbers only (counts). Otherwise thresholds keep two significant figures. */
  whole: boolean;
  value: () => number;
}

const num = (sql: string, ...args: (string | number)[]) => Number(Object.values(db.prepare(sql).get(...args) ?? { n: 0 })[0] ?? 0);
const qualityCount = (like: string) => num("SELECT COUNT(*) FROM files WHERE quality LIKE ?", like);
const codecCount = (a: string, b: string, c: string) => num("SELECT COUNT(*) FROM files WHERE LOWER(video_codec) IN (?, ?, ?)", a, b, c);
const pathCount = (like: string) => num("SELECT COUNT(*) FROM files WHERE LOWER(path) LIKE ?", like);
const mediaOf = (kind: string) => num("SELECT COUNT(*) FROM media m JOIN instances i ON i.id = m.instance_id WHERE i.kind = ?", kind);
const jobCount = (kind: string) => num("SELECT COUNT(*) FROM jobs WHERE kind = ? AND status = 'ok'", kind);

/** Movies filed under a genre folder, e.g. /shares/movies/Action/<title>/. Each folder level under the movie share is a genre. */
function genreMovies(genres: string[]): number {
  return genres.reduce((n, g) => n + num("SELECT COUNT(*) FROM files WHERE LOWER(path) LIKE ?", `/shares/movies/${g}/%`), 0);
}

interface FileLangs { audio: string[]; subs: string[] }
let langCache: { at: number; rows: FileLangs[] } | null = null;
/** Audio and subtitle language lists of every file, parsed once a minute rather than once per ladder. */
function langs(): FileLangs[] {
  if (langCache && Date.now() - langCache.at < 60_000) return langCache.rows;
  const parse = (s: unknown): string[] => {
    try {
      const v: unknown = JSON.parse(String(s ?? "[]"));
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  };
  const rows = db.prepare("SELECT audio_langs, sub_langs FROM files").all().map((r) => ({ audio: parse(r.audio_langs), subs: parse(r.sub_langs) }));
  langCache = { at: Date.now(), rows };
  return rows;
}
const hasLang = (codes: string[]) => langs().filter((f) => f.audio.some((l) => codes.includes(l.toLowerCase()))).length;

const OPEN = "SELECT COUNT(*) FROM findings f WHERE f.resolved_at IS NULL AND f.check_id = ? AND " + NOT_IGNORED("f");
const openOf = (check: string) => num(OPEN, check);

const LADDERS: Ladder[] = [
  // Library
  { id: "size", group: "Library", label: "Library size", unit: "GB of video", start: 1200, factor: 1.4, whole: false, value: () => num("SELECT COALESCE(SUM(size), 0) / 1e9 FROM files") },
  { id: "files", group: "Library", label: "Files tracked", unit: "files", start: 600, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM files") },
  { id: "series", group: "Library", label: "Series", unit: "series", start: 18, factor: 1.4, whole: true, value: () => mediaOf("sonarr") },
  { id: "movies", group: "Library", label: "Movies", unit: "movies", start: 30, factor: 1.4, whole: true, value: () => mediaOf("radarr") },
  { id: "runtime", group: "Library", label: "Known watch time", unit: "hours of known runtime", start: 150, factor: 1.4, whole: true, value: () => num("SELECT COALESCE(SUM(runtime_secs), 0) / 3600.0 FROM files") },
  { id: "biggest", group: "Library", label: "Biggest single file", unit: "GB", start: 9, factor: 1.4, whole: false, value: () => num("SELECT COALESCE(MAX(size), 0) / 1e9 FROM files") },
  { id: "longest", group: "Library", label: "Longest-running series", unit: "episodes", start: 50, factor: 1.4, whole: true,
    value: () => num("SELECT COALESCE(MAX(c), 0) FROM (SELECT COUNT(*) AS c FROM files f JOIN instances i ON i.id = f.instance_id WHERE i.kind = 'sonarr' GROUP BY f.instance_id, f.media_ext_id)") },
  // Picture and containers
  { id: "p1080", group: "Picture", label: "1080p files", unit: "files", start: 500, factor: 1.4, whole: true, value: () => qualityCount("%1080%") },
  { id: "p2160", group: "Picture", label: "4K files", unit: "files", start: 12, factor: 1.4, whole: true, value: () => qualityCount("%2160%") },
  { id: "remux", group: "Picture", label: "Remuxes", unit: "files", start: 30, factor: 1.4, whole: true, value: () => qualityCount("%remux%") },
  { id: "sd", group: "Picture", label: "Standard-definition files", unit: "files", start: 6, factor: 1.4, whole: true,
    value: () => num("SELECT COUNT(*) FROM files WHERE quality LIKE '%480%' OR quality LIKE '%dvd%' OR quality LIKE '%sdtv%' OR quality LIKE '%360%'") },
  { id: "hevc", group: "Picture", label: "x265 / HEVC files", unit: "files", start: 200, factor: 1.4, whole: true, value: () => codecCount("x265", "h265", "hevc") },
  { id: "h264", group: "Picture", label: "x264 / AVC files", unit: "files", start: 400, factor: 1.4, whole: true, value: () => codecCount("x264", "h264", "avc") },
  { id: "av1", group: "Picture", label: "AV1 files", unit: "files", start: 5, factor: 1.4, whole: true, value: () => codecCount("av1", "av1", "av1") },
  { id: "mkv", group: "Picture", label: "MKV files", unit: "files", start: 550, factor: 1.4, whole: true, value: () => pathCount("%.mkv") },
  { id: "mp4", group: "Picture", label: "MP4 files", unit: "files", start: 30, factor: 1.4, whole: true, value: () => pathCount("%.mp4") },
  { id: "avi", group: "Picture", label: "AVI files", unit: "files", start: 7, factor: 1.4, whole: true, value: () => pathCount("%.avi") },
  // Sound and subtitles
  { id: "audiolangs", group: "Sound", label: "Audio languages heard", unit: "languages", start: 3, factor: 1.4, whole: true, value: () => new Set(langs().flatMap((f) => f.audio.map((l) => l.toLowerCase()))).size },
  { id: "jpn", group: "Sound", label: "Japanese audio", unit: "files", start: 360, factor: 1.4, whole: true, value: () => hasLang(["jpn", "ja", "japanese"]) },
  { id: "kor", group: "Sound", label: "Korean audio", unit: "files", start: 35, factor: 1.4, whole: true, value: () => hasLang(["kor", "ko", "korean"]) },
  { id: "multiaudio", group: "Sound", label: "Files with 3+ audio tracks", unit: "files", start: 40, factor: 1.4, whole: true, value: () => langs().filter((f) => f.audio.length >= 3).length },
  { id: "subbed", group: "Sound", label: "Files with subtitles", unit: "files", start: 480, factor: 1.4, whole: true, value: () => langs().filter((f) => f.subs.length > 0).length },
  { id: "sublangs", group: "Sound", label: "Subtitle languages", unit: "languages", start: 7, factor: 1.4, whole: true, value: () => new Set(langs().flatMap((f) => f.subs.map((l) => l.toLowerCase()))).size },
  { id: "foreign", group: "Sound", label: "Foreign-language titles", unit: "titles", start: 20, factor: 1.4, whole: true,
    value: () => num("SELECT COUNT(*) FROM media WHERE original_language IS NOT NULL AND LOWER(original_language) NOT IN ('english', '')") },
  { id: "origlangs", group: "Sound", label: "Original languages", unit: "languages", start: 1, factor: 1.4, whole: true,
    value: () => num("SELECT COUNT(DISTINCT LOWER(original_language)) FROM media WHERE original_language IS NOT NULL AND original_language != ''") },
  // Findings
  { id: "resolved", group: "Findings", label: "Issues cleared", unit: "issues", start: 100, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM findings WHERE resolved_at IS NOT NULL") },
  { id: "seen", group: "Findings", label: "Issues ever spotted", unit: "issues", start: 180, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM findings") },
  { id: "openmissing", group: "Findings", label: "Missing media open", unit: "items", start: 40, factor: 1.4, whole: true, value: () => openOf("missing-media") },
  { id: "openorphans", group: "Findings", label: "Unclaimed videos open", unit: "files", start: 12, factor: 1.4, whole: true, value: () => openOf("orphan-file") },
  { id: "opennosubs", group: "Findings", label: "Files with no subtitles open", unit: "files", start: 25, factor: 1.4, whole: true, value: () => openOf("no-subtitles") },
  { id: "openaudio", group: "Findings", label: "Wrong-audio files open", unit: "files", start: 1, factor: 1.4, whole: true, value: () => openOf("original-audio") },
  { id: "openall", group: "Findings", label: "Open issues in total", unit: "issues", start: 80, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM findings f WHERE f.resolved_at IS NULL AND " + NOT_IGNORED("f")) },
  { id: "ignores", group: "Findings", label: "Titles left alone", unit: "ignores", start: 2, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM ignores") },
  // Work done
  { id: "syncs", group: "Activity", label: "Library syncs", unit: "syncs", start: 5, factor: 1.4, whole: true, value: () => jobCount("sync") },
  { id: "audits", group: "Activity", label: "Audits", unit: "audits", start: 4, factor: 1.4, whole: true, value: () => jobCount("audit") },
  { id: "jobs", group: "Activity", label: "Jobs run", unit: "jobs", start: 65, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM jobs") },
  { id: "events", group: "Activity", label: "History entries", unit: "entries", start: 65, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM events") },
  { id: "fixes", group: "Activity", label: "Fixes run", unit: "fixes", start: 1, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM events WHERE category = 'fix'") },
  { id: "searches", group: "Activity", label: "Searches sent", unit: "searches", start: 7, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM replacements WHERE fix_id = 'search-missing'") },
  { id: "replacements", group: "Activity", label: "Replacements tracked", unit: "replacements", start: 18, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM replacements") },
  { id: "days", group: "Activity", label: "Days on duty", unit: "days", start: 1, factor: 1.35, whole: true,
    value: () => num("SELECT COALESCE(CAST(julianday('now') - julianday(MIN(t)) AS INTEGER), 0) FROM (SELECT MIN(at) AS t FROM events UNION ALL SELECT MIN(started_at) FROM jobs)") },
  { id: "instances", group: "Activity", label: "Instances connected", unit: "instances", start: 1, factor: 1.2, whole: true, value: () => num("SELECT COUNT(*) FROM instances WHERE enabled = 1") },
  { id: "rules", group: "Activity", label: "Rules switched on", unit: "rules", start: 2, factor: 1.3, whole: true, value: () => listRules().filter((r) => r.enabled).length },
  // Torrents, disk and memory (sampled by metrics.ts)
  { id: "upload", group: "Torrents", label: "Uploaded in total", unit: "TB", start: 0.2, factor: 1.5, whole: false, value: () => metric("torrent_uploaded_tb") },
  { id: "bestratio", group: "Torrents", label: "Best share ratio", unit: "ratio", start: 0.5, factor: 1.25, whole: false, value: () => metric("torrent_best_ratio") },
  { id: "torrents", group: "Torrents", label: "Torrents in the client", unit: "torrents", start: 10, factor: 1.4, whole: true, value: () => metric("torrent_count") },
  { id: "ratio1", group: "Torrents", label: "Torrents at ratio 1 or better", unit: "torrents", start: 5, factor: 1.4, whole: true, value: () => metric("torrent_ratio_ok") },
  { id: "seeddays", group: "Torrents", label: "Seeding time, all torrents added up", unit: "days", start: 100, factor: 1.6, whole: true, value: () => metric("torrent_seed_days") },
  { id: "private", group: "Torrents", label: "Private-tracker torrents", unit: "torrents", start: 5, factor: 1.4, whole: true, value: () => metric("torrent_private") },
  { id: "ratio10", group: "Torrents", label: "Torrents at ratio 10 or better", unit: "torrents", start: 1, factor: 1.45, whole: true, value: () => metric("torrent_ratio10") },
  { id: "cleanupcands", group: "Torrents", label: "Torrents your cleanup rules would remove", unit: "torrents", start: 1, factor: 1.5, whole: true, value: () => openOf("torrent-cleanup") },
  { id: "cleanupdone", group: "Torrents", label: "Torrents removed from rTorrent by Librarrian", unit: "torrents", start: 1, factor: 1.5, whole: true, value: () => metric("torrents_removed") },
  { id: "diskused", group: "System", label: "Disk space in use", unit: "TB", start: 0.5, factor: 1.35, whole: false, value: () => metric("disk_used_tb") },
  { id: "diskpct", group: "System", label: "How full the array is", unit: "%", start: 50, factor: 1.0365, whole: true, value: () => metric("disk_used_pct") },
  { id: "mempeak", group: "System", label: "Peak memory librarrian has used", unit: "MB", start: 60, factor: 1.25, whole: true, value: () => metric("mem_peak_mb") },
  // Genres. Movies come from the genre folders Radarr files them under; anime is whatever lives on the anime share.
  { id: "animeeps", group: "Genres", label: "Anime episodes", unit: "episodes", start: 20, factor: 1.5, whole: true, value: () => pathCount("/shares/anime/%") },
  { id: "animeseries", group: "Genres", label: "Anime series", unit: "series", start: 2, factor: 1.4, whole: true,
    value: () => num("SELECT COUNT(*) FROM (SELECT DISTINCT instance_id, media_ext_id FROM files WHERE LOWER(path) LIKE '/shares/anime/%')") },
  ...(["action", "drama", "comedy", "adventure", "animation", "thriller"] as const).map((g): Ladder => ({
    id: g, group: "Genres", label: `${g[0].toUpperCase()}${g.slice(1)} movies`, unit: "movies", start: 1, factor: g === "action" ? 1.4 : 1.3, whole: true,
    value: () => genreMovies(g === "animation" ? ["animation", "anime"] : [g]),
  })),
  // Teasing ones
  { id: "shredder", group: "Teasing", label: "Files sent to the shredder by Replace", unit: "files", start: 1, factor: 1.5, whole: true, value: () => num("SELECT COUNT(*) FROM replacements WHERE fix_id = 'replace-file'") },
  { id: "freeloader", group: "Teasing", label: "Torrents under ratio 1", unit: "torrents", start: 5, factor: 1.35, whole: true, value: () => Math.max(0, metric("torrent_count") - metric("torrent_ratio_ok")) },
  { id: "deadweight", group: "Teasing", label: "Torrents that never uploaded a byte", unit: "torrents", start: 1, factor: 1.4, whole: true, value: () => metric("torrent_zero") },
  { id: "mysterymeat", group: "Teasing", label: "Files with no usable audio language tag", unit: "files", start: 5, factor: 1.5, whole: true, value: () => langs().filter((f) => f.audio.every((l) => ["", "und", "zxx", "mis", "mul"].includes(l.toLowerCase()))).length },
  { id: "noruntime", group: "Teasing", label: "Files whose runtime nobody reported", unit: "files", start: 10, factor: 1.5, whole: true, value: () => num("SELECT COUNT(*) FROM files WHERE runtime_secs IS NULL OR runtime_secs = 0") },
  { id: "longtitle", group: "Teasing", label: "Longest title", unit: "characters", start: 20, factor: 1.08, whole: true, value: () => num("SELECT COALESCE(MAX(LENGTH(title)), 0) FROM media") },
  // Names
  { id: "filename", group: "Names", label: "Longest file name", unit: "characters", start: 60, factor: 1.12, whole: true,
    value: () => Math.max(0, ...db.prepare("SELECT path FROM files").all().map((r) => (String(r.path).split("/").pop() ?? "").length)) },
  { id: "nonascii", group: "Names", label: "Files with fancy characters in the path", unit: "files", start: 5, factor: 1.4, whole: true,
    // eslint-disable-next-line no-control-regex -- deliberately matching anything outside printable ASCII
    value: () => db.prepare("SELECT path FROM files").all().filter((r) => /[^\x20-\x7e]/.test(String(r.path))).length },
  { id: "the", group: "Names", label: "Titles that start with “The”", unit: "titles", start: 7, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM media WHERE title LIKE 'The %'") },
  { id: "colon", group: "Names", label: "Titles with a colon", unit: "titles", start: 9, factor: 1.4, whole: true, value: () => num("SELECT COUNT(*) FROM media WHERE title LIKE '%:%'") },
];

const TIERS = 20;

/** Two significant figures, so a threshold reads as "1,600" and not "1,597.3". */
const round2 = (n: number) => (n === 0 ? 0 : Number(n.toPrecision(2)));

/** The thresholds of one ladder: strictly increasing, and whole numbers for counts. */
export function thresholds(l: Pick<Ladder, "start" | "factor" | "whole">): number[] {
  const out: number[] = [];
  for (let i = 0; i < TIERS; i++) {
    let t = round2(l.start * l.factor ** i);
    if (l.whole) t = Math.max(1, Math.round(t));
    const prev = out[i - 1];
    if (prev !== undefined && t <= prev) t = l.whole ? prev + 1 : round2(prev * 1.05);
    out.push(t);
  }
  return out;
}

export interface AwardTier { name: string; threshold: number; earned: boolean }
export interface AwardLadder {
  id: string; group: string; label: string; unit: string; value: number; earned: number; whole: boolean;
  tiers: AwardTier[]; nextProgress: number | null;
}

export interface Awards { total: number; earned: number; ladders: AwardLadder[] }

/** Every ladder with its current value and which tiers that value has reached. */
export function awards(sticky = true): Awards {
  langCache = null;
  // Tiers already in the record stay earned even if the number later falls (re-encodes, deletions, fixed issues).
  const logged = new Set(sticky ? db.prepare("SELECT ladder_id, tier FROM award_log").all().map((r) => `${r.ladder_id}:${r.tier}`) : []);
  const ladders = LADDERS.map((l): AwardLadder => {
    const names = (NAMES[l.id] ?? "").split("|");
    const value = l.value();
    const th = thresholds(l);
    const tiers = th.map((t, i) => ({ name: names[i] ?? `Tier ${i + 1}`, threshold: t, earned: value >= t || logged.has(`${l.id}:${i + 1}`) }));
    const earned = tiers.filter((t) => t.earned).length;
    const next = tiers[earned];
    const prev = earned > 0 ? tiers[earned - 1].threshold : 0;
    return {
      id: l.id, group: l.group, label: l.label, unit: l.unit, whole: l.whole, value: l.whole ? Math.floor(value) : round2(value), earned, tiers,
      nextProgress: next ? Math.max(0, Math.min(1, (value - prev) / (next.threshold - prev))) : null,
    };
  });
  return { total: ladders.length * TIERS, earned: ladders.reduce((n, l) => n + l.earned, 0), ladders };
}

/** For tests and sanity checks: how many named tiers the table holds in total, and the ladders missing a full set. */
export function awardInventory() {
  const short = LADDERS.filter((l) => (NAMES[l.id] ?? "").split("|").length !== TIERS).map((l) => l.id);
  const all = LADDERS.flatMap((l) => (NAMES[l.id] ?? "").split("|"));
  return { ladders: LADDERS.length, names: all.length, unique: new Set(all).size, short };
}

/** Points for a tier: higher rungs are worth more. */
export const pointsFor = (tier: number) => 25 * tier;

const HAVE = db.prepare("SELECT 1 FROM award_log WHERE ladder_id = ? AND tier = ?");
const ADD = db.prepare("INSERT OR IGNORE INTO award_log (ladder_id, tier, name, detail, points, earned_at) VALUES (?, ?, ?, ?, ?, ?)");

/** Log every tier that is earned now and not yet in the record. The first run logs everything already earned at once. */
export function recordAwards(): number {
  const now = new Date().toISOString();
  let added = 0;
  for (const l of awards(false).ladders) {
    l.tiers.forEach((t, i) => {
      if (!t.earned || HAVE.get(l.id, i + 1)) return;
      const shown = l.whole ? Math.floor(l.value).toLocaleString("en-US") : String(l.value);
      ADD.run(l.id, i + 1, t.name, `rung ${i + 1} of ${l.tiers.length} · ${shown} ${l.unit}`, pointsFor(i + 1), now);
      added++;
    });
  }
  return added;
}

export interface RecordEntry { ladderId: string; ladder: string; tier: number; name: string; detail: string; points: number; earnedAt: string; total: number }

/** The newest entries with the running point total after each one, plus the overall totals. */
export function record(limit: number) {
  recordAwards();
  const rows = db.prepare("SELECT ladder_id, tier, name, detail, points, earned_at FROM award_log ORDER BY earned_at ASC, points ASC, ladder_id ASC").all();
  let total = 0;
  const all: RecordEntry[] = rows.map((r) => {
    total += Number(r.points);
    return { ladderId: String(r.ladder_id), ladder: LADDERS.find((l) => l.id === r.ladder_id)?.label ?? String(r.ladder_id), tier: Number(r.tier), name: String(r.name), detail: String(r.detail), points: Number(r.points), earnedAt: String(r.earned_at), total };
  });
  return { entries: all.length, points: total, latest: all.slice(-limit).reverse() };
}
