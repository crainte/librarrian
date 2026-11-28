import { randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "./db.ts";
import { get, send, type Kind, type Target } from "./arr.ts";
import { Busy, recheckLogged } from "./recheck.ts";
import { logEvent } from "./events.ts";

const NAME = "Librarrian";
/** What this app was called before it was renamed. A webhook under this name is ours: update it, never duplicate it. */
const OLD_NAME = "Janitarr";
/** Wait this long after the last event for a title before rechecking it, so a season pack is one recheck. */
const QUIET_MS = 30_000;
const RETRY_MS = 60_000;
const MAX_RETRIES = 10;

const getSetting = (k: string): string | null => {
  const v = db.prepare("SELECT value FROM settings WHERE key = ?").get(k)?.value;
  return v === undefined || v === null ? null : String(v);
};
const setSetting = (k: string, v: string) =>
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(k, v);

/** The random token in every webhook address. Made on first use; anyone without it cannot trigger a recheck. */
function secret(): string {
  let s = getSetting("hook.secret");
  if (!s) { s = randomBytes(18).toString("hex"); setSetting("hook.secret", s); }
  return s;
}

/** Where the arrs reach librarrian, e.g. http://192.168.1.10:3000. Set in Settings. */
export const hookBase = (): string => getSetting("hook.baseUrl") ?? "";
export function setHookBase(v: string): string {
  const url = v.trim().replace(/\/+$/, "");
  if (url && !/^https?:\/\/[^/\s]+(:\d+)?$/.test(url)) throw new Error("Use an address like http://192.168.1.10:3000");
  setSetting("hook.baseUrl", url);
  return url;
}

const hookUrl = (instanceId: string): string => `${hookBase()}/api/hooks/${instanceId}/${secret()}`;

export function secretMatches(given: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(secret());
  return a.length === b.length && timingSafeEqual(a, b);
}

// Events worth a recheck. Health, update and manual-interaction events say nothing about a title's files.
const TITLE_EVENTS = new Set(["Grab", "Download", "Rename", "SeriesAdd", "SeriesDelete", "EpisodeFileDelete", "MovieAdded", "MovieDelete", "MovieFileDelete"]);

interface Named { id?: number; title?: string; year?: number }
interface Payload {
  eventType?: string; series?: Named; movie?: Named;
  episodes?: { seasonNumber?: number; episodeNumber?: number; title?: string }[];
  release?: { releaseTitle?: string; quality?: string; indexer?: string; size?: number };
  downloadClient?: string; isUpgrade?: boolean; message?: string; level?: string; type?: string;
  episodeFile?: { relativePath?: string; quality?: string }; movieFile?: { relativePath?: string; quality?: string };
  episodeFiles?: unknown[]; deletedFiles?: unknown[]; renamedEpisodeFiles?: unknown[]; renamedMovieFiles?: unknown[];
}

const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s);
const label = (n?: Named) => (n?.title ? `${n.title}${n.year ? ` (${n.year})` : ""}` : null);
const sxe = (e: { seasonNumber?: number; episodeNumber?: number }) =>
  `S${String(e.seasonNumber ?? 0).padStart(2, "0")}E${String(e.episodeNumber ?? 0).padStart(2, "0")}`;

/**
 * What an arr sent, one fact per line, for History. Only a handful of fields are read, and nothing that could hold a
 * credential (the arr never sends its API key in a webhook; paths and download ids are left out all the same).
 * The last line lists every top-level field in the message, so it is clear what else came along.
 */
export function describe(p: Payload): string[] {
  const lines: string[] = [];
  const what = label(p.series) ?? label(p.movie);
  if (what) lines.push(`${p.series ? "series" : "movie"}: ${what}`);
  if (p.episodes?.length) {
    const shown = p.episodes.slice(0, 6).map((e) => `${sxe(e)}${e.title ? ` ${e.title}` : ""}`).join(", ");
    lines.push(`episodes: ${clip(shown)}${p.episodes.length > 6 ? ` and ${p.episodes.length - 6} more` : ""}`);
  }
  if (p.release?.releaseTitle) lines.push(`release: ${clip(p.release.releaseTitle)}`);
  const via = [p.release?.indexer && `indexer ${p.release.indexer}`, p.downloadClient && `client ${p.downloadClient}`, p.release?.quality].filter(Boolean);
  if (via.length) lines.push(via.join(", "));
  const file = p.episodeFile ?? p.movieFile;
  if (file?.relativePath) lines.push(`file: ${clip(file.relativePath)}${file.quality ? ` (${file.quality})` : ""}`);
  for (const [name, list] of [["episode files", p.episodeFiles], ["deleted files", p.deletedFiles], ["renamed files", p.renamedEpisodeFiles ?? p.renamedMovieFiles]] as const) {
    if (list?.length) lines.push(`${name}: ${list.length}`);
  }
  if (p.isUpgrade) lines.push("upgrade of an existing file");
  if (p.message) lines.push(`${p.level ? `${p.level}: ` : ""}${clip(p.message)}`);
  lines.push(`fields sent: ${Object.keys(p).join(", ") || "none"}`);
  return lines;
}

const timers = new Map<string, NodeJS.Timeout>();

