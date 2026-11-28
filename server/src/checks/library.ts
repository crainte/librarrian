import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { probeFile } from "../probe.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";

// Language names as the arrs give them → every code a track may carry (ISO 639-2/B, 639-2/T, 639-1).
export const LANG_CODES: Record<string, string[]> = {
  English: ["eng", "en"], Japanese: ["jpn", "ja"], Korean: ["kor", "ko"], Chinese: ["chi", "zho", "cmn", "yue", "zh"],
  French: ["fre", "fra", "fr"], German: ["ger", "deu", "de"], Spanish: ["spa", "es"], Italian: ["ita", "it"],
  Portuguese: ["por", "pt"], Russian: ["rus", "ru"], Hindi: ["hin", "hi"], Thai: ["tha", "th"], Finnish: ["fin", "fi"],
  Danish: ["dan", "da"], Norwegian: ["nor", "nob", "nno", "no"], Swedish: ["swe", "sv"], Dutch: ["dut", "nld", "nl"],
  Polish: ["pol", "pl"], Turkish: ["tur", "tr"], Arabic: ["ara", "ar"], Indonesian: ["ind", "id"], Vietnamese: ["vie", "vi"],
  Tamil: ["tam", "ta"], Telugu: ["tel", "te"], Czech: ["cze", "ces", "cs"], Greek: ["gre", "ell", "el"], Hebrew: ["heb", "he"],
};
export const UNKNOWN_TRACK = new Set(["und", "zxx", "mis", "mul", ""]);

/** Parse a stored JSON array of language codes. A malformed row counts as "no audio info", never an error. */
function parseLangs(raw: unknown): string[] {
  try {
    const v: unknown = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : [];
  } catch {
    return [];
  }
}

/**
 * The file has no audio track in the title's original language.
 * Only a definite answer is reported. Files with no audio info, an unrecognised original language, or
 * untagged tracks that could be the original are left alone: a quiet "unknown" beats a false finding.
 * Every candidate is then checked with ffprobe: if the file itself shows an original-language (or untagged)
 * track the arr missed, the finding is dropped. If ffprobe cannot read the file the finding stays, unconfirmed.
 */
export async function originalAudio(id: string, now: string, only: number | null = null): Promise<string> {
  const rows = db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, f.audio_langs, m.title, m.original_language
                           FROM files f JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
                           WHERE f.instance_id = ? AND (? IS NULL OR f.media_ext_id = ?)`).all(id, only, only);
  const candidates: { f: NewFinding; want: string[] }[] = [];
  let unknown = 0, ok = 0;
  for (const r of rows) {
    const want = LANG_CODES[String(r.original_language ?? "")];
    const tracks = parseLangs(r.audio_langs);
    const hasOriginal = !!want && tracks.some((t) => want.includes(t));
    if (hasOriginal) { ok++; continue; }
    if (!want || tracks.length === 0 || tracks.some((t) => UNKNOWN_TRACK.has(t))) { unknown++; continue; }
    const path = String(r.path);
    candidates.push({
      want,
      f: { subject: Number(r.ext_id), mediaExtId: Number(r.media_ext_id), location: String(r.title), path,
        reason: `Original language is ${String(r.original_language)}, but ${path.split("/").pop() ?? path} only has ${tracks.join(", ")} audio.` },
    });
  }

  const maps = listMaps();
  const keep: NewFinding[] = [];
  let confirmed = 0, cleared = 0, unconfirmed = 0;
  await pool(candidates, 4, async ({ f, want }) => {
    const local = f.path ? mapPath(f.path, maps) : null;
    const probe = local && f.path ? await probeFile(f.path, local) : null;
    if (!probe?.ok) { unconfirmed++; keep.push(f); return; }
    const langs = probe.result.audio.map((a) => a.lang);
    if (langs.some((l) => want.includes(l)) || langs.some((l) => UNKNOWN_TRACK.has(l)) || langs.length === 0) cleared++;
    else { confirmed++; keep.push(f); }
  });
  recordFindings(id, "original-audio", ruleSeverity("original-audio"), "No original-language audio", now, keep, only);
  return `${ok + candidates.length} files checked for original-language audio, ${keep.length} without it` +
    ` (${confirmed} confirmed by ffprobe, ${unconfirmed} not confirmed` + (cleared ? `, ${cleared} cleared: ffprobe found the audio the arr missed` : "") + `)` +
    (unknown ? `; ${unknown} unknown` : "");
}

/**
 * The arr could not read any video details from the file. ffprobe decides: a file it reads with a video stream was
 * only missing arr metadata (dropped); a file it cannot read stays flagged, with the ffprobe error in the reason.
 */
export async function unreadableMedia(id: string, now: string, only: number | null = null): Promise<string> {
  const rows = db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, f.size, m.title FROM files f
                           LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
                           WHERE f.instance_id = ? AND (f.video_codec IS NULL OR f.video_codec = '') AND COALESCE(f.size, 1) > 0
                             AND (? IS NULL OR f.media_ext_id = ?)`).all(id, only, only);
  const maps = listMaps();
  const out: NewFinding[] = [];
  let cleared = 0;
  await pool(rows, 4, async (r) => {
    const path = String(r.path), name = path.split("/").pop() ?? path;
    const base = { subject: Number(r.ext_id), mediaExtId: Number(r.media_ext_id), location: String(r.title ?? "Unknown title"), path };
    const local = mapPath(path, maps);
    const probe = local ? await probeFile(path, local) : null;
    if (probe?.ok && probe.result.video.length > 0) { cleared++; return; }
    out.push({ ...base, reason: probe?.ok ? `ffprobe finds no video stream in ${name}.`
      : probe ? `The arr could not read ${name}, and ffprobe could not either: ${probe.error}.`
      : `The arr could not read video details from ${name}. It could not be checked here (no path mapping).` });
  });
  recordFindings(id, "unreadable-media", ruleSeverity("unreadable-media"), "Arr cannot read the video", now, out, only);
  return `${out.length} unreadable` + (cleared ? ` (${cleared} cleared: ffprobe reads them fine)` : "");
}
