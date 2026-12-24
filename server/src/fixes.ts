import { db } from "./db.ts";
import { get, pool, send, type Kind, type Target } from "./arr.ts";
import { logEvent } from "./events.ts";
import { live, withLive, type LiveLine } from "./live.ts";
import { VISIBLE } from "./findings.ts";
import { forgetReplacementCache, trackReplacements } from "./replacements.ts";
import { audioFlagUnavailable, MAX_AUDIO_FLAG, previewAudioFix, seedVerdict, setDefaultAudio } from "./audioflag.ts";
import { importFiles, importProposals, MAX_ORPHAN, rescan, trashFiles, trashPreview, trashUnavailable } from "./orphanfix.ts";
import { recheckFolder } from "./recheck.ts";
import { hardlinkFiles, hardlinkUnavailable, MAX_HARDLINK } from "./hardlink.ts";
import { forgetSubtitleCache, startSubtitleSearch } from "./subtitles.ts";
import { pickBatch, type Batch } from "./searches.ts";
import { addMetric } from "./metrics.ts";
import { MAX_TORRENT_REMOVE, removeTorrents, torrentRemoveUnavailable } from "./torrentclean.ts";
import { seedState } from "./checks/defaultaudio.ts";

/** What a fix is allowed to touch. Anything not listed here cannot be started from the UI. */
interface FixDef {
  id: string;
  /** The rules whose findings this can fix. A rule can offer several fixes. */
  checks: string[];
  button: string;
  destructive: boolean;
  /** Which kind of instance owns the findings. */
  kinds: Kind[];
  /** A reason this fix cannot be used right now, or null. The button is shown greyed out with this as its explanation. */
  unavailable?: () => string | null;
}

export const FIXES: FixDef[] = [
  { id: "search-missing", checks: ["missing-media"], button: "Search", destructive: false, kinds: ["sonarr", "radarr"] },
  { id: "bazarr-search", checks: ["no-subtitles"], button: "Find subtitles", destructive: false, kinds: ["sonarr", "radarr"] },
  { id: "hardlink", checks: ["not-hardlinked"], button: "Hardlink", destructive: false, kinds: ["sonarr", "radarr"], unavailable: hardlinkUnavailable },
  { id: "default-audio", checks: ["default-audio"], button: "Fix default audio", destructive: false, kinds: ["sonarr", "radarr"], unavailable: audioFlagUnavailable },
  { id: "orphan-import", checks: ["orphan-file"], button: "Import", destructive: false, kinds: ["sonarr", "radarr"] },
  { id: "orphan-rescan", checks: ["orphan-file"], button: "Rescan", destructive: false, kinds: ["sonarr", "radarr"] },
  { id: "orphan-trash", checks: ["orphan-file"], button: "Move to trash", destructive: false, kinds: ["sonarr", "radarr"], unavailable: trashUnavailable },
  { id: "torrent-remove", checks: ["torrent-cleanup"], button: "Remove torrent", destructive: true, kinds: ["rtorrent"], unavailable: torrentRemoveUnavailable },
  { id: "replace-file", checks: ["original-audio", "default-audio", "no-subtitles", "profile-subtitles"], button: "Replace", destructive: true, kinds: ["sonarr", "radarr"] },
];

/** Every fix offered for a rule, in the order the buttons appear. */
export const fixesFor = (check: string) => FIXES.filter((f) => f.checks.includes(check));

// Hard limit on one destructive run. A bug or a bad rule must not be able to empty a library in one click.
const MAX_DESTRUCTIVE = 100;
const CAPS: Record<string, number> = { hardlink: MAX_HARDLINK, "default-audio": MAX_AUDIO_FLAG, "orphan-import": MAX_ORPHAN, "orphan-trash": MAX_ORPHAN, "replace-file": MAX_DESTRUCTIVE, "torrent-remove": MAX_TORRENT_REMOVE };
const canChange = (instanceId: string, subject: number) => { const s = seedState(instanceId, subject); return seedVerdict(s.state, s.torrent) === null; };

interface Inst { id: string; kind: Kind; name: string; url: string; apiKey: string; enabled: boolean }
interface Row { id: number; subject: number; mediaId: number; location: string; path: string | null; reason: string }

