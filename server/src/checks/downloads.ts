import { get, type Target } from "../arr.ts";
import { hashId, recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const GRACE_DAYS = 7;

interface QueueRecord {
  id: number; title?: string; status?: string; added?: string; downloadId?: string; errorMessage?: string;
  trackedDownloadStatus?: string; trackedDownloadState?: string; size?: number; sizeleft?: number;
  statusMessages?: { title?: string; messages?: string[] }[];
  episodeId?: number; seriesId?: number; movieId?: number; series?: { title?: string }; movie?: { title?: string };
}

/** Every queue record, across pages. The queue is small; pageSize 500 normally means one request. */
export async function fetchQueue(t: Target): Promise<QueueRecord[]> {
  const extra = t.kind === "sonarr" ? "&includeSeries=true&includeEpisode=true" : "&includeMovie=true";
  const all: QueueRecord[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await get<{ totalRecords: number; records: QueueRecord[] }>(t, `/api/v3/queue?page=${page}&pageSize=500${extra}`, 30000);
    all.push(...res.records);
    if (all.length >= res.totalRecords || res.records.length === 0) break;
  }
  return all;
}

const reasonOf = (r: QueueRecord): string => {
  const msgs = (r.statusMessages ?? []).flatMap((m) => [m.title, ...(m.messages ?? [])]).filter((x): x is string => !!x);
  return r.errorMessage ?? (msgs.length ? msgs.join(" · ") : "");
};

/** One entry per download: a season pack is a single download, however many episodes it covers. */
function byDownload(records: QueueRecord[]): Map<string, QueueRecord[]> {
  const groups = new Map<string, QueueRecord[]>();
  for (const r of records) {
    const key = r.downloadId ?? `queue-${r.id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return groups;
}

/** Pure: turn queue records into stuck-download and stuck-import findings. `nowMs` is injected for testing. */
export function classifyQueue(records: QueueRecord[], nowMs: number): { download: NewFinding[]; imports: NewFinding[] } {
  const download: NewFinding[] = [], imports: NewFinding[] = [];
  for (const [key, group] of byDownload(records)) {
    const r = group[0];
    const added = r.added ? new Date(r.added).getTime() : NaN;
    const age = Number.isFinite(added) ? nowMs - added : 0;
    const state = r.trackedDownloadState ?? "", status = r.status ?? "";
    const why = reasonOf(r);
    const what = r.series?.title ?? r.movie?.title ?? r.title ?? "Unknown";
    const covers = group.length > 1 ? ` (covers ${group.length} items)` : "";
    const base = { subject: hashId(key), mediaExtId: r.seriesId ?? r.movieId, location: what, path: r.title };
    const pct = r.size ? Math.round(((r.size - (r.sizeleft ?? 0)) / r.size) * 100) : null;

    const failed = status === "failed" || state === "downloadFailed" || state === "failedPending";
    const stalled = status === "warning" && /stalled/i.test(why);
    if (failed || stalled) {
      download.push({ ...base, escalateTo: "high",
        reason: `${failed ? "Download failed" : "Download stalled"}${covers}${why ? `: ${why}` : "."}` });
    } else if (state === "downloading" && age > 3 * DAY) {
      download.push({ ...base,
        reason: `Still downloading ${Math.floor(age / DAY)} days after it was grabbed${pct === null ? "" : `, ${pct}% done`}${covers}.` });
    }

    const blocked = state === "importBlocked" || state === "importFailed";
    if (blocked && age > HOUR) {
      imports.push({ ...base, escalateTo: "high",
        reason: `Finished downloading but the arr cannot import it${covers}${why ? `: ${why}` : "."}` });
    } else if (state === "importPending" && age > DAY) {
      imports.push({ ...base,
        reason: `Finished downloading ${Math.floor(age / DAY)} days ago and is still waiting to be imported${covers}${why ? `: ${why}` : "."}` });
    }
  }
  return { download, imports };
}

interface Rules { download: boolean; imports: boolean; missing: boolean }

export async function arrChecks(id: string, t: Target, now: string, rules: Rules): Promise<string[]> {
  const out: string[] = [];
  const queue = await fetchQueue(t);

  if (rules.download || rules.imports) {
    const { download, imports } = classifyQueue(queue, Date.parse(now));
    if (rules.download) {
      recordFindings(id, "download-stuck", ruleSeverity("download-stuck"), "Download stuck", now, download);
      out.push(`${queue.length} in queue, ${download.length} download problems`);
    }
    if (rules.imports) {
      recordFindings(id, "import-stuck", ruleSeverity("import-stuck"), "Import stuck", now, imports);
      out.push(`${imports.length} import problems`);
    }
  }

  if (rules.missing) {
    const inQueue = new Set(queue.flatMap((q) => [q.episodeId, q.movieId]).filter((x): x is number => typeof x === "number"));
    const missing = t.kind === "sonarr" ? await missingEpisodes(t, inQueue, Date.parse(now)) : await missingMovies(t, inQueue, Date.parse(now));
    recordFindings(id, "missing-media", ruleSeverity("missing-media"), "Monitored but no file", now, missing);
    out.push(`${missing.length} monitored with no file`);
  }
  return out;
}

const day = (iso?: string) => (iso ? iso.slice(0, 10) : "");
const searched = (iso?: string) => (iso && !iso.startsWith("0001") ? ` Last searched ${day(iso)}.` : " Never searched.");

interface Episode {
  id: number; seriesId: number; seasonNumber: number; episodeNumber: number; title?: string;
  airDateUtc?: string; lastSearchTime?: string; series?: { title?: string };
}

async function missingEpisodes(t: Target, inQueue: Set<number>, nowMs: number): Promise<NewFinding[]> {
  const out: NewFinding[] = [];
  for (let page = 1; page <= 50; page++) {
    const res = await get<{ totalRecords: number; records: Episode[] }>(
      t, `/api/v3/wanted/missing?page=${page}&pageSize=500&monitored=true&includeSeries=true&sortKey=airDateUtc&sortDirection=ascending`, 60000);
    for (const e of res.records) {
      const aired = e.airDateUtc ? Date.parse(e.airDateUtc) : NaN;
      if (e.seasonNumber === 0 || inQueue.has(e.id) || !Number.isFinite(aired) || nowMs - aired < GRACE_DAYS * DAY) continue;
      const code = `S${String(e.seasonNumber).padStart(2, "0")}E${String(e.episodeNumber).padStart(2, "0")}`;
      out.push({
        subject: e.id, mediaExtId: e.seriesId, location: e.series?.title ?? "Unknown series",
        reason: `${code}${e.title ? ` "${e.title}"` : ""} aired ${day(e.airDateUtc)} and has no file.${searched(e.lastSearchTime)}`,
      });
    }
    if (page * 500 >= res.totalRecords || res.records.length === 0) break;
  }
  return out;
}

interface Movie {
  id: number; title: string; year?: number; monitored: boolean; hasFile: boolean; isAvailable: boolean; lastSearchTime?: string;
  inCinemas?: string; digitalRelease?: string; physicalRelease?: string;
  /** The arr's own verdict: "announced" (not out yet), "inCinemas" or "released". */
  status?: string;
}

/** Days after a home release (digital or disc) before a search is worth making: releases take a little while to reach trackers. */
const HOME_RELEASE_GRACE_DAYS = 3;
/** For a film with no home-release date at all, how long after cinemas it is treated as out. Old films often have only this date. */
const CINEMA_ONLY_DAYS = 120;

/**
 * Whether a movie can sensibly be searched for. Radarr's own isAvailable can be true as soon as a film is in cinemas,
 * when only cams exist. So this wants a digital or disc release date that has passed, or, with no such date, a long-ago cinema run.
 * Returns the human reason when it is out, or null when it should not be searched.
 */
export function releasedReason(m: Movie, nowMs: number): string | null {
  // The arr says it is not out. A past date alongside that is stale or a placeholder (release dates get moved), so it is not trusted.
  if (m.status === "announced") return null;
  const past = (iso: string | undefined, days: number) => (iso ? nowMs - Date.parse(iso) >= days * DAY : false);
  if (past(m.digitalRelease, HOME_RELEASE_GRACE_DAYS)) return `Released digitally ${day(m.digitalRelease)}`;
  if (past(m.physicalRelease, HOME_RELEASE_GRACE_DAYS)) return `Released on disc ${day(m.physicalRelease)}`;
  if (!m.digitalRelease && !m.physicalRelease && past(m.inCinemas, CINEMA_ONLY_DAYS)) return `In cinemas ${day(m.inCinemas)}, no home release date listed`;
  return null;
}

async function missingMovies(t: Target, inQueue: Set<number>, nowMs: number): Promise<NewFinding[]> {
  const movies = await get<Movie[]>(t, "/api/v3/movie", 120000);
  const out: NewFinding[] = [];
  for (const m of movies) {
    if (!m.monitored || m.hasFile || !m.isAvailable || inQueue.has(m.id)) continue;
    const why = releasedReason(m, nowMs);
    if (!why) continue;
    out.push({ subject: m.id, mediaExtId: m.id, location: m.year ? `${m.title} (${m.year})` : m.title, reason: `${why}, but it has no file.${searched(m.lastSearchTime)}` });
  }
  return out;
}

/**
 * Missing-media for one series or movie only, read straight from the arr. Same rules as the full check
 * (monitored, no file, released, not queued), so a title never flips between the two.
 */
export async function missingForTitle(id: string, t: Target, now: string, mediaId: number): Promise<string> {
  const nowMs = Date.parse(now);
  const queue = await fetchQueue(t);
  const inQueue = new Set(queue.flatMap((q) => [q.episodeId, q.movieId]).filter((x): x is number => typeof x === "number"));
  const out: NewFinding[] = [];
  if (t.kind === "radarr") {
    const m = await get<Movie>(t, `/api/v3/movie/${mediaId}`, 30000);
    const why = m.monitored && !m.hasFile && m.isAvailable && !inQueue.has(m.id) ? releasedReason(m, nowMs) : null;
    if (why) out.push({ subject: m.id, mediaExtId: m.id, location: m.year ? `${m.title} (${m.year})` : m.title, reason: `${why}, but it has no file.${searched(m.lastSearchTime)}` });
  } else {
    const eps = await get<(Episode & { monitored?: boolean; hasFile?: boolean; series?: { title?: string; monitored?: boolean } })[]>(
      t, `/api/v3/episode?seriesId=${mediaId}&includeSeries=true`, 30000);
    for (const e of eps) {
      const aired = e.airDateUtc ? Date.parse(e.airDateUtc) : NaN;
      if (!e.monitored || e.series?.monitored === false || e.hasFile || e.seasonNumber === 0 || inQueue.has(e.id) || !Number.isFinite(aired) || nowMs - aired < GRACE_DAYS * DAY) continue;
      const code = `S${String(e.seasonNumber).padStart(2, "0")}E${String(e.episodeNumber).padStart(2, "0")}`;
      out.push({
        subject: e.id, mediaExtId: mediaId, location: e.series?.title ?? "Unknown series",
        reason: `${code}${e.title ? ` "${e.title}"` : ""} aired ${day(e.airDateUtc)} and has no file.${searched(e.lastSearchTime)}`,
      });
    }
  }
  recordFindings(id, "missing-media", ruleSeverity("missing-media"), "Monitored but no file", now, out, mediaId);
  return `${out.length} monitored with no file`;
}
