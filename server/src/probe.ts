import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { db } from "./db.ts";

export interface ProbeAudio { index: number; codec: string; lang: string; channels: number | null; layout: string | null; title: string | null; default: boolean }
export interface ProbeSub { index: number; codec: string; lang: string; title: string | null; default: boolean; forced: boolean }
export interface ProbeVideo { index: number; codec: string; width: number | null; height: number | null }
export interface ProbeResult { container: string; durationSecs: number | null; video: ProbeVideo[]; audio: ProbeAudio[]; subtitles: ProbeSub[] }
export type ProbeOutcome = { ok: true; result: ProbeResult; cached: boolean } | { ok: false; error: string };

interface RawStream {
  index: number; codec_type?: string; codec_name?: string; channels?: number; channel_layout?: string; width?: number; height?: number;
  tags?: Record<string, string>; disposition?: Record<string, number>;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const tag = (s: RawStream, k: string): string | null => {
  const hit = Object.entries(s.tags ?? {}).find(([key]) => key.toLowerCase() === k);
  return hit?.[1] ? hit[1] : null;
};

/** Pure: turn ffprobe's JSON into the shape we store and show. Untagged tracks get "und", the standard code for unknown. */
export function parseProbe(json: unknown): ProbeResult {
  const j = (json ?? {}) as { streams?: RawStream[]; format?: { format_name?: string; duration?: string } };
  const streams = j.streams ?? [];
  const lang = (s: RawStream) => (tag(s, "language") ?? "und").toLowerCase();
  const dur = Number(j.format?.duration);
  return {
    container: j.format?.format_name ?? "unknown",
    durationSecs: Number.isFinite(dur) ? Math.round(dur) : null,
    video: streams.filter((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1)
      .map((s) => ({ index: s.index, codec: s.codec_name ?? "?", width: num(s.width), height: num(s.height) })),
    audio: streams.filter((s) => s.codec_type === "audio").map((s) => ({
      index: s.index, codec: s.codec_name ?? "?", lang: lang(s), channels: num(s.channels), layout: s.channel_layout ?? null,
      title: tag(s, "title"), default: s.disposition?.default === 1,
    })),
    subtitles: streams.filter((s) => s.codec_type === "subtitle").map((s) => ({
      index: s.index, codec: s.codec_name ?? "?", lang: lang(s), title: tag(s, "title"),
      default: s.disposition?.default === 1, forced: s.disposition?.forced === 1,
    })),
  };
}

const run = (file: string) =>
  new Promise<string>((resolve, reject) => {
    execFile("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          reject(new Error(e.code === "ENOENT" ? "ffprobe is not installed in this container" : e.killed ? "ffprobe timed out" : stderr.trim() || e.message));
        } else resolve(stdout);
      });
  });

/**
 * ffprobe one file, reusing the stored result while its size and modified time are unchanged.
 * Failures are returned, never cached and never thrown: a file we could not probe is "not confirmed", not "fine".
 * `arrPath` is the key the findings use; `local` is where this server can read the file.
 */
export async function probeFile(arrPath: string, local: string): Promise<ProbeOutcome> {
  try {
    const st = await stat(local);
    const row = db.prepare("SELECT size, mtime_ms, result FROM file_probes WHERE path = ?").get(arrPath);
    if (row && Number(row.size) === st.size && Number(row.mtime_ms) === Math.floor(st.mtimeMs)) {
      return { ok: true, result: JSON.parse(String(row.result)) as ProbeResult, cached: true };
    }
    const result = parseProbe(JSON.parse(await run(local)));
    db.prepare("INSERT OR REPLACE INTO file_probes (path, size, mtime_ms, result, probed_at) VALUES (?,?,?,?,?)")
      .run(arrPath, st.size, Math.floor(st.mtimeMs), JSON.stringify(result), new Date().toISOString());
    return { ok: true, result, cached: false };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
