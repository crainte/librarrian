import { ArrError, type Target } from "./arr.ts";

/**
 * Read-only client for the qBittorrent Web API. It only ever asks for the version and torrent info.
 *
 * qBittorrent bans an address after a few failed logins, so a rejected login is never retried: the instance is locked
 * for 15 minutes (or until its settings are saved again) and calls fail fast with the reason.
 */
const LOCK_MS = 15 * 60 * 1000;
interface Session { cookie: string | null; lockedUntil: number; lockReason: string }
const sessions = new Map<string, Session>();

const base = (u: string) => u.replace(/\/+$/, "");
const session = (t: Target): Session => {
  let s = sessions.get(base(t.url));
  if (!s) { s = { cookie: null, lockedUntil: 0, lockReason: "" }; sessions.set(base(t.url), s); }
  return s;
};

/** Forget cached sessions and lockouts. Called when connection settings change. */
export const resetQbitSessions = () => sessions.clear();

const hasLogin = (t: Target) => !!(t.username || t.apiKey);

async function login(t: Target, s: Session): Promise<void> {
  const lock = (reason: string): never => {
    s.lockedUntil = Date.now() + LOCK_MS;
    s.lockReason = reason;
    throw new ArrError(reason);
  };
  let res: Response;
  try {
    res = await fetch(`${base(t.url)}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: base(t.url) },
      body: new URLSearchParams({ username: t.username ?? "", password: t.apiKey }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new ArrError(`Could not connect: ${((e as Error).cause as Error | undefined)?.message ?? (e as Error).message}`);
  }
  const text = (await res.text()).trim();
  if (res.status === 403) return lock("qBittorrent has banned this address after failed logins. Restart it or wait for the ban to end, then save the settings again.");
  if (text !== "Ok.") return lock("qBittorrent rejected the username or password. Not retrying for 15 minutes, to avoid a ban.");
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) return lock("qBittorrent accepted the login but sent no session.");
  s.cookie = cookie;
}

async function request(t: Target, path: string, timeoutMs: number, retried = false): Promise<string> {
  if (!t.url) throw new ArrError("No URL set");
  const s = session(t);
  if (Date.now() < s.lockedUntil) throw new ArrError(s.lockReason);
  if (!s.cookie && hasLogin(t)) await login(t, s);
  let res: Response;
  try {
    res = await fetch(base(t.url) + path, {
      headers: { Referer: base(t.url), ...(s.cookie ? { Cookie: s.cookie } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new ArrError(`Timed out after ${timeoutMs / 1000}s`);
    throw new ArrError(`Could not connect: ${((e as Error).cause as Error | undefined)?.message ?? (e as Error).message}`);
  }
  if (res.status === 403) {
    // The session may simply have expired: log in once more. Without credentials there is nothing to try.
    if (hasLogin(t) && !retried) { s.cookie = null; return request(t, path, timeoutMs, true); }
    throw new ArrError(hasLogin(t) ? "qBittorrent refused the request even after logging in." : "qBittorrent wants a login from this address. Add a username and password, or whitelist this address in its Web UI settings.");
  }
  if (!res.ok) throw new ArrError(`HTTP ${res.status} from ${path}`);
  return res.text();
}

export const qbitVersion = async (t: Target) => (await request(t, "/api/v2/app/version", 10000)).trim().replace(/^v/, "");

export interface Torrent {
  hash: string; name: string; state: string; progress: number; ratio: number; uploaded: number; size: number;
  num_seeds: number; seeding_time: number; tags: string; category: string; dlspeed: number; eta: number; save_path: string;
  /** Set by the rTorrent client: whether the torrent is a folder of files, which decides how its files are named. */
  multi?: boolean;
}

/** Torrents by hash (any case). Returns an empty list for no hashes. */
export async function qbitTorrents(t: Target, hashes: string[]): Promise<Torrent[]> {
  if (hashes.length === 0) return [];
  const text = await request(t, `/api/v2/torrents/info?hashes=${encodeURIComponent(hashes.map((h) => h.toLowerCase()).join("|"))}`, 20000);
  try {
    // SAFETY: the shape is qBittorrent's documented torrents/info response; consumers read only the fields in Torrent.
    return JSON.parse(text) as Torrent[];
  } catch {
    throw new ArrError("qBittorrent sent something that is not JSON.");
  }
}

/** Every torrent qBittorrent has. One call; 500-odd torrents is a few hundred KB. */
export async function qbitAllTorrents(t: Target): Promise<Torrent[]> {
  const text = await request(t, "/api/v2/torrents/info", 30000);
  try {
    // SAFETY: the shape is qBittorrent's documented torrents/info response; consumers read only the fields in Torrent.
    return JSON.parse(text) as Torrent[];
  } catch {
    throw new ArrError("qBittorrent sent something that is not JSON.");
  }
}

export interface TorrentFile { name: string; size: number; progress: number }

/** The files inside one torrent, with names relative to its save path. */
export async function qbitFiles(t: Target, hash: string): Promise<TorrentFile[]> {
  const text = await request(t, `/api/v2/torrents/files?hash=${encodeURIComponent(hash.toLowerCase())}`, 20000);
  try {
    // SAFETY: the shape is qBittorrent's documented torrents/files response; consumers read only the fields in TorrentFile.
    return JSON.parse(text) as TorrentFile[];
  } catch {
    throw new ArrError("qBittorrent sent something that is not JSON.");
  }
}

/** A short, plain label for qBittorrent's many state names. */
export function torrentState(state: string): string {
  if (state === "error" || state === "missingFiles") return "Error";
  if (state.startsWith("checking") || state === "moving") return "Checking files";
  if (state === "pausedUP" || state === "stoppedUP") return "Complete, stopped";
  if (state === "pausedDL" || state === "stoppedDL") return "Paused";
  if (state.endsWith("UP")) return "Seeding";
  if (state === "metaDL" || state === "forcedMetaDL") return "Fetching metadata";
  if (state.endsWith("DL")) return "Downloading";
  return state;
}
