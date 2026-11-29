import { mkdir, rename, stat } from "node:fs/promises";
import { db } from "./db.ts";
import { live } from "./live.ts";
import { get, send, type Target } from "./arr.ts";
import { listMaps, mapPath, type PathMap } from "./paths.ts";

/** One run moves or imports at most this many files. */
export const MAX_ORPHAN = 50;

const SETTING = "features.trash";
export const trashEnabled = (): boolean => db.prepare("SELECT value FROM settings WHERE key = ?").get(SETTING)?.value === "1";
export const setTrashEnabled = (on: boolean): void => {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(SETTING, on ? "1" : "0");
};
export const trashUnavailable = (): string | null => (trashEnabled() ? null : "This feature is disabled, enable it in settings");

export interface OrphanRow { id: number; path: string | null; reason: string }
export interface OrphanLine { status: "ok" | "failed" | "skipped"; text: string }

const base = (p: string) => p.split("/").pop() ?? p;
const TRASH_DIR = ".librarrian-trash";

// Path ends with "/<folder>": compared by length so a % or _ in a name is not a wildcard.
const OWNER = db.prepare("SELECT ext_id AS id, path FROM media WHERE instance_id = ? AND path IS NOT NULL AND substr(path, -length(?) - 1) = '/' || ? LIMIT 2");

/** The series or movie whose folder this is, as the arr knows it. Null if none or ambiguous. */
export function ownerOf(instanceId: string, folder: string): { id: number; path: string } | null {
  const rows = OWNER.all(instanceId, folder, folder);
  return rows.length === 1 ? { id: Number(rows[0].id), path: String(rows[0].path) } : null;
}

/** The reverse of mapPath: a path on this server, as the arr calls it. */
export function unmapPath(local: string, maps: PathMap[] = listMaps()): string | null {
  let best: PathMap | null = null;
  for (const m of maps) if ((local === m.local || local.startsWith(m.local + "/")) && (!best || m.local.length > best.local.length)) best = m;
  return best ? best.remote + local.slice(best.local.length) : null;
}

// ---- Rescan ----------------------------------------------------------------------------------------------------

export async function rescan(t: Target, instanceId: string, folder: string): Promise<OrphanLine[]> {
  const o = ownerOf(instanceId, folder);
  if (!o) return [{ status: "failed", text: `No single ${t.kind === "sonarr" ? "series" : "movie"} in the arr has the folder "${folder}".` }];
  await send(t, "POST", "/api/v3/command", t.kind === "sonarr" ? { name: "RescanSeries", seriesId: o.id } : { name: "RescanMovie", movieId: o.id });
  return [{ status: "ok", text: `Asked the arr to rescan "${folder}". Use Recheck in a minute to see whether anything changed.` }];
}

// ---- Import ----------------------------------------------------------------------------------------------------

interface Candidate {
  path: string; quality?: unknown; languages?: unknown; releaseGroup?: string; indexerFlags?: number; releaseType?: string;
  rejections?: { reason: string }[];
  episodes?: { id: number; seasonNumber: number; episodeNumber: number; hasFile?: boolean; episodeFileId?: number }[];
  series?: { id: number }; movie?: { id: number; hasFile?: boolean }; seriesId?: number; movieId?: number;
}
export interface ImportMatch { row: OrphanRow; candidate: Candidate; label: string }

