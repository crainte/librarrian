import { ArrError, type Target } from "./arr.ts";
import { currentMatches } from "./rtorrent-audit.ts";
import { rtorrentErase } from "./rtorrent.ts";
import { db } from "./db.ts";

/** The most torrents one run may remove. */
export const MAX_TORRENT_REMOVE = 25;
const SETTING = "features.torrent-remove";

export const torrentRemoveEnabled = (): boolean => db.prepare("SELECT value FROM settings WHERE key = ?").get(SETTING)?.value === "1";
export function setTorrentRemoveEnabled(on: boolean): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(SETTING, on ? "1" : "0");
}
export const torrentRemoveUnavailable = (): string | null => torrentRemoveEnabled() ? null : "This feature is disabled, enable it in settings";

export interface RemoveRow { id: number; path: string | null; location: string }
export interface RemoveLine { status: "ok" | "failed" | "skipped"; text: string }

/**
 * Remove torrents from rTorrent (never their files). Each is checked against the live client first: it must still be
 * complete and still match a saved rule, so a torrent that was labelled "keep" since the audit is left alone.
 */
export async function removeTorrents(instanceId: string, t: Target, rows: RemoveRow[]): Promise<{ lines: RemoveLine[]; done: RemoveRow[] }> {
  const lines: RemoveLine[] = [], done: RemoveRow[] = [];
  const saved = db.prepare("SELECT config FROM rtorrent_audits WHERE instance_id = ?").get(instanceId);
  let live: Awaited<ReturnType<typeof currentMatches>>;
  try { live = await currentMatches(t, saved?.config); } catch (e) {
    return { lines: [{ status: "failed", text: `Could not read rTorrent: ${(e as Error).message}` }], done };
  }
  const still = new Set(live.items.map((i) => i.hash));
  for (const r of rows) {
    const hash = r.path?.toLowerCase() ?? "";
    if (!/^[a-f0-9]{40}$/.test(hash)) { lines.push({ status: "skipped", text: `${r.location}: no torrent hash is recorded. Run the audit again.` }); continue; }
    if (!still.has(hash)) { lines.push({ status: "skipped", text: `${r.location}: no longer matches your rules, or its data cannot be read. Left alone.` }); continue; }
    try {
      await rtorrentErase(t, hash);
      lines.push({ status: "ok", text: `Removed ${r.location} from rTorrent. Files left on disk.` });
      done.push(r);
    } catch (e) {
      lines.push({ status: "failed", text: `${r.location}: ${e instanceof ArrError ? e.message : (e as Error).message}` });
    }
  }
  return { lines, done };
}
