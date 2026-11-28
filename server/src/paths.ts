import { stat } from "node:fs/promises";
import { db } from "./db.ts";
import { pool } from "./arr.ts";

export interface PathMap { remote: string; local: string }

const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

export const listMaps = (): PathMap[] =>
  db
    .prepare("SELECT remote, local FROM path_maps ORDER BY remote")
    .all()
    .map((r) => ({ remote: String(r.remote), local: String(r.local) }));

export function saveMaps(maps: PathMap[]) {
  const clean = maps
    .map((m) => ({ remote: trim(m.remote.trim()), local: trim(m.local.trim()) }))
    .filter((m) => m.remote && m.local);
  for (const m of clean) {
    if (!m.remote.startsWith("/") || !m.local.startsWith("/")) throw new Error(`Paths must be absolute: ${m.remote} → ${m.local}`);
  }
  if (new Set(clean.map((m) => m.remote)).size !== clean.length) throw new Error("Duplicate remote path");
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM path_maps");
    const ins = db.prepare("INSERT INTO path_maps (remote, local) VALUES (?, ?)");
    for (const m of clean) ins.run(m.remote, m.local);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Longest matching remote prefix wins; matches only on a path-segment boundary. */
export function mapPath(p: string, maps: PathMap[] = listMaps()): string | null {
  let best: PathMap | null = null;
  for (const m of maps) {
    if ((p === m.remote || p.startsWith(m.remote + "/")) && (!best || m.remote.length > best.remote.length)) best = m;
  }
  return best ? best.local + p.slice(best.remote.length) : null;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

export interface Verify {
  remote: string; local: string; localDirExists: boolean;
  totalFiles: number; sampled: number; found: number; missingExamples: string[];
}

/** Spot-check each mapping: sample files the arrs report and see whether they exist locally. */
export async function verifyMaps(sample = 150): Promise<{ maps: Verify[]; unmapped: number; totalFiles: number }> {
  const maps = listMaps();
  const out: Verify[] = [];
  for (const m of maps) {
    const like = m.remote.replace(/[\\%_]/g, "\\$&") + "/%";
    const total = (db.prepare("SELECT COUNT(*) AS n FROM files WHERE path LIKE ? ESCAPE '\\'").get(like) as { n: number }).n;
    const rows = db.prepare("SELECT path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY RANDOM() LIMIT ?").all(like, sample) as { path: string }[];
    const localDirExists = await exists(m.local);
    const missing: string[] = [];
    let found = 0;
    await pool(rows, 16, async (r) => {
      const lp = mapPath(r.path, maps);
      if (lp && (await exists(lp))) found++;
      else if (missing.length < 5) missing.push(lp ?? r.path);
    });
    out.push({ ...m, localDirExists, totalFiles: total, sampled: rows.length, found, missingExamples: missing });
  }
  const totalFiles = (db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
  const paths = db.prepare("SELECT path FROM files").all() as { path: string }[];
  const unmapped = paths.filter((r) => mapPath(r.path, maps) === null).length;
  return { maps: out, unmapped, totalFiles };
}
