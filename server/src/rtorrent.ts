import { ArrError, type Target } from "./arr.ts";
import type { Torrent, TorrentFile } from "./qbit.ts";

/**
 * Read-only client for rTorrent over XML-RPC on HTTP (the /RPC2 endpoint that Cascade, ruTorrent's nginx and the arrs all
 * use). It only ever reads: the version, the torrent list and one torrent's files. Basic auth is sent when a username or
 * password is set. rTorrent's answers are mapped onto the same Torrent shape qBittorrent gives, so nothing downstream
 * needs to know which client it is talking to.
 */

// --- XML-RPC ---------------------------------------------------------------------------------------------------------

type Value = string | number | boolean | null | Value[] | { [k: string]: Value };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s: string) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export function encodeCall(method: string, params: string[]): string {
  return `<?xml version="1.0"?><methodCall><methodName>${esc(method)}</methodName><params>${
    params.map((p) => `<param><value><string>${esc(p)}</string></value></param>`).join("")}</params></methodCall>`;
}

interface Tok { kind: "open" | "close" | "text"; name: string; text: string }

function tokenize(xml: string): Tok[] {
  const out: Tok[] = [];
  const re = /<\?[\s\S]*?\?>|<(\/?)([A-Za-z0-9._]+)[^>]*?(\/?)>|([^<]+)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[4] !== undefined) out.push({ kind: "text", name: "", text: m[4] });
    else if (m[2]) {
      if (m[1]) out.push({ kind: "close", name: m[2], text: "" });
      else {
        out.push({ kind: "open", name: m[2], text: "" });
        if (m[3]) out.push({ kind: "close", name: m[2], text: "" });
      }
    }
  }
  return out;
}

/** Parse an XML-RPC response into a value. A fault becomes an ArrError carrying rTorrent's own message. */
export function decodeResponse(xml: string): Value {
  const toks = tokenize(xml);
  let i = 0;
  const peek = () => toks[i];
  const expectClose = (name: string) => {
    while (toks[i] && !(toks[i].kind === "close" && toks[i].name === name)) i++;
    i++;
  };
  const skipSpace = () => { while (toks[i]?.kind === "text" && !toks[i].text.trim()) i++; };

  function value(): Value {
    // positioned just after <value>
    let text = "";
    while (peek()?.kind === "text") text += toks[i++].text;
    const t = peek();
    if (!t || t.kind === "close") { expectClose("value"); return unesc(text); }   // untyped value is a string
    const type = t.name;
    i++;
    let v: Value;
    if (type === "array") {
      v = [];
      skipSpace(); i++;   // <data>
      for (;;) {
        skipSpace();
        const n = peek();
        if (!n || n.kind === "close") break;
        i++;   // <value>
        v.push(value());
      }
      expectClose("array");
    } else if (type === "struct") {
      const o: { [k: string]: Value } = {};
      for (;;) {
        skipSpace();
        const n = peek();
        if (!n || n.kind === "close") break;
        i++;   // <member>
        let key = "", val: Value = null;
        for (;;) {
          skipSpace();
          const f = peek();
          if (!f || f.kind === "close") break;
          i++;
          if (f.name === "name") { key = unesc(toks[i]?.kind === "text" ? toks[i++].text : ""); expectClose("name"); }
          else { val = value(); }
        }
        expectClose("member");
        o[key] = val;
      }
      expectClose("struct");
      v = o;
    } else {
      let body = "";
      while (peek()?.kind === "text") body += toks[i++].text;
      expectClose(type);
      if (type === "i4" || type === "i8" || type === "int" || type === "double") v = Number(body.trim());
      else if (type === "boolean") v = body.trim() === "1";
      else if (type === "nil") v = null;
      else v = unesc(body);
    }
    expectClose("value");
    return v;
  }

  // find the first <value> inside <params> (or <fault>)
  let fault = false;
  while (i < toks.length) {
    const t = toks[i++];
    if (t.kind === "open" && t.name === "fault") fault = true;
    if (t.kind === "open" && t.name === "value") {
      const v = value();
      if (fault) {
        const s = v as { [k: string]: Value };
        throw new ArrError(`rTorrent: ${String(s?.faultString ?? "fault")}`);
      }
      return v;
    }
  }
  throw new ArrError("rTorrent sent something that is not XML-RPC.");
}

