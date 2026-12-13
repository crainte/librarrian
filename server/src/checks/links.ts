import { open, stat } from "node:fs/promises";
import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { listMaps, mapPath } from "../paths.ts";
import { allTorrents, CLIENT_NAME, torrentFiles, torrentState, type Torrent } from "../torrents.ts";
import type { Kind } from "../arr.ts";
import { ruleSeverity } from "../rules.ts";
import { mountOf, mountTable, onNetworkMount } from "./disk.ts";

/** Smaller files are extras and samples; the size match below is only trustworthy for real episodes and movies. */
const MIN_BYTES = 50_000_000;

/** How much of each end of two files is compared to tell a duplicate from a copy that was edited afterwards. */
const SAMPLE = 1 << 20;

/**
 * Do two files of the same size look like the same bytes? Compares the first and last megabyte. Tools that change a
 * track flag or tag in place (mkvpropedit, mkvmerge) rewrite the start of a Matroska file, so an edited copy differs
 * there while the rest is identical. That file is not a duplicate: linking it to the torrent's file would undo the edit.
 * Not a proof of equality (the hardlink fix still compares every byte before it touches anything), only a cheap filter.
 */
export async function sameEnds(a: string, b: string, size: number): Promise<boolean> {
  // Small enough: compare everything. Otherwise the first and the last SAMPLE bytes.
  const ranges = size <= 2 * SAMPLE ? [{ pos: 0, length: size }] : [{ pos: 0, length: SAMPLE }, { pos: size - SAMPLE, length: SAMPLE }];
  const [fa, fb] = [await open(a, "r"), await open(b, "r")];
  try {
    for (const { pos, length } of ranges) {
      const [x, y] = [Buffer.alloc(length), Buffer.alloc(length)];
      await Promise.all([fa.read(x, 0, length, pos), fb.read(y, 0, length, pos)]);
      if (!x.equals(y)) return false;
    }
    return true;
  } finally {
    await Promise.all([fa.close(), fb.close()]);
  }
}

const gb = (n: number) => `${(n / 1e9).toFixed(2)} GB`;

/**
 * A mount whose inode numbers mean something. Local and direct-disk filesystems always do. A network mount does only
 * when the server's own numbers are passed through (cifs "serverino"); otherwise the client invents them and two
 * links to one file look like two files.
 */
function inodesTrusted(p: string, table: ReturnType<typeof mountTable>): boolean {
  const m = mountOf(p, table);
  if (!m) return false;
  return !onNetworkMount(p, table) || m.opts.split(",").includes("serverino");
}

interface Lib { ext_id: number; media_ext_id: number; path: string; local: string; title: string | null; size: number }

/**
 * Finds library files that sit next to a torrent as a separate copy instead of a hardlink to it. A torrent file and a
 * library file are the same content when their byte sizes match exactly (the arr renames files, so names cannot be
 * used). Same inode means hardlinked; a different inode means the data is stored twice and the torrent seeds from
 * its own copy. Reads only. Where inode numbers cannot be trusted nothing is reported for that file.
 */