const loadInstance = (id: string): Inst | null => {
  const r = db.prepare("SELECT id, kind, name, url, api_key, enabled FROM instances WHERE id = ?").get(id);
  return r ? { id: String(r.id), kind: r.kind as Kind, name: String(r.name), url: String(r.url ?? ""), apiKey: String(r.api_key ?? ""), enabled: !!r.enabled } : null;
};
const target = (i: Inst): Target => ({ kind: i.kind, url: i.url, apiKey: i.apiKey });
const rtorrentTarget = (i: Inst): Target => ({ ...target(i), username: String(db.prepare("SELECT username FROM instances WHERE id = ?").get(i.id)?.username ?? "") });
const bazarrInstance = (): Inst | null => {
  const r = db.prepare("SELECT id FROM instances WHERE kind = 'bazarr' AND enabled = 1 ORDER BY created_at LIMIT 1").get();
  return r ? loadInstance(String(r.id)) : null;
};
const base = (p: string | null) => (p ?? "").split("/").pop() ?? "";

/** The open findings of one group, read fresh from the database. The client never supplies ids. */
// Fixed text built once from constants (VISIBLE is a fixed fragment); every value is bound.
const GROUP_ROWS_SQL = "SELECT f.id, f.file_ext_id, f.media_ext_id, f.location, f.path, f.reason FROM findings f " +
  "WHERE f.resolved_at IS NULL AND f.check_id = ? AND f.instance_id = ? AND f.location = ? AND " + VISIBLE("f") + " ORDER BY f.path, f.id";
const SWEEP_ROWS_SQL = "SELECT f.id, f.file_ext_id, f.media_ext_id, f.location, f.path, f.reason FROM findings f " +
  "WHERE f.resolved_at IS NULL AND f.check_id = 'missing-media' AND f.instance_id = ? AND " + VISIBLE("f") + " ORDER BY f.id";

/** The open findings of one group, read fresh from the database. The client never supplies ids. */
function groupRows(check: string, instanceId: string, location: string): Row[] {
  return db.prepare(GROUP_ROWS_SQL).all(check, instanceId, location)
    .map((r) => ({ id: Number(r.id), subject: Number(r.file_ext_id), mediaId: Number(r.media_ext_id), location: String(r.location), path: r.path === null ? null : String(r.path), reason: String(r.reason) }));
}

export interface Plan {
  fixId: string; check: string; instanceId: string; location: string;
  name: string; destructive: boolean; instanceName: string; count: number;
  steps: string[]; warnings: string[]; items: string[]; moreItems: number; confirmLabel: string;
}