/** Remember an event for one title and recheck it once things go quiet. Returns what it did with it. */
export function receive(instanceId: string, t: Target, p: Payload, instanceName: string): "test" | "queued" | "ignored" {
  setSetting(`hook.last.${instanceId}`, `${new Date().toISOString()}|${p.eventType ?? "?"}`);
  const mediaId = p.series?.id ?? p.movie?.id;
  let result: "test" | "queued" | "ignored" = "ignored";
  let outcome = "ignored: this event says nothing about a title's files";
  if (p.eventType === "Test") {
    result = "test";
    outcome = "test message received";
  } else if (p.eventType && TITLE_EVENTS.has(p.eventType) && typeof mediaId === "number") {
    schedule(instanceId, t, mediaId, QUIET_MS, 0);
    result = "queued";
    outcome = `recheck of this title queued, runs ${QUIET_MS / 1000}s after the last event`;
  }
  logEvent("hook", `Webhook: ${p.eventType ?? "unknown event"}`, { instance: instanceName, trigger: "webhook", detail: [...describe(p), outcome].join("\n") });
  return result;
}

function schedule(instanceId: string, t: Target, mediaId: number, wait: number, tries: number) {
  const key = `${instanceId}:${mediaId}`;
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    recheckLogged(instanceId, t, mediaId, "webhook").catch((e: Error) => {
      // A running sync or audit is about to rewrite the same rows: wait for it. Anything else is already in History.
      if (e instanceof Busy && tries < MAX_RETRIES) schedule(instanceId, t, mediaId, RETRY_MS, tries + 1);
    });
  }, wait));
  timers.get(key)?.unref();
}

export interface HookStatus { instanceId: string; connected: boolean; pointsHere: boolean; lastEventAt: string | null; lastEvent: string | null; error: string | null }

interface Notification { id: number; name: string; implementation: string; fields: { name: string; value: unknown }[]; [flag: string]: unknown }

const findOurs = async (t: Target) => (await get<Notification[]>(t, "/api/v3/notification", 20000)).find((n) => (n.name === NAME || n.name === OLD_NAME) && n.implementation === "Webhook");

export async function hookStatus(instanceId: string, t: Target): Promise<HookStatus> {
  const last = getSetting(`hook.last.${instanceId}`)?.split("|") ?? [];
  const base: HookStatus = { instanceId, connected: false, pointsHere: false, lastEventAt: last[0] ?? null, lastEvent: last[1] ?? null, error: null };
  try {
    const n = await findOurs(t);
    if (!n) return base;
    const url = String(n.fields.find((f) => f.name === "url")?.value ?? "");
    return { ...base, connected: true, pointsHere: !!hookBase() && url === hookUrl(instanceId) };
  } catch (e) {
    return { ...base, error: (e as Error).message };
  }
}

// What we ask each arr to send. Every flag is named here, so an arr update that adds a new event changes nothing.
const FLAGS: Record<string, string[]> = {
  sonarr: ["onGrab", "onDownload", "onUpgrade", "onRename", "onSeriesAdd", "onSeriesDelete", "onEpisodeFileDelete"],
  radarr: ["onGrab", "onDownload", "onUpgrade", "onRename", "onMovieAdded", "onMovieDelete", "onMovieFileDelete"],
};

/** Create (or update) the webhook in the arr, then ask the arr to send a test to it. Writes to the arr: only on a button press. */
export async function connectHook(instanceId: string, t: Target, instanceName: string): Promise<string> {
  if (!hookBase()) throw new Error("Set the address the arrs use to reach Librarrian first.");
  if (t.kind !== "sonarr" && t.kind !== "radarr") throw new Error("Only Sonarr and Radarr send webhooks.");
  const schema = (await get<Notification[]>(t, "/api/v3/notification/schema", 20000)).find((s) => s.implementation === "Webhook");
  if (!schema) throw new Error("This arr has no Webhook connection type.");
  const existing = await findOurs(t);
  const body: Notification = { ...(existing ?? schema), name: NAME, tags: [] };
  for (const key of Object.keys(body)) if (/^on[A-Z]/.test(key)) body[key] = FLAGS[t.kind as Kind & string].includes(key);
  body.fields = (existing ?? schema).fields.map((f) => {
    if (f.name === "url") return { ...f, value: hookUrl(instanceId) };
    if (f.name === "method") return { ...f, value: 1 }; // POST
    return f;
  });
  // The arr tests the connection when saving: a failure here means it cannot reach Librarrian at that address.
  if (existing) await send(t, "PUT", `/api/v3/notification/${existing.id}`, body);
  else await send(t, "POST", "/api/v3/notification", body);
  logEvent("instance", `Webhook ${existing ? "updated" : "added"} in ${instanceName}`, { detail: `Sends to ${hookBase()}`, status: "ok", instance: instanceName });
  return existing ? "Updated" : "Added";
}

export async function disconnectHook(t: Target, instanceName: string): Promise<boolean> {
  const n = await findOurs(t);
  if (!n) return false;
  await send(t, "DELETE", `/api/v3/notification/${n.id}`);
  logEvent("instance", `Webhook removed from ${instanceName}`, { status: "ok", instance: instanceName });
  return true;
}
