import { readFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";

// Characters SMB cannot represent. Over a network mount a file whose path has one may exist on the
// server yet be invisible here. On a local or direct-disk filesystem the same absence is real.
const SMB_UNSAFE = /[:"<>|?*]/;
const NETWORK_FS = new Set(["cifs", "smb3", "smbfs"]);

export type Mount = { point: string; fstype: string; opts: string };

/** Mount point → filesystem type from this process's own mount table. Empty if unreadable (then nothing is excused). */
export function mountTable(): Mount[] {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(Boolean).map((line) => {
      const [left, right = ""] = line.split(" - ");
      const f = right.split(" ");
      return { point: (left.split(" ")[4] ?? "").replace(/\\040/g, " "), fstype: f[0] ?? "", opts: f[2] ?? "" };
    });
  } catch {
    return [];
  }
}

/** The mount a path lives on: the longest mount point that contains it. */
export function mountOf(p: string, table: Mount[]): Mount | null {
  let best: Mount | null = null;
  for (const m of table) {
    if ((p === m.point || p.startsWith(m.point === "/" ? "/" : m.point + "/")) && (!best || m.point.length > best.point.length)) best = m;
  }
  return best;
}

export function onNetworkMount(p: string, table: Mount[]): boolean {
  const m = mountOf(p, table);
  return m !== null && NETWORK_FS.has(m.fstype);
}

/** Resolves to the size, or null when the path does not exist. Any other error propagates. */
export const sizeOf = (p: string) =>
  stat(p).then((s) => s.size, (e: NodeJS.ErrnoException) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e)));

export const exists = async (p: string) => (await sizeOf(p)) !== null;

/** True when the first bytes are an ISO base media header (MP4/MOV): "ftyp" at offset 4. */
async function looksLikeMp4(p: string): Promise<boolean | "unknown"> {
  const fh = await open(p, "r");
  try {
    const buf = Buffer.alloc(12);
    const { bytesRead } = await fh.read(buf, 0, 12, 0);
    if (bytesRead < 12) return "unknown";
    if (buf.subarray(4, 8).toString("latin1") === "ftyp") return true;
    return buf.readUInt32BE(0) === 0x1a45dfa3 ? false : "unknown"; // EBML = a real Matroska file
  } finally {
    await fh.close();
  }
}

interface FileRow { ext_id: number; media_ext_id: number; path: string; title: string | null }

export interface DiskRules { missing: boolean; empty: boolean; container: boolean }

/**
 * One pass over every file the arr lists: missing, empty, MP4-in-.mkv.
 * Accuracy first: a missing mount must never look like a missing library, so nothing is reported unless every
 * mapping root is readable and the miss rate is plausible.
 */
export async function diskChecks(
  id: string, now: string, rules: DiskRules, progress: (done: number, total: number, skipped: number) => void, only: number | null = null,
): Promise<string[]> {
  const maps = listMaps();
  if (maps.length === 0) throw new Error("No path mappings configured (Settings → Library paths)");
  for (const m of maps) {
    if (!(await exists(m.local))) throw new Error(`${m.local} is not readable here. Is it mounted?`);
  }

  const files: FileRow[] = db
    .prepare(`SELECT f.ext_id, f.media_ext_id, f.path, m.title FROM files f
              LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
              WHERE f.instance_id = ? AND (? IS NULL OR f.media_ext_id = ?)`)
    .all(id, only, only)
    .map((r) => ({ ext_id: Number(r.ext_id), media_ext_id: Number(r.media_ext_id), path: String(r.path), title: r.title === null ? null : String(r.title) }));
  // A single title with no files is normal (its file was deleted). A whole library with none means it was never synced.
  if (files.length === 0 && only === null) throw new Error("No synced files. Sync the library first.");

  const mounts = mountTable();
  const missing: NewFinding[] = [], empty: NewFinding[] = [], mp4: NewFinding[] = [];
  let skipped = 0, unverifiable = 0, odd = 0, done = 0;
  progress(0, files.length, 0);

  await pool(files, 24, async (f) => {
    const local = mapPath(f.path, maps);
    const name = f.path.split("/").pop() ?? f.path;
    const base = { subject: f.ext_id, mediaExtId: f.media_ext_id, location: f.title ?? "Unknown title", path: f.path };
    if (!local) {
      skipped++;
    } else {
      const size = await sizeOf(local);
      if (size === null) {
        if (SMB_UNSAFE.test(f.path) && onNetworkMount(local, mounts)) unverifiable++;
        else missing.push({ ...base, reason: `The arr lists ${name}, but nothing exists at ${local}.` });
      } else if (size === 0) {
        empty.push({ ...base, reason: `${name} is 0 bytes.` });
      } else if (rules.container && /\.mkv$/i.test(local)) {
        const kind = await looksLikeMp4(local);
        if (kind === true) mp4.push({ ...base, reason: `${name} is named .mkv but its contents are MP4.` });
        else if (kind === "unknown") odd++;
      }
    }
    if (++done % 100 === 0 || done === files.length) progress(done, files.length, skipped + unverifiable);
  });
  progress(done, files.length, skipped + unverifiable);

  const checked = files.length - skipped;
  if (checked === 0 && files.length > 0) throw new Error("No files matched a path mapping");
  if (checked >= 20 && missing.length / checked > 0.5) {
    throw new Error(`${missing.length} of ${checked} files missing. That looks like a mount or mapping problem, so nothing was recorded.`);
  }

  const out: string[] = [];
  if (rules.missing) {
    recordFindings(id, "missing-file", ruleSeverity("missing-file"), "File missing on disk", now, missing, only);
    out.push(`${checked.toLocaleString()} files on disk checked, ${missing.length} missing` +
      (unverifiable ? ` (${unverifiable} unverifiable: network mount cannot show : in names)` : ""));
  }
  if (rules.empty) {
    recordFindings(id, "empty-file", ruleSeverity("empty-file"), "Empty file", now, empty, only);
    out.push(`${empty.length} empty`);
  }
  if (rules.container) {
    recordFindings(id, "wrong-container", ruleSeverity("wrong-container"), "MP4 hiding in a .mkv", now, mp4, only);
    out.push(`${mp4.length} MP4 in .mkv` + (odd ? ` (${odd} .mkv with an unrecognised header, not flagged)` : ""));
  }
  return out;
}