function batchNotes(p: Batch<Row> | null, media: string): string[] {
  if (!p) return [];
  const out = [`Searches are limited to ${p.limits.batch} at a time so indexers and trackers are not flooded (change this in Settings).`];
  if (p.waiting > 0) out.push(`${plural(p.waiting, media)} more in this group ${p.waiting === 1 ? "is" : "are"} left for later searches.`);
  if (p.excluded > 0) out.push(`${plural(p.excluded, media)} ${p.excluded === 1 ? "is" : "are"} excluded from searching (tried ${p.limits.maxAttempts} times, or excluded by you). See Backfill.`);
  if (p.cooling > 0) out.push(`${plural(p.cooling, media)} searched in the last ${p.limits.cooldownDays} days ${p.cooling === 1 ? "is" : "are"} skipped.`);
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function resolve(check: string, instanceId: string, location: string, fixId?: string) {
  const fix = fixesFor(check).find((f) => f.id === (fixId ?? fixesFor(check)[0]?.id));
  if (!fix) throw new Error("There is no such fix for this kind of issue.");
  const off = fix.unavailable?.();
  if (off) throw new Error(off);
  const inst = loadInstance(instanceId);
  if (!inst) throw new Error("That instance no longer exists.");
  if (!fix.kinds.includes(inst.kind)) throw new Error("This fix does not apply to that instance.");
  if (!inst.enabled) throw new Error(`${inst.name} is disabled.`);
  const rows = groupRows(check, instanceId, location);
  if (rows.length === 0) throw new Error("There are no open issues in this group any more.");
  if (fix.id !== "search-missing") {
    // A run covers at most CAPS[fix] files. A bigger group is done in batches: press the button again for the next one.
    // Files the fix can actually change come first, so seeded or unclear ones never use up the batch.
    const cap = CAPS[fix.id] ?? Infinity;
    const ordered = fix.id === "default-audio" ? [...rows].sort((a, b) => Number(canChange(inst.id, b.subject)) - Number(canChange(inst.id, a.subject))) : rows;
    return { fix, inst, rows: ordered.slice(0, cap), total: rows.length, picked: null };
  }
  // A search only ever covers a small batch, and skips anything searched recently. See searches.ts.
  const picked = pickBatch(inst.id, rows);
  if (picked.batch.length === 0) {
    throw new Error(`Nothing here can be searched right now: ${picked.cooling} searched in the last ${picked.limits.cooldownDays} days, ${picked.excluded} excluded (tried ${picked.limits.maxAttempts} times, or excluded by you). See Backfill.`);
  }
  return { fix, inst, rows: picked.batch, total: picked.batch.length, picked };
}

/** Describe exactly what a fix would do, without doing anything. */
export async function planFix(check: string, instanceId: string, location: string, fixId?: string): Promise<Plan> {
  const { fix, inst, rows, total, picked } = resolve(check, instanceId, location, fixId);
  const arr = inst.name;
  const media = inst.kind === "sonarr" ? "episode" : "movie";
  const labels = (r: Row) => (fix.id === "search-missing" ? r.reason : fix.id === "torrent-remove" ? r.location : base(r.path) || r.reason);
  let steps: string[] = [], warnings: string[] = [], confirmLabel = fix.button, items = rows.map(labels);

  if (fix.id === "search-missing") {
    steps = [`Ask ${arr} to search for ${plural(rows.length, media)}.`];
    warnings = [`${arr} downloads whatever it finds that fits your quality profile.`, ...batchNotes(picked, media)];
    confirmLabel = `Search for ${plural(rows.length, media)}`;
  } else if (fix.id === "replace-file") {
    steps = [
      `Blocklist the release each file came from in ${arr}, so it is not grabbed again.`,
      `Delete ${plural(rows.length, "file")} through ${arr}.`,
      `Ask ${arr} to search for ${plural(rows.length, media)}.`,
    ];
    warnings = [
      `Deleted through ${arr}: the files go to its recycle bin if you have one set, otherwise they are gone.`,
      `If ${arr} finds nothing, those ${media}s stay missing until something turns up.`,
      (check === "no-subtitles" || check === "profile-subtitles")
        ? "The replacement is chosen by your quality profile and may also come without subtitles, in which case it is flagged again. Prefer a release with subtitles by blocklisting or adjusting profiles in the arr if needed."
        : check === "default-audio"
          ? "The replacement is chosen by your quality profile. If that release also starts in the wrong language it is flagged again; \"Fix default audio\" changes the flag in a file you keep instead."
          : "If the title's original language is wrong in the arr, fix that first, or the replacement may be flagged too.",
    ];
    const seeded = rows.filter((r) => seedState(inst.id, r.subject).state === "linked").length;
    if (seeded > 0) {
      warnings.push(`${plural(seeded, "file")} ${seeded === 1 ? "is" : "are"} hardlinked to a seeding torrent. Deleting the library file leaves the torrent's own copy seeding, but a tool that removes torrents with no library link (such as qbit_manage) may remove it.`);
    }
    confirmLabel = `Delete ${plural(rows.length, "file")} and search`;
  } else if (fix.id === "torrent-remove") {
    steps = [
      `Read ${arr} again and check that each torrent is still complete and still matches one of your cleanup rules.`,
      `Remove each torrent from ${arr} that passes. Its downloaded files stay on disk.`,
    ];
    warnings = [
      "The torrent stops seeding and is gone from rTorrent. It cannot be undone from here; adding it back means re-adding the .torrent file.",
      "Files are not deleted. If a library file is hardlinked to the download, nothing changes for it.",
      "A torrent is skipped, not removed, if it no longer matches or its data cannot be read.",
    ];
    confirmLabel = `Remove ${plural(rows.length, "torrent")}`;
  } else if (fix.id === "hardlink") {
    steps = [
      "Check each library file against the torrent's file: same size, same filesystem, and identical contents byte for byte.",
      "Make a hardlink to the torrent's file next to it, then rename it over the library copy in one atomic step.",
      `Nothing changes for ${arr}: the library path, name and size stay the same, and the torrent keeps seeding.`,
    ];
    warnings = [
      "The library copy's own data is freed once nothing else uses it, so this cannot be undone except by copying the file back.",
      "A file is skipped, not changed, if anything above does not hold.",
    ];
    confirmLabel = `Hardlink ${plural(rows.length, "file")}`;
  } else if (fix.id === "orphan-rescan") {
    steps = [`Ask ${arr} to rescan the folder "${location}".`];
    warnings = [`A rescan only refreshes what ${arr} sees on disk. It does not import files ${arr} does not know about; use Import for that.`];
    confirmLabel = "Rescan folder";
  } else if (fix.id === "orphan-import") {
    const p = await importProposals(target(inst), inst.id, location, rows.map((r) => ({ id: r.id, path: r.path, reason: r.reason })));
    if (p.matches.length === 0) throw new Error(`${arr} cannot place any of these ${plural(rows.length, "file")}. For example: ${p.skipped[0]?.text ?? "none were offered."}`);
    steps = [`Ask ${arr} to import the files it matched below, moving them to where it keeps that ${inst.kind === "sonarr" ? "series" : "movie"}'s files.`, "Wait for the result and check the folder again."];
    warnings = [`${plural(p.matches.length, "file")} of ${rows.length} will be imported. Files ${arr} cannot match, or whose ${media} already has a file, are skipped and stay on the list.`, "The files are moved, not copied, inside the library."];
    items = [...p.matches.map((m) => `${base(m.row.path)} → ${m.label}`), ...p.skipped.map((s) => s.text)];
    confirmLabel = `Import ${plural(p.matches.length, "file")}`;
  } else if (fix.id === "orphan-trash") {
    const t = trashPreview(inst.id, rows.map((r) => ({ id: r.id, path: r.path, reason: r.reason })));
    if (t.eligible === 0) throw new Error("Nothing here can be moved to the trash right now.");
    steps = ["Move each file into a hidden \".librarrian-trash\" folder inside the same library root, keeping its folder structure."];
    warnings = ["Nothing is deleted. Each moved file is listed under Trash on this page, where Restore puts it back.", `${arr}, Plex and Jellyfin ignore hidden folders, but the trash still uses disk space until you empty it by hand.`];
    items = t.items;
    confirmLabel = `Move ${plural(t.eligible, "file")} to the trash`;
  } else if (fix.id === "default-audio") {
    const a = previewAudioFix(inst.id, rows);
    if (a.eligible === 0) throw new Error(`Nothing here can be changed right now: ${a.summary || "every file already starts in the right language"}.`);
    steps = [
      "Read each file again and confirm its default audio track is not the original language.",
      "Change only the track flags inside the MKV: the original-language track becomes the default, the others are cleared. No re-encode, and the picture and sound are untouched.",
      "Read the file back to confirm, and keep the old flags so the change can be put back.",
    ];
    warnings = [
      `${plural(a.eligible, "file")} of ${rows.length} will be changed. Files shared with a torrent, not MKV, or not writable are skipped and stay on the list.`,
      ...(a.summary ? [`Skipped: ${a.summary}.`] : []),
      "The change is made in place, so the file's modified time changes and Plex or Jellyfin may rescan it.",
    ];
    items = a.items;
    confirmLabel = `Set default audio on ${plural(a.eligible, "file")}`;
  } else {
    const bz = bazarrInstance();
    if (!bz) throw new Error("No enabled Bazarr instance to ask.");
    const titles = new Set(rows.map((r) => r.mediaId)).size;
    steps = [`Ask ${bz.name} to search for missing subtitles for ${plural(titles, inst.kind === "sonarr" ? "series" : "movie")}.`];
    warnings = [`${bz.name} searches only what its own settings allow (monitoring, language profile, providers). New subtitles show up after the next sync.`];
    confirmLabel = "Search for subtitles";
    items = [location];
    return { fixId: fix.id, check, instanceId, location, name: "Find subtitles", destructive: false, instanceName: bz.name, count: titles, steps, warnings, items, moreItems: Math.max(0, titles - items.length), confirmLabel };
  }
  if (total > rows.length) warnings.unshift(`This group has ${total.toLocaleString()} files. One run does ${rows.length.toLocaleString()} of them; press the button again for the next batch.`);
  const shown = items.slice(0, 12);
  return {
    fixId: fix.id, check, instanceId, location, name: fix.id === "replace-file" ? "Replace files" : fix.id === "torrent-remove" ? "Remove torrents" : fix.id === "hardlink" ? "Hardlink copies" : fix.id === "default-audio" ? "Set default audio" : fix.id.startsWith("orphan-") ? "Unknown videos" : "Search", destructive: fix.destructive,
    instanceName: arr, count: rows.length, steps, warnings, items: shown, moreItems: rows.length - shown.length, confirmLabel,
  };
}

/** `remaining` is how many open findings the group still has after the run. Set by runFix. */
export interface FixResult { ok: boolean; summary: string; lines: { status: "ok" | "failed" | "skipped"; text: string }[]; remaining?: number }

const running = new Set<string>();

interface Hist { id: number; eventType?: string; downloadId?: string }
interface Ep { id: number; episodeFileId: number }

/** The history entry for the release a file was imported from: match the latest import's download id back to its grab. */
function grabbedFor(history: Hist[]): number | null {
  const sorted = [...history].sort((a, b) => b.id - a.id);
  const imported = sorted.find((h) => h.eventType === "downloadFolderImported" && h.downloadId);
  const grab = sorted.find((h) => h.eventType === "grabbed" && (!imported || h.downloadId === imported.downloadId)) ?? null;
  return grab ? grab.id : null;
}

async function replaceFiles(inst: Inst, rows: Row[], location: string, startedAt: string): Promise<FixResult> {
  const t = target(inst);
  const lines = live<FixResult["lines"][number]>();
  const done: Row[] = [];
  const searchIds: number[] = [];
  const labels = new Map<number, string>();
  let blocklisted = 0, noHistory = 0;

  // Episode ids for Sonarr, looked up once per series and checked against the file ids we flagged.
  const episodeOf = new Map<number, number>();
  if (inst.kind === "sonarr") {
    for (const seriesId of new Set(rows.map((r) => r.mediaId))) {
      for (const e of await get<Ep[]>(t, `/api/v3/episode?seriesId=${seriesId}`, 60000)) episodeOf.set(e.episodeFileId, e.id);
    }
  }

  await pool(rows, 3, async (r) => {
    const name = base(r.path);
    const subject = inst.kind === "sonarr" ? episodeOf.get(r.subject) : r.mediaId;
    if (!subject) { lines.push({ status: "skipped", text: `${name}: ${inst.name} no longer has this file, so nothing was deleted.` }); return; }
    try {
      // 1. Blocklist the release this file came from. Best effort: a missing history entry must not block the fix.
      const hist = inst.kind === "sonarr"
        ? (await get<{ records: Hist[] }>(t, `/api/v3/history?episodeId=${subject}&pageSize=50`, 30000)).records
        : await get<Hist[]>(t, `/api/v3/history/movie?movieId=${subject}`, 30000);
      const grab = grabbedFor(hist);
      if (grab === null) noHistory++;
      else { await send(t, "POST", `/api/v3/history/failed/${grab}`); blocklisted++; }
      // 2. Delete the file through the arr.
      await send(t, "DELETE", inst.kind === "sonarr" ? `/api/v3/episodefile/${r.subject}` : `/api/v3/moviefile/${r.subject}`);
      done.push(r);
      searchIds.push(subject);
      labels.set(subject, name);
      lines.push({ status: "ok", text: `${name}: deleted${grab === null ? " (no grab history to blocklist)" : " and blocklisted"}.` });
    } catch (e) {
      lines.push({ status: "failed", text: `${name}: ${(e as Error).message}` });
    }
  });

  if (searchIds.length > 0) {
    try {
      await send(t, "POST", "/api/v3/command", inst.kind === "sonarr" ? { name: "EpisodeSearch", episodeIds: searchIds } : { name: "MoviesSearch", movieIds: searchIds });
      lines.push({ status: "ok", text: `Asked ${inst.name} to search for ${plural(searchIds.length, inst.kind === "sonarr" ? "episode" : "movie")}.` });
      trackReplacements(inst.id, "replace-file", location, startedAt, searchIds.map((subject) => ({ subject, label: labels.get(subject) ?? "" })));
    } catch (e) {
      lines.push({ status: "failed", text: `Files were deleted but the search request failed: ${(e as Error).message}. Run a search in ${inst.name}.` });
    }
  }
  // The deleted files are gone, so their findings are resolved now rather than at the next audit.
  const stamp = db.prepare("UPDATE findings SET resolved_at = ? WHERE id = ?");
  const at = new Date().toISOString();
  for (const r of done) stamp.run(at, r.id);

  const failed = lines.filter((l) => l.status === "failed").length;
  return {
    ok: failed === 0,
    summary: `Deleted ${plural(done.length, "file")}, blocklisted ${blocklisted}${noHistory ? ` (${noHistory} had no grab history)` : ""}, searching for ${searchIds.length}` + (failed ? `; ${failed} failed` : ""),
    lines,
  };
}

async function searchMissing(inst: Inst, rows: Row[], startedAt: string): Promise<FixResult> {
  const t = target(inst);
  const ids = rows.map((r) => r.subject);
  const lines = live<FixResult["lines"][number]>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      await send(t, "POST", "/api/v3/command", inst.kind === "sonarr" ? { name: "EpisodeSearch", episodeIds: chunk } : { name: "MoviesSearch", movieIds: chunk });
      lines.push({ status: "ok", text: `Asked ${inst.name} to search for ${plural(chunk.length, inst.kind === "sonarr" ? "episode" : "movie")}.` });
      const byLocation = new Map<string, { subject: number; label: string }[]>();
      for (const r of rows) {
        if (!chunk.includes(r.subject)) continue;
        byLocation.set(r.location, [...(byLocation.get(r.location) ?? []), { subject: r.subject, label: r.reason }]);
      }
      for (const [loc, items] of byLocation) trackReplacements(inst.id, "search-missing", loc, startedAt, items);
    } catch (e) {
      lines.push({ status: "failed", text: (e as Error).message });
    }
  }
  const failed = lines.some((l) => l.status === "failed");
  return { ok: !failed, summary: `Searching for ${plural(ids.length, inst.kind === "sonarr" ? "episode" : "movie")}${failed ? " (some requests failed)" : ""}`, lines };
}

