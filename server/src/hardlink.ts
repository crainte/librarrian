import { access, constants, link, open, rename, stat, unlink } from "node:fs/promises";
import { mountTable, onNetworkMount } from "./checks/disk.ts";
import { db } from "./db.ts";
import { live } from "./live.ts";
import { mapPath } from "./paths.ts";

/** The most files one run may touch. Each is read in full twice, so this also bounds how long a run takes. */
export const MAX_HARDLINK = 25;

const SETTING = "features.hardlink";

/** This fix replaces library files, so it stays off until someone turns it on in Settings. Each file is still checked for write access when it runs. */
export function hardlinkEnabled(): boolean {
  return db.prepare("SELECT value FROM settings WHERE key = ?").get(SETTING)?.value === "1";
}

export function setHardlinkEnabled(on: boolean): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(SETTING, on ? "1" : "0");
}

export function hardlinkUnavailable(): string | null {
  return hardlinkEnabled() ? null : "This feature is disabled, enable it in settings";
}

export interface LinkRow { id: number; subject: number; path: string | null; reason: string }
export interface LinkLine { status: "ok" | "failed" | "skipped"; text: string }

const name = (p: string) => p.split("/").pop() ?? p;
const gb = (n: number) => `${(n / 1e9).toFixed(2)} GB`;

/** True only if both files hold exactly the same bytes. Reads both to the end, in big blocks. */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const [fa, fb] = [await open(a, "r"), await open(b, "r")];
  try {
    const [ba, bb] = [Buffer.allocUnsafe(8 << 20), Buffer.allocUnsafe(8 << 20)];
    for (;;) {
      const [ra, rb] = [await fa.read(ba, 0, ba.length, null), await fb.read(bb, 0, bb.length, null)];
      if (ra.bytesRead !== rb.bytesRead) return false;
      if (ra.bytesRead === 0) return true;
      if (Buffer.compare(ba.subarray(0, ra.bytesRead), bb.subarray(0, rb.bytesRead)) !== 0) return false;
    }
  } finally {
    await Promise.all([fa.close(), fb.close()]);
  }
}

/** What one file needs before the swap, or why it must be left alone. */
async function prepare(r: LinkRow, instanceId: string, table: ReturnType<typeof mountTable>) {
  const pair = db.prepare("SELECT torrent_path, size FROM link_pairs WHERE instance_id = ? AND subject = ?").get(instanceId, r.subject);
  if (!pair) return { skip: "no torrent copy is recorded for it. Run an audit first." };
  const lib = r.path ? mapPath(r.path) : null;
  if (!lib) return { skip: "its path is not covered by a path mapping." };
  const tor = String(pair.torrent_path);
  if (onNetworkMount(lib, table) || onNetworkMount(tor, table)) return { skip: "it is on a network mount, where hardlinks cannot be made or verified." };
  const [a, b] = await Promise.all([stat(tor, { bigint: true }), stat(lib, { bigint: true })]).catch(() => [null, null] as const);
  if (!a || !b) return { skip: "one of the two files is missing now." };
  if (a.size !== b.size) return { skip: "the sizes no longer match." };
  if (a.dev !== b.dev) return { skip: "the two files are on different filesystems, so they cannot be hardlinked." };
  if (a.ino === b.ino) return { already: true as const };
  await access(lib.slice(0, lib.lastIndexOf("/")), constants.W_OK).catch(() => { throw new Error("the library folder is not writable."); });
  return { lib, tor, size: Number(b.size) };
}

/**
 * Replace each library copy with a hardlink to the torrent's file. For every file: re-check sizes, filesystem and
 * inodes, compare the two byte for byte, make the link under a temporary name, then rename it over the library file.
 * The rename is atomic, so the library path is never missing, and the old copy is freed only when nothing else holds it.
 */
export async function hardlinkFiles(instanceId: string, rows: LinkRow[]): Promise<{ lines: LinkLine[]; done: LinkRow[]; freed: number }> {
  const table = mountTable();
  const lines = live<LinkLine>(), done: LinkRow[] = [];
  let freed = 0;
  for (const r of rows) {
    const label = name(r.path ?? r.reason);
    let tmp: string | null = null;
    try {
      const p = await prepare(r, instanceId, table);
      if ("skip" in p) { lines.push({ status: "skipped", text: `${label}: ${p.skip}` }); continue; }
      if ("already" in p) { lines.push({ status: "ok", text: `${label}: already hardlinked.` }); done.push(r); continue; }
      if (!(await sameBytes(p.lib, p.tor))) { lines.push({ status: "skipped", text: `${label}: the contents differ from the torrent's file, so it is a different file and was left alone.` }); continue; }
      tmp = `${p.lib}.librarrian-link`;
      await link(p.tor, tmp);
      await rename(tmp, p.lib);
      tmp = null;
      const [after, torrent] = await Promise.all([stat(p.lib, { bigint: true }), stat(p.tor, { bigint: true })]);
      if (after.ino !== torrent.ino) throw new Error("the link was made but the two files still differ afterwards. Check it by hand.");
      freed += p.size;
      done.push(r);
      lines.push({ status: "ok", text: `${label}: now a hardlink to the torrent file, ${gb(p.size)} freed.` });
    } catch (e) {
      if (tmp) await unlink(tmp).catch(() => undefined);
      lines.push({ status: "failed", text: `${label}: ${(e as Error).message}` });
    }
  }
  return { lines, done, freed };
}
