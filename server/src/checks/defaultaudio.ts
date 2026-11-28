import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { probeFile, type ProbeAudio } from "../probe.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";
import { LANG_CODES, UNKNOWN_TRACK } from "./library.ts";

/** Seeding state older than this is not trusted: the hardlink check has not run lately, so the files may have changed. */
const SEED_FRESH_MS = 3 * 24 * 60 * 60 * 1000;

const NAME_OF = new Map<string, string>();
for (const [name, codes] of Object.entries(LANG_CODES)) for (const c of codes) NAME_OF.set(c, name);
const nameOf = (code: string) => NAME_OF.get(code) ?? code;

/** The track a player starts with: the first one flagged default, else the first one. */
export function effectiveDefault(audio: ProbeAudio[]): ProbeAudio | null {
  return audio.find((a) => a.default) ?? audio[0] ?? null;
}

export type SeedState = "linked" | "copy" | "none" | "unknown";
const seedOf = db.prepare("SELECT state, torrent_name, at FROM seed_state WHERE instance_id = ? AND subject = ?");

/** Whether it is safe to edit this file in place. Only a file no torrent shares is safe; anything unclear is not. */
export function seedState(instanceId: string, subject: number): { state: SeedState; torrent: string | null } {
  const r = seedOf.get(instanceId, subject);
  if (!r || Date.now() - Date.parse(String(r.at)) > SEED_FRESH_MS) return { state: "unknown", torrent: null };
  return { state: r.state as SeedState, torrent: r.torrent_name === null ? null : String(r.torrent_name) };
}

const seedNote = (s: ReturnType<typeof seedState>): string =>
  s.state === "none" ? "No torrent shares this file, so its flag can be changed safely."
  : s.state === "copy" ? "The torrent holds its own copy, so changing this one does not touch it."
  : s.state === "linked" ? `It is hardlinked to torrent "${s.torrent}", so changing it would change the seeded file. It stays as it is.`
  : "Whether it is seeded could not be checked, so it stays as it is.";

/**
 * Files whose default audio track is not the title's original language, although an original-language track is there.
 * The arr's track order is not the default flag, so every file with two or more audio tracks is read with ffprobe
 * (stored by size and modified time, so only changed files are read again). Each finding says whether the file is
 * seeded, which decides whether the flag can be fixed. Untagged tracks are never judged.
 */
export async function defaultAudio(id: string, now: string, only: number | null = null): Promise<string> {
  const rows = db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, f.audio_langs, m.title, m.original_language
      FROM files f JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
      WHERE f.instance_id = ? AND f.audio_langs LIKE '%,%' AND (? IS NULL OR f.media_ext_id = ?)`).all(id, only, only);
  const maps = listMaps();
  const out: NewFinding[] = [];
  let probed = 0, unreadable = 0;

  await pool(rows, 4, async (r) => {
    const want = LANG_CODES[String(r.original_language ?? "")];
    if (!want) return;                                            // original language unknown to us: nothing to judge
    let arr: string[] = [];
    try { arr = (JSON.parse(String(r.audio_langs)) as unknown[]).map((x) => String(x).toLowerCase()); } catch { return; }
    if (!arr.some((c) => want.includes(c))) return;               // no original track listed: the original-audio rule's job
    const path = String(r.path), local = mapPath(path, maps);
    if (!local) return;
    const p = await probeFile(path, local);
    if (!p.ok) { unreadable++; return; }
    probed++;
    const audio = p.result.audio;
    const now_ = effectiveDefault(audio);
    if (!now_ || UNKNOWN_TRACK.has(now_.lang) || want.includes(now_.lang)) return;
    const original = audio.find((a) => want.includes(a.lang));
    if (!original) return;                            // ffprobe sees no original track: not this rule's call
    const name = path.split("/").pop() ?? path;
    const orig = nameOf(want[0]);
    const mkv = p.result.container.includes("matroska");
    out.push({
      subject: Number(r.ext_id), mediaExtId: Number(r.media_ext_id), location: String(r.title ?? "Unknown title"), path,
      reason: `${name} starts in ${nameOf(now_.lang)} (track ${audio.indexOf(now_) + 1}), but the original language is ${orig} and the file has a ${orig} track (track ${audio.indexOf(original) + 1}). ` +
        seedNote(seedState(id, Number(r.ext_id))) + (mkv ? "" : " It is not an MKV, so the flag cannot be changed without rebuilding the file."),
    });
  });

  recordFindings(id, "default-audio", ruleSeverity("default-audio"), "Default audio is not the original language", now, out, only);
  const bySeed = { none: 0, copy: 0, linked: 0, unknown: 0 };
  for (const f of out) bySeed[seedState(id, f.subject).state]++;
  return `${probed.toLocaleString()} multi-audio files read, ${out.length} start in the wrong language` +
    (out.length ? ` (${bySeed.none + bySeed.copy} not seeded, ${bySeed.linked} seeded, ${bySeed.unknown} unclear)` : "") +
    (unreadable ? ` (${unreadable} could not be read)` : "");
}
