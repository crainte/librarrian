import { statfsSync } from "node:fs";
import { db } from "./db.ts";
import { allTorrents } from "./torrents.ts";
import type { Kind } from "./arr.ts";

const SET = db.prepare("INSERT INTO metrics (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at");
const PEAK = db.prepare("INSERT INTO metrics (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value), at = excluded.at WHERE excluded.value > value");
const GET = db.prepare("SELECT value FROM metrics WHERE key = ?");

const ADD = db.prepare("INSERT INTO metrics (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value, at = excluded.at");
/** Count something Librarrian did. Never fails the action it is counting. */
export function addMetric(key: string, n: number): void {
  try { ADD.run(key, n, new Date().toISOString()); } catch { /* a busy database must not undo a finished action */ }
}

/** A sampled number, or 0 if it has never been measured. */
export const metric = (key: string): number => Number(GET.get(key)?.value ?? 0);

/** The highest memory librarrian has used. Sampled often because a scan's peak is short. */
export function sampleMemory() {
  try {
    PEAK.run("mem_peak_mb", process.memoryUsage().rss / 1e6, new Date().toISOString());
  } catch {
    // A busy database must never take the server down over a statistic. The next sample catches up.
  }
}

/** Free and used space of the library's disks. Every share reports the same array, so identical readings count once. */
function sampleDisk(): string | null {
  const seen = new Map<string, { total: number; free: number }>();
  for (const m of db.prepare("SELECT DISTINCT local FROM path_maps").all()) {
    try {
      const s = statfsSync(String(m.local));
      seen.set(`${s.blocks}:${s.bavail}`, { total: s.blocks * s.bsize, free: s.bavail * s.bsize });
    } catch { /* an unreadable mapping is reported elsewhere */ }
  }
  if (seen.size === 0) return "No readable library path.";
  const total = [...seen.values()].reduce((n, d) => n + d.total, 0);
  const free = [...seen.values()].reduce((n, d) => n + d.free, 0);
  if (total <= 0) return "Disk reports no size.";
  const at = new Date().toISOString();
  SET.run("disk_used_tb", (total - free) / 1e12, at);
  SET.run("disk_used_pct", ((total - free) / total) * 100, at);
  return null;
}

/** Torrent totals from every enabled torrent client. A failure keeps the last numbers. */
async function sampleTorrents(): Promise<string | null> {
  const targets = db.prepare("SELECT url, kind, api_key, username FROM instances WHERE kind IN ('qbittorrent', 'rtorrent') AND enabled = 1").all();
  if (targets.length === 0) return null;
  let ratio10 = 0, zero = 0, uploaded = 0, best = 0, count = 0, paying = 0, seedSecs = 0, priv = 0;
  try {
    for (const q of targets) {
      for (const t of await allTorrents({ kind: String(q.kind) as Kind, url: String(q.url), apiKey: String(q.api_key ?? ""), username: String(q.username ?? "") })) {
        count++;
        if ((t.uploaded || 0) === 0) zero++;
        uploaded += t.uploaded || 0;
        best = Math.max(best, t.ratio || 0);
        if ((t.ratio || 0) >= 1) paying++;
        if ((t.ratio || 0) >= 10) ratio10++;
        seedSecs += t.seeding_time || 0;
        if ((t.tags ?? "").toLowerCase().split(",").map((x) => x.trim()).includes("private")) priv++;
      }
    }
  } catch (e) {
    return (e as Error).message;
  }
  const at = new Date().toISOString();
  SET.run("torrent_uploaded_tb", uploaded / 1e12, at);
  SET.run("torrent_best_ratio", best, at);
  SET.run("torrent_count", count, at);
  SET.run("torrent_zero", zero, at);
  SET.run("torrent_ratio_ok", paying, at);
  SET.run("torrent_seed_days", seedSecs / 86400, at);
  SET.run("torrent_private", priv, at);
  SET.run("torrent_ratio10", ratio10, at);
  return null;
}

/** Re-read everything that needs a live look. Returns what could not be read. */
export async function refreshMetrics(): Promise<string[]> {
  sampleMemory();
  const problems = [sampleDisk(), await sampleTorrents()].filter((p): p is string => p !== null);
  return problems;
}
