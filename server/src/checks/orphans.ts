import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { hashId, recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";
import { exists } from "./disk.ts";

const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts)$/i;
// Folders and name suffixes the arrs and Plex treat as extras, not library content.
const EXTRAS_DIR = /^(extras?|featurettes?|trailers?|samples?|behind the scenes|deleted scenes|interviews?|scenes|shorts|other|specials?)$/i;
const EXTRAS_FILE = /(-trailer|-sample|-featurette|-behindthescenes|-deleted|-interview|-scene|-short|-other)\.[^.]+$|^sample\b/i;
const RECENT_MS = 60 * 60 * 1000;

/**
 * Video files inside this instance's library root folders that no arr lists.
 * "Known" means any file any instance has synced, so a movie is not an orphan just because Sonarr cannot see it.
 */
export async function orphanFiles(id: string, kindLabel: string, now: string, only: string | null = null): Promise<string> {
  const maps = listMaps();
  if (maps.length === 0) throw new Error("No path mappings configured");
  const roots = db.prepare("SELECT path FROM root_folders WHERE instance_id = ?").all(id).map((r) => String(r.path));
  if (roots.length === 0) throw new Error("No root folders known. Sync the library first.");

  const known = new Set<string>();
  for (const r of db.prepare("SELECT path FROM files").all()) {
    const local = mapPath(String(r.path), maps);
    if (local) known.add(local);
  }

  const found: NewFinding[] = [];
  let scanned = 0, unreadableDirs = 0, unmappedRoots = 0;
  const cutoff = Date.now() - RECENT_MS;

  for (const root of roots) {
    const local = mapPath(root, maps);
    if (!local) { unmappedRoots++; continue; }
    if (!(await exists(local))) throw new Error(`${local} is not readable here. Is it mounted?`);

    // One folder only: skip roots that do not have it.
    const start = only === null ? local : `${local}/${only}`;
    if (only !== null && !(await exists(start))) continue;
    const queue = [start];
    while (queue.length) {
      const batch = queue.splice(0, queue.length);
      await pool(batch, 8, async (dir) => {
        let entries: Dirent[];
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          unreadableDirs++; // e.g. a name SMB cannot resolve. Not evidence of anything.
          return;
        }
        for (const e of entries) {
          const p = `${dir}/${e.name}`;
          if (e.isDirectory()) {
            if (!e.name.startsWith(".") && e.name !== "@eaDir" && !EXTRAS_DIR.test(e.name)) queue.push(p);
          } else if (e.isFile() && VIDEO.test(e.name) && !EXTRAS_FILE.test(e.name)) {
            scanned++;
            if (known.has(p)) continue;
            const st = await stat(p).catch(() => null);
            if (!st || st.mtimeMs > cutoff) continue;
            const folder = dir.slice(local.length).replace(/^\//, "").split("/")[0] || local.split("/").pop() || "";
            found.push({ subject: hashId(p), location: folder, path: p, reason: `${e.name} is in your library folder but ${kindLabel} does not list it.` });
          }
        }
      });
    }
  }

  // A mapping problem would make everything look orphaned. Refuse to report rather than flood.
  // (Not for a single folder: a show whose files are all unknown is a real finding, not a mapping fault.)
  if (only === null && scanned >= 20 && found.length / scanned > 0.5) {
    throw new Error(`${found.length} of ${scanned} videos look unknown to ${kindLabel}. That looks like a mapping or sync problem, so nothing was recorded.`);
  }
  recordFindings(id, "orphan-file", ruleSeverity("orphan-file"), "Video no arr knows about", now, found, null, only);
  return `${scanned.toLocaleString()} videos scanned, ${found.length} unknown to ${kindLabel}` +
    (unreadableDirs ? ` (${unreadableDirs} folders unreadable, skipped)` : "") + (unmappedRoots ? ` (${unmappedRoots} root folders have no path mapping)` : "");
}