async function bazarrSearch(inst: Inst, rows: Row[], location: string, startedAt: string): Promise<FixResult> {
  const bz = bazarrInstance();
  if (!bz) throw new Error("No enabled Bazarr instance to ask.");
  const t = target(bz);
  const lines = live<FixResult["lines"][number]>();
  const titles = new Map<number, string>();
  for (const r of rows) titles.set(r.mediaId, location);
  for (const [id, label] of titles) {
    const path = inst.kind === "sonarr" ? `/api/series?seriesid=${id}&action=search-missing` : `/api/movies?radarrid=${id}&action=search-missing`;
    // What Bazarr has now, noted before the search so the result can be compared with it.
    const tracked = inst.kind === "sonarr" || inst.kind === "radarr" ? await startSubtitleSearch(inst.id, inst.kind, id, label, startedAt) : false;
    try {
      await send(t, "PATCH", path);
      lines.push({ status: "ok", text: `${bz.name} is searching for ${label}${tracked ? "" : " (not tracked: Bazarr could not be read first)"}.` });
    } catch (e) {
      lines.push({ status: "failed", text: `${label}: ${(e as Error).message}` });
    }
  }
  const failed = lines.filter((l) => l.status === "failed").length;
  return { ok: failed === 0, summary: `Asked ${bz.name} to search ${plural(titles.size, inst.kind === "sonarr" ? "series" : "movie")}${failed ? `; ${failed} failed` : ""}`, lines };
}