// --- transport -------------------------------------------------------------------------------------------------------

const endpoint = (t: Target) => {
  const u = t.url.trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/i.test(u) ? `${u}/RPC2` : u;
};

async function call(t: Target, method: string, params: string[], timeoutMs: number): Promise<Value> {
  if (!t.url) throw new ArrError("No URL set");
  const headers: Record<string, string> = { "Content-Type": "text/xml" };
  if (t.username || t.apiKey) headers.Authorization = `Basic ${Buffer.from(`${t.username ?? ""}:${t.apiKey}`).toString("base64")}`;
  let res: Response;
  try {
    res = await fetch(endpoint(t), { method: "POST", headers, body: encodeCall(method, params), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new ArrError(`Timed out after ${timeoutMs / 1000}s`);
    throw new ArrError(`Could not connect: ${((e as Error).cause as Error | undefined)?.message ?? (e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new ArrError("rTorrent refused the login. Check the username and password.");
  if (res.status === 404) throw new ArrError("No XML-RPC endpoint at this URL. It is usually http://host:port/RPC2.");
  if (!res.ok) throw new ArrError(`HTTP ${res.status} from rTorrent`);
  return decodeResponse(await res.text());
}

// --- the same calls qBittorrent offers --------------------------------------------------------------------------------

export const rtorrentVersion = async (t: Target) => String(await call(t, "system.client_version", [], 10000));

const FIELDS = [
  "d.hash=", "d.name=", "d.size_bytes=", "d.completed_bytes=", "d.ratio=", "d.up.total=", "d.is_active=", "d.complete=", "d.hashing=",
  "d.message=", "d.directory=", "d.is_multi_file=", "d.custom1=", "d.timestamp.finished=", "d.peers_complete=", "d.down.rate=", "d.is_private=",
];

const num = (v: Value) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: Value) => (typeof v === "string" ? v : "");
const parentOf = (p: string) => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/** One row of d.multicall2, in FIELDS order, as a Torrent. rTorrent's directory for a multi-file torrent includes the torrent's own folder, qBittorrent's save path does not. */
export function toTorrent(row: Value[], nowSec: number): Torrent {
  const [hash, name, size, done, ratio, up, active, complete, hashing, message, dir, multi, label, finished, seeds, dl, priv] = row;
  const base = str(dir).replace(/\/+$/, "");
  const state = str(message) && !num(complete) && !num(active) ? "error"
    : num(hashing) ? "checkingUP"
    : num(complete) ? (num(active) ? "stalledUP" : "pausedUP")
    : (num(active) ? "forcedDL" : "pausedDL");
  const finishedAt = num(finished);
  return {
    hash: str(hash).toLowerCase(), name: str(name), state,
    progress: num(size) > 0 ? num(done) / num(size) : 0,
    ratio: num(ratio) / 1000, uploaded: num(up), size: num(size),
    num_seeds: num(seeds), seeding_time: finishedAt > 0 ? Math.max(0, nowSec - finishedAt) : 0,
    tags: num(priv) ? "private" : "", category: str(label),
    dlspeed: num(dl), eta: 0, save_path: num(multi) ? parentOf(base) : base,
    multi: !!num(multi),
  };
}

/** Raw read-only fields for cleanup previews. Invalid data stays unknown rather than becoming zero. */
export interface CleanupTorrent { hash: string; name: string; ratio: number | null; finishedAt: number | null; label: string | null; complete: boolean | null; sizeBytes: number | null; active: boolean | null; trackers: { hosts: string[]; complete: boolean } | null }
export function toCleanupTorrent(row: Value[]): CleanupTorrent {
  const [hash, name, ratio, finished, label, complete, size, active] = row;
  const number = (v: Value) => typeof v === "number" && Number.isFinite(v) ? v : null;
  const r = number(ratio), f = number(finished), done = number(complete), bytes = number(size), on = number(active);
  let decoded: string | null = null;
  if (typeof label === "string") {
    try { decoded = decodeURIComponent(label); } catch { decoded = null; }
  }
  return { hash: str(hash).toLowerCase(), name: str(name), ratio: r !== null && r >= 0 ? r / 1000 : null,
    finishedAt: f !== null && f > 0 ? f : null, label: decoded, complete: done === 1 ? true : done === 0 ? false : null,
    sizeBytes: bytes !== null && bytes >= 0 ? bytes : null, active: on === 1 ? true : on === 0 ? false : null, trackers: null };
}

/** Remove one torrent from rTorrent. Its downloaded files are left on disk. */
export async function rtorrentErase(t: Target, hash: string): Promise<void> {
  if (!/^[A-Fa-f0-9]{40}$/.test(hash)) throw new ArrError("Not a torrent hash");
  await call(t, "d.erase", [hash.toUpperCase()], 30000);
}

export async function rtorrentCleanupTorrents(t: Target): Promise<CleanupTorrent[]> {
  const rows = await call(t, "d.multicall2", ["", "main", "d.hash=", "d.name=", "d.ratio=", "d.timestamp.finished=", "d.custom1=", "d.complete=", "d.size_bytes=", "d.is_active="], 30000);
  if (!Array.isArray(rows) || rows.some((r) => !Array.isArray(r))) throw new ArrError("rTorrent sent something that is not a torrent list.");
  return rows.map((r) => toCleanupTorrent(r as Value[]));
}

/** Return only hostnames. Never persist or expose tracker URLs, which often contain credentials. */
export async function rtorrentTrackerHosts(t: Target, hash: string): Promise<{ hosts: string[]; complete: boolean }> {
  if (!/^[a-f0-9]{40}$/i.test(hash)) return { hosts: [], complete: false };
  const rows = await call(t, "t.multicall", [hash.toUpperCase(), "", "t.url="], 20000);
  if (!Array.isArray(rows)) return { hosts: [], complete: false };
  const hosts: string[] = [];
  let complete = true;
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string") { complete = false; continue; }
    try {
      const host = new URL(row[0]).hostname.toLowerCase();
      if (!host) complete = false;
      else hosts.push(host);
    } catch { complete = false; }
  }
  return { hosts, complete: complete && rows.length > 0 };
}

export async function rtorrentAllTorrents(t: Target): Promise<Torrent[]> {
  const rows = await call(t, "d.multicall2", ["", "main", ...FIELDS], 30000);
  if (!Array.isArray(rows)) throw new ArrError("rTorrent sent something that is not a torrent list.");
  const now = Math.floor(Date.now() / 1000);
  return rows.filter(Array.isArray).map((r) => toTorrent(r, now));
}

export async function rtorrentTorrents(t: Target, hashes: string[]): Promise<Torrent[]> {
  if (hashes.length === 0) return [];
  const want = new Set(hashes.map((h) => h.toLowerCase()));
  return (await rtorrentAllTorrents(t)).filter((x) => want.has(x.hash));
}

/** The files of one torrent, named relative to its save path like qBittorrent does (a multi-file torrent's folder comes first). */
export async function rtorrentFiles(t: Target, tor: Torrent): Promise<TorrentFile[]> {
  const rows = await call(t, "f.multicall", [tor.hash.toUpperCase(), "", "f.path=", "f.size_bytes=", "f.completed_chunks=", "f.size_chunks="], 20000);
  if (!Array.isArray(rows)) throw new ArrError("rTorrent sent something that is not a file list.");
  return rows.filter(Array.isArray).map((r) => ({
    name: tor.multi ? `${tor.name}/${str(r[0])}` : str(r[0]),
    size: num(r[1]),
    progress: num(r[3]) > 0 ? num(r[2]) / num(r[3]) : 0,
  }));
}