/** Ask the arr what it would import from the folder, and keep only files we flagged that it can place without ambiguity. */
export async function importProposals(t: Target, instanceId: string, folder: string, rows: OrphanRow[]): Promise<{ matches: ImportMatch[]; skipped: OrphanLine[] }> {
  const o = ownerOf(instanceId, folder);
  if (!o) throw new Error(`No single ${t.kind === "sonarr" ? "series" : "movie"} in the arr has the folder "${folder}".`);
  const maps = listMaps();
  const idParam = t.kind === "sonarr" ? `seriesId=${o.id}` : `movieId=${o.id}`;
  const list = await get<Candidate[]>(t, `/api/v3/manualimport?folder=${encodeURIComponent(o.path)}&filterExistingFiles=true&${idParam}`, 120000);
  const byPath = new Map(list.map((c) => [c.path, c]));
  const matches: ImportMatch[] = [], skipped: OrphanLine[] = [];
  for (const r of rows) {
    const name = base(r.path ?? r.reason);
    const remote = r.path ? unmapPath(r.path, maps) : null;
    const c = remote ? byPath.get(remote) : undefined;
    const skip = (why: string) => skipped.push({ status: "skipped", text: `${name}: ${why}` });
    if (!c) { skip("the arr did not offer it for import."); continue; }
    if (c.rejections?.length) { skip(`the arr rejects it: ${c.rejections.map((x) => x.reason).join("; ")}.`); continue; }
    if (t.kind === "sonarr") {
      const eps = c.episodes ?? [];
      if (eps.length === 0) { skip("the arr could not match it to an episode."); continue; }
      if (eps.some((e) => e.hasFile || (e.episodeFileId ?? 0) > 0)) { skip("its episode already has a file, so importing would replace that file."); continue; }
      matches.push({ row: r, candidate: c, label: eps.map((e) => `S${String(e.seasonNumber).padStart(2, "0")}E${String(e.episodeNumber).padStart(2, "0")}`).join(", ") });
    } else {
      if (!c.movie) { skip("the arr could not match it to the movie."); continue; }
      if (c.movie.hasFile) { skip("the movie already has a file, so importing would replace that file."); continue; }
      matches.push({ row: r, candidate: c, label: "the movie" });
    }
  }
  return { matches, skipped };
}

/** Import the files the arr placed, moving them where it keeps that title's files. Waits briefly for the arr's answer. */
export async function importFiles(t: Target, instanceId: string, folder: string, rows: OrphanRow[]): Promise<{ lines: OrphanLine[]; done: OrphanRow[] }> {
  const { matches, skipped } = await importProposals(t, instanceId, folder, rows);
  const lines = live<OrphanLine>();
  lines.push(...skipped);
  if (matches.length === 0) return { lines, done: [] };
  const o = ownerOf(instanceId, folder);
  if (!o) throw new Error("The folder no longer matches a single title.");
  const files = matches.map((m) => t.kind === "sonarr"
    ? { path: m.candidate.path, seriesId: o.id, episodeIds: (m.candidate.episodes ?? []).map((e) => e.id), quality: m.candidate.quality, languages: m.candidate.languages, releaseGroup: m.candidate.releaseGroup, indexerFlags: m.candidate.indexerFlags ?? 0, releaseType: m.candidate.releaseType ?? "unknown" }
    : { path: m.candidate.path, movieId: o.id, quality: m.candidate.quality, languages: m.candidate.languages, releaseGroup: m.candidate.releaseGroup, indexerFlags: m.candidate.indexerFlags ?? 0 });
  const cmd = await send<{ id: number }>(t, "POST", "/api/v3/command", { name: "ManualImport", files, importMode: "move" });
  const id = cmd?.id;
  let status = "queued";
  for (let i = 0; id && i < 30 && status !== "completed" && status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    status = (await get<{ status: string }>(t, `/api/v3/command/${id}`)).status;
  }
  if (status === "failed") { lines.push({ status: "failed", text: "The arr reported the import as failed. Check its Activity and logs." }); return { lines, done: [] }; }
  const finished = status === "completed";
  for (const m of matches) lines.push({ status: "ok", text: `${base(m.row.path ?? m.row.reason)}: ${finished ? "imported as" : "sent to the arr to import as"} ${m.label}.` });
  return { lines, done: finished ? matches.map((m) => m.row) : [] };
}

// ---- Trash -----------------------------------------------------------------------------------------------------

const KNOWN = db.prepare("SELECT 1 FROM files WHERE path = ? LIMIT 1");
const ROOTS = db.prepare("SELECT path FROM root_folders WHERE instance_id = ?");
const NOTE = db.prepare("INSERT INTO trash_items (at, instance_id, location, original_path, trash_path, size) VALUES (?,?,?,?,?,?)");

/** The library root (on this server) that holds a file. The trash lives inside it so a move never leaves the filesystem. */
function rootOf(instanceId: string, local: string, maps: PathMap[]): string | null {
  let best: string | null = null;
  for (const r of ROOTS.all(instanceId)) {
    const l = mapPath(String(r.path), maps);
    if (l && local.startsWith(l + "/") && (!best || l.length > best.length)) best = l;
  }
  return best;
}