async function audioFlagRun(inst: Inst, rows: Row[]): Promise<FixResult> {
  const { lines, done } = await setDefaultAudio(inst.id, rows.map((r) => ({ id: r.id, subject: r.subject, mediaId: r.mediaId, path: r.path, reason: r.reason })));
  const at = new Date().toISOString();
  const stamp = db.prepare("UPDATE findings SET resolved_at = ? WHERE id = ?");
  for (const r of done) stamp.run(at, r.id);
  const failed = lines.filter((l) => l.status === "failed").length, skipped = lines.filter((l) => l.status === "skipped").length;
  return { ok: failed === 0, summary: `Set the default audio on ${plural(done.length, "file")}` + (skipped ? `; ${skipped} skipped` : "") + (failed ? `; ${failed} failed` : ""), lines };
}

async function orphanRun(inst: Inst, fixId: string, rows: Row[], location: string): Promise<FixResult> {
  const t = target(inst);
  const input = rows.map((r) => ({ id: r.id, path: r.path, reason: r.reason }));
  if (fixId === "orphan-rescan") {
    const lines = await rescan(t, inst.id, location);
    return { ok: lines.every((l) => l.status === "ok"), summary: "Rescan requested", lines };
  }
  const { lines, done } = fixId === "orphan-import" ? await importFiles(t, inst.id, location, input) : await trashFiles(inst.id, location, input);
  const at = new Date().toISOString();
  const stamp = db.prepare("UPDATE findings SET resolved_at = ? WHERE id = ?");
  for (const r of done) stamp.run(at, r.id);
  if (fixId === "orphan-import" && done.length) await recheckFolder(inst.id, t, location).catch(() => undefined);
  const failed = lines.filter((l) => l.status === "failed").length, skipped = lines.filter((l) => l.status === "skipped").length;
  return { ok: failed === 0, summary: `${fixId === "orphan-import" ? "Imported" : "Moved to the trash:"} ${plural(done.length, "file")}` + (skipped ? `; ${skipped} skipped` : "") + (failed ? `; ${failed} failed` : ""), lines };
}

