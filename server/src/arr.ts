export type Kind = "sonarr" | "radarr" | "bazarr" | "qbittorrent" | "rtorrent";

export interface Target { kind: Kind; url: string; apiKey: string; username?: string }

export class ArrError extends Error {}

const base = (u: string) => u.trim().replace(/\/+$/, "");

/** GET a JSON endpoint with a timeout. Never echoes the API key into errors. */
export async function get<T>(t: Target, path: string, timeoutMs = 15000): Promise<T> {
  if (!t.url) throw new ArrError("No URL set");
  if (!t.apiKey) throw new ArrError("No API key set");
  let res: Response;
  try {
    res = await fetch(base(t.url) + path, {
      headers: { "X-Api-Key": t.apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError") throw new ArrError(`Timed out after ${timeoutMs / 1000}s`);
    throw new ArrError(`Could not connect: ${(err.cause as Error | undefined)?.message ?? err.message}`);
  }
  if (res.status === 401 || res.status === 403) throw new ArrError("API key rejected");
  if (!res.ok) throw new ArrError(`HTTP ${res.status} from ${path}`);
  return (await res.json()) as T;
}

/** A write to an arr (POST/PUT/PATCH/DELETE). Returns the parsed body, or null for an empty one (204). Throws ArrError with the arr's reason. */
export async function send<T = unknown>(t: Target, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, timeoutMs = 30000): Promise<T | null> {
  if (!t.url) throw new ArrError("No URL set");
  if (!t.apiKey) throw new ArrError("No API key set");
  let res: Response;
  try {
    res = await fetch(base(t.url) + path, {
      method,
      headers: { "X-Api-Key": t.apiKey, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError") throw new ArrError(`Timed out after ${timeoutMs / 1000}s`);
    throw new ArrError(`Could not connect: ${(err.cause as Error | undefined)?.message ?? err.message}`);
  }
  if (res.status === 401 || res.status === 403) throw new ArrError("API key rejected");
  const text = await res.text();
  if (!res.ok) throw new ArrError(`HTTP ${res.status} from ${method} ${path}${text ? `: ${text.slice(0, 200)}` : ""}`);
  if (!text) return null;
  try {
    // SAFETY: callers name the shape they expect from this endpoint.
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

const statusPath = (k: Kind) => (k === "bazarr" ? "/api/system/status" : "/api/v3/system/status");

/** Returns the version string, or throws ArrError. */
export async function testConnection(t: Target): Promise<string> {
  const s = await get<{ data?: { bazarr_version?: string }; version?: string } | null>(t, statusPath(t.kind), 10000);
  // Bazarr nests under `data`.
  return String(s?.data?.bazarr_version ?? s?.version ?? "unknown");
}

/** Run fn over items with bounded concurrency. */
export async function pool<T>(items: T[], limit: number, fn: (x: T, i: number) => Promise<void>) {
  // One iterator shared by every worker, so each item is handed out exactly once.
  const queue = items.entries();
  const worker = async () => {
    for (const [i, item] of queue) await fn(item, i);
  };
  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(worker());
  await Promise.all(workers);
}