export function trashPreview(instanceId: string, rows: OrphanRow[]): { items: string[]; eligible: number } {
  const maps = listMaps();
  const items = rows.map((r) => {
    const name = base(r.path ?? r.reason);
    if (!r.path) return `${name}: skipped, no path.`;
    if (!rootOf(instanceId, r.path, maps)) return `${name}: skipped, it is not inside a library root folder.`;
    if (KNOWN.get(r.path) || false) return `${name}: skipped, an arr lists it now.`;
    return `${name}: moves to the trash`;
  });
  return { items, eligible: items.filter((i) => i.endsWith("moves to the trash")).length };
}

/** Move each file into <root>/.librarrian-trash/<date>/<same relative path>. A rename, so nothing is copied or lost, and restorable. */
export async function trashFiles(instanceId: string, location: string, rows: OrphanRow[]): Promise<{ lines: OrphanLine[]; done: OrphanRow[] }> {
  const maps = listMaps();
  const lines = live<OrphanLine>(), done: OrphanRow[] = [];
  const day = new Date().toISOString().slice(0, 10);
  for (const r of rows) {
    const name = base(r.path ?? r.reason);
    try {
      if (!r.path) { lines.push({ status: "skipped", text: `${name}: no path.` }); continue; }
      const root = rootOf(instanceId, r.path, maps);
      if (!root) { lines.push({ status: "skipped", text: `${name}: it is not inside a library root folder.` }); continue; }
      if (KNOWN.get(r.path)) { lines.push({ status: "skipped", text: `${name}: an arr lists it now, so it was left alone.` }); continue; }
      const st = await stat(r.path).catch(() => null);
      if (!st || !st.isFile()) { lines.push({ status: "skipped", text: `${name}: the file is no longer there.` }); continue; }
      const dest = `${root}/${TRASH_DIR}/${day}/${r.path.slice(root.length + 1)}`;
      if (await stat(dest).catch(() => null)) { lines.push({ status: "skipped", text: `${name}: something with that name is already in today's trash.` }); continue; }
      await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
      await rename(r.path, dest);
      NOTE.run(new Date().toISOString(), instanceId, location, r.path, dest, st.size);
      done.push(r);
      lines.push({ status: "ok", text: `${name}: moved to the trash.` });
    } catch (e) {
      lines.push({ status: "failed", text: `${name}: ${(e as Error).message}` });
    }
  }
  return { lines, done };
}

export interface TrashItem { id: number; at: string; instanceName: string; location: string; name: string; originalPath: string; size: number; restoredAt: string | null }
export function listTrash(): TrashItem[] {
  return db.prepare(`SELECT t.id, t.at, i.name AS instanceName, t.location, t.original_path, t.size, t.restored_at FROM trash_items t JOIN instances i ON i.id = t.instance_id
    WHERE t.restored_at IS NULL ORDER BY t.at DESC LIMIT 200`).all().map((r) => ({
    id: Number(r.id), at: String(r.at), instanceName: String(r.instanceName), location: String(r.location), name: base(String(r.original_path)),
    originalPath: String(r.original_path), size: Number(r.size ?? 0), restoredAt: null,
  }));
}

/** Put a trashed file back where it was. Refuses if something is there now. The next audit reports it again if it is still unknown. */
export async function restoreTrash(id: number): Promise<string> {
  const r = db.prepare("SELECT original_path, trash_path, restored_at FROM trash_items WHERE id = ?").get(id);
  if (!r || r.restored_at) throw new Error("That item is not in the trash.");
  const from = String(r.trash_path), to = String(r.original_path);
  if (!(await stat(from).catch(() => null))) throw new Error("The trashed file is no longer there.");
  if (await stat(to).catch(() => null)) throw new Error("Something is at the original path now, so it was not overwritten.");
  await mkdir(to.slice(0, to.lastIndexOf("/")), { recursive: true });
  await rename(from, to);
  db.prepare("UPDATE trash_items SET restored_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  return base(to);
}