async function torrentRemoveRun(inst: Inst, rows: Row[]): Promise<FixResult> {
  const { lines, done } = await removeTorrents(inst.id, rtorrentTarget(inst), rows.map((r) => ({ id: r.id, path: r.path, location: r.location })));
  const at = new Date().toISOString();
  const stamp = db.prepare("UPDATE findings SET resolved_at = ? WHERE id = ?");
  for (const r of done) stamp.run(at, r.id);
  if (done.length) addMetric("torrents_removed", done.length);
  const failed = lines.filter((l) => l.status === "failed").length, skipped = lines.filter((l) => l.status === "skipped").length;
  return { ok: failed === 0, summary: `Removed ${plural(done.length, "torrent")} from ${inst.name}` + (skipped ? `; ${skipped} skipped` : "") + (failed ? `; ${failed} failed` : ""), lines };
}

async function hardlinkRun(inst: Inst, rows: Row[]): Promise<FixResult> {
  const { lines, done, freed } = await hardlinkFiles(inst.id, rows.map((r) => ({ id: r.id, subject: r.subject, path: r.path, reason: r.reason })));
  const at = new Date().toISOString();
  const stamp = db.prepare("UPDATE findings SET resolved_at = ? WHERE id = ?");
  for (const r of done) stamp.run(at, r.id);
  const failed = lines.filter((l) => l.status === "failed").length, skipped = lines.filter((l) => l.status === "skipped").length;
  return {
    ok: failed === 0,
    summary: `Hardlinked ${plural(done.length, "file")}, ${(freed / 1e9).toFixed(2)} GB freed` + (skipped ? `; ${skipped} skipped` : "") + (failed ? `; ${failed} failed` : ""),
    lines,
  };
}