export async function hardlinkChecks(id: string, now: string): Promise<string> {
  const q = db.prepare("SELECT kind, url, api_key, username FROM instances WHERE kind IN ('qbittorrent', 'rtorrent') AND enabled = 1 ORDER BY created_at LIMIT 1").get();
  if (!q) throw new Error("No enabled torrent client (qBittorrent or rTorrent) in Settings.");
  const client = q.kind === "rtorrent" ? CLIENT_NAME.rtorrent : CLIENT_NAME.qbittorrent;
  const target = { kind: String(q.kind) as Kind, url: String(q.url ?? ""), apiKey: String(q.api_key ?? ""), username: String(q.username ?? "") };
  const maps = listMaps();

  const lib: Lib[] = [];
  for (const r of db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, f.size, m.title FROM files f
      LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
      WHERE f.instance_id = ? AND f.size >= ?`).all(id, MIN_BYTES)) {
    const local = mapPath(String(r.path), maps);
    if (local) lib.push({ ext_id: Number(r.ext_id), media_ext_id: Number(r.media_ext_id), path: String(r.path), local, title: r.title === null ? null : String(r.title), size: Number(r.size) });
  }
  if (lib.length === 0) throw new Error("No synced files that match a path mapping. Sync the library first.");
  const bySize = new Map<number, Lib[]>();
  for (const f of lib) bySize.set(f.size, [...(bySize.get(f.size) ?? []), f]);

  const torrents = await allTorrents(target);
  if (torrents.length === 0) throw new Error(`${client} lists no torrents, so nothing was checked.`);
  const reachable = torrents.filter((t) => mapPath(t.save_path + "/x", maps) !== null);
  if (reachable.length === 0) {
    throw new Error(`No path mapping covers ${client}'s download folder (${torrents[0].save_path}). Add one in Settings, Library paths.`);
  }

  const table = mountTable();
  const found = new Map<number, NewFinding>();
  const pairs = new Map<number, { path: string; torrent: string; size: number }>();
  const linked = new Set<number>();
  const unsure = new Set<number>();               // files whose seeding state could not be settled
  const linkedTo = new Map<number, string>();
  const edited = new Map<number, { torrent: string }>(); // same size as a torrent file, different bytes: edited after import
  let compared = 0, untrusted = 0, unreadable = 0, ambiguous = 0, copies = 0;

  await pool(reachable, 4, async (t: Torrent) => {
    let files: Awaited<ReturnType<typeof torrentFiles>>;
    try {
      files = await torrentFiles(target, t);
    } catch {
      unreadable++;
      return;
    }
    for (const tf of files) {
      const matches = tf.size >= MIN_BYTES ? bySize.get(tf.size) : undefined;
      if (!matches) continue;
      if (matches.length > 1) { ambiguous++; for (const m of matches) unsure.add(m.ext_id); continue; }
      const f = matches[0];
      const tp = mapPath(`${t.save_path}/${tf.name}`, maps);
      if (!tp) continue;
      try {
        // bigint: inode numbers on Unraid exceed what a JS number can hold exactly.
        const [a, b] = await Promise.all([stat(tp, { bigint: true }), stat(f.local, { bigint: true })]);
        if (!inodesTrusted(tp, table) || !inodesTrusted(f.local, table)) { untrusted++; unsure.add(f.ext_id); continue; }
        compared++;
        const sameFs = a.dev === b.dev || (onNetworkMount(tp, table) && onNetworkMount(f.local, table));
        if (sameFs && a.ino === b.ino) { linked.add(f.ext_id); linkedTo.set(f.ext_id, t.name); continue; }
        if (!(await sameEnds(tp, f.local, f.size))) { edited.set(f.ext_id, { torrent: t.name }); continue; }
        pairs.set(f.ext_id, { path: tp, torrent: t.name, size: f.size });
        const name = f.path.split("/").pop() ?? f.path;
        const why = sameFs ? "" : " They are on different filesystems, so Sonarr or Radarr cannot hardlink them.";
        found.set(f.ext_id, {
          subject: f.ext_id, mediaExtId: f.media_ext_id, location: f.title ?? "Unknown title", path: f.path,
          reason: `${name} is stored twice: ${gb(f.size)} here and the same ${gb(f.size)} in torrent "${t.name}" (${torrentState(t.state)}, ratio ${t.ratio.toFixed(2)}).${why}`,
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  });
  // A file that is hardlinked to one torrent is fine even if a second, older torrent holds its own copy.
  for (const ext of linked) { found.delete(ext); pairs.delete(ext); }
  saveSeedState(id, lib, { linked: linkedTo, copies: new Map<number, { torrent: string }>([...edited, ...pairs]), unsure, complete: unreadable === 0 && reachable.length === torrents.length });
  copies = found.size;

  if (compared === 0 && untrusted > 0) {
    throw new Error(`${untrusted} torrent files matched library files, but this mount does not give trustworthy inode numbers (cifs without serverino), so nothing was recorded.`);
  }
  recordFindings(id, "not-hardlinked", ruleSeverity("not-hardlinked"), "Library copy not hardlinked", now, [...found.values()]);
  db.prepare("DELETE FROM link_pairs WHERE instance_id = ?").run(id);
  const save = db.prepare("INSERT INTO link_pairs (instance_id, subject, torrent_path, torrent_name, size) VALUES (?, ?, ?, ?, ?)");
  for (const [subject, p] of pairs) save.run(id, subject, p.path, p.torrent, p.size);
  return `${compared.toLocaleString()} library files compared with torrents, ${linked.size.toLocaleString()} hardlinked, ${copies} stored twice` +
    (edited.size ? `, ${edited.size.toLocaleString()} edited since download (not duplicates)` : "") +
    (untrusted ? ` (${untrusted} on a mount whose inodes cannot be trusted, skipped)` : "") +
    (unreadable ? ` (${unreadable} torrents unreadable)` : "") + (ambiguous ? ` (${ambiguous} ambiguous sizes skipped)` : "");
}

/**
 * Remember, per library file, whether a torrent shares its bytes. Only written after a full, successful comparison.
 * Without a complete view of the torrents, "no torrent has it" cannot be claimed, so those files are 'unknown'.
 */
function saveSeedState(
  id: string, lib: Lib[],
  r: { linked: Map<number, string>; copies: Map<number, { torrent: string }>; unsure: Set<number>; complete: boolean },
) {
  const at = new Date().toISOString();
  const put = db.prepare("INSERT OR REPLACE INTO seed_state (instance_id, subject, state, torrent_name, at) VALUES (?,?,?,?,?)");
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM seed_state WHERE instance_id = ?").run(id);
    for (const f of lib) {
      const link = r.linked.get(f.ext_id), copy = r.copies.get(f.ext_id);
      if (link) put.run(id, f.ext_id, "linked", link, at);
      else if (r.unsure.has(f.ext_id)) put.run(id, f.ext_id, "unknown", null, at);
      else if (copy) put.run(id, f.ext_id, "copy", copy.torrent, at);
      else put.run(id, f.ext_id, r.complete ? "none" : "unknown", null, at);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
