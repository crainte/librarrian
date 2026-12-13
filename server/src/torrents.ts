import type { Kind, Target } from "./arr.ts";
import { qbitAllTorrents, qbitFiles, qbitTorrents, qbitVersion, torrentState, type Torrent, type TorrentFile } from "./qbit.ts";
import { rtorrentAllTorrents, rtorrentFiles, rtorrentTorrents, rtorrentVersion } from "./rtorrent.ts";

/** The torrent clients Librarrian can read, whichever the instance is. Everything here is read-only. */
export const TORRENT_KINDS: Kind[] = ["qbittorrent", "rtorrent"];
export const isTorrentKind = (k: string): boolean => (TORRENT_KINDS as string[]).includes(k);

export const CLIENT_NAME = { qbittorrent: "qBittorrent", rtorrent: "rTorrent" } as const satisfies Partial<Record<Kind, string>>;

export const clientVersion = (t: Target): Promise<string> => (t.kind === "rtorrent" ? rtorrentVersion(t) : qbitVersion(t));
export const allTorrents = (t: Target): Promise<Torrent[]> => (t.kind === "rtorrent" ? rtorrentAllTorrents(t) : qbitAllTorrents(t));
export const torrentsByHash = (t: Target, hashes: string[]): Promise<Torrent[]> => (t.kind === "rtorrent" ? rtorrentTorrents(t, hashes) : qbitTorrents(t, hashes));
export const torrentFiles = (t: Target, tor: Torrent): Promise<TorrentFile[]> => (t.kind === "rtorrent" ? rtorrentFiles(t, tor) : qbitFiles(t, tor.hash));
export { torrentState };
export type { Torrent, TorrentFile };