/**
 * Carry out a fix. The plan is recomputed here from the database, so what runs is what the findings say now.
 * `expect` is the count the person confirmed; if the group has changed since, nothing runs.
 */
export async function runFix(check: string, instanceId: string, location: string, expect: number, fixId?: string, onLine?: (line: LiveLine) => void): Promise<FixResult> {
  const plan = await planFix(check, instanceId, location, fixId);
  if (plan.count !== expect) throw new Error(`This group changed (${plan.count} now, you confirmed ${expect}). Review it again.`);
  const { fix, inst, rows } = resolve(check, instanceId, location, fixId);
  const key = `${check}|${instanceId}|${location}`;
  if (running.has(key)) throw new Error("This fix is already running.");
  running.add(key);
  // Taken before anything is sent, so every history event the fix causes falls after it.
  const startedAt = new Date().toISOString();
  try {
    for (const step of plan.steps) onLine?.({ status: "cmd", text: step });
    const work = () => fix.id === "torrent-remove" ? torrentRemoveRun(inst, rows)
      : fix.id === "hardlink" ? hardlinkRun(inst, rows)
      : fix.id === "default-audio" ? audioFlagRun(inst, rows)
      : fix.id.startsWith("orphan-") ? orphanRun(inst, fix.id, rows, location)
      : fix.id === "replace-file" ? replaceFiles(inst, rows, location, startedAt)
      : fix.id === "search-missing" ? searchMissing(inst, rows, startedAt)
      : bazarrSearch(inst, rows, location, startedAt);
    const result = onLine ? await withLive(onLine, work) : await work();
    result.remaining = groupRows(check, instanceId, location).length;
    logEvent("fix", `${plan.name}: ${location}`, {
      instance: inst.name, status: result.ok ? "ok" : "failed",
      detail: [result.summary, ...result.lines.filter((l) => l.status !== "ok").map((l) => l.text)].join(" | ").slice(0, 1500),
    });
    forgetReplacementCache();
    forgetSubtitleCache();
    return result;
  } catch (e) {
    logEvent("fix", `${plan.name}: ${location}`, { instance: inst.name, status: "failed", detail: (e as Error).message });
    throw e;
  } finally {
    running.delete(key);
  }
}

/**
 * The "Backfill" job: from everything missing on one arr, search a small batch, skipping what was searched recently.
 * Returns a plain summary for the jobs list. Nothing is searched beyond the batch limit.
 */
export async function searchMissingSweep(instanceId: string): Promise<string | null> {
  const inst = loadInstance(instanceId);
  if (!inst || (inst.kind !== "sonarr" && inst.kind !== "radarr")) throw new Error("Not a Sonarr or Radarr instance.");
  const key = `sweep|${instanceId}`;
  if (running.has(key)) return null;
  running.add(key);
  try {
    const rows = db.prepare(SWEEP_ROWS_SQL).all(instanceId)
      .map((r): Row => ({ id: Number(r.id), subject: Number(r.file_ext_id), mediaId: Number(r.media_ext_id), location: String(r.location), path: null, reason: String(r.reason) }));
    const media = inst.kind === "sonarr" ? "episode" : "movie";
    if (rows.length === 0) return `Nothing missing on ${inst.name}`;
    const picked = pickBatch(inst.id, rows);
    if (picked.batch.length === 0) {
      const why = [picked.cooling > 0 && `${picked.cooling.toLocaleString()} searched recently, cooling down`, picked.excluded > 0 && `${picked.excluded.toLocaleString()} excluded`].filter(Boolean);
      return ["Nothing searched", `${plural(rows.length, media)} missing`, ...why].join("; ");
    }
    const startedAt = new Date().toISOString();
    const res = await searchMissing(inst, picked.batch, startedAt);
    const tail = `${picked.waiting > 0 ? `; ${picked.waiting.toLocaleString()} more waiting` : ""}${picked.cooling > 0 ? `; ${picked.cooling.toLocaleString()} cooling down` : ""}${picked.excluded > 0 ? `; ${picked.excluded.toLocaleString()} excluded` : ""}`;
    forgetReplacementCache();
    if (!res.ok) throw new Error(`${res.summary}: ${res.lines.filter((l) => l.status === "failed").map((l) => l.text).join(" | ")}`);
    return `${res.summary}${tail}`;
  } finally {
    running.delete(key);
  }
}
