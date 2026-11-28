import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { probeFile } from "../probe.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";

const list = (v: unknown): string[] => {
  try { const x: unknown = JSON.parse(String(v ?? "[]")); return Array.isArray(x) ? x.map(String) : []; } catch { return []; }
};
const subCount = (v: unknown): number => {
  try { const x: unknown = JSON.parse(String(v ?? "[]")); return Array.isArray(x) ? x.length : 0; } catch { return 0; }
};

const ENGLISH = new Set(["eng", "en"]);
const UNTAGGED = new Set(["und", "zxx", "mis", "mul", ""]);

/** English audio, or untagged audio on a title whose original language is English (so the untagged track is almost certainly English). */
const hearsEnglish = (audio: string[], originalLanguage: unknown): boolean =>
  audio.some((x) => ENGLISH.has(x)) || (originalLanguage === "English" && audio.length > 0 && audio.every((x) => UNTAGGED.has(x)));

/** One sentence on what Bazarr is doing about the file, so the finding says where to act. */
function bazarrState(listed: boolean, monitored: boolean, missing: string[]): string {
  if (!listed) return "Bazarr does not list it, so it will never look for any.";
  if (!monitored) return "Bazarr has it unmonitored, so it will not look for any.";
  if (missing.length > 0) return `Bazarr is still searching (wants ${missing.join(", ")}).`;
  return "Bazarr's language profile does not ask for any.";
}

/**
 * Files with no subtitles at all, embedded or external. It does not matter whether Bazarr is looking: a file
 * with no subtitles you can use is a problem until some turn up. Files with English audio are skipped, since
 * they need none. Every candidate is checked with ffprobe: embedded subtitles the arr missed clear the finding,
 * and its audio list settles files the arr gave no audio info for.
 */
export async function noSubtitles(id: string, now: string, only: number | null = null): Promise<string> {
  const known = (db.prepare("SELECT COUNT(*) AS n FROM bazarr_files").get() as { n: number }).n;
  if (known === 0) throw new Error("Bazarr has not been synced. Sync the Bazarr instance first.");

  const rows = db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, f.sub_langs, f.audio_langs, m.title, m.original_language,
        b.monitored AS bz_monitored, b.subs AS bz_subs, b.missing AS bz_missing
      FROM files f
      LEFT JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
      LEFT JOIN bazarr_files b ON b.path = f.path
      WHERE f.instance_id = ? AND (? IS NULL OR f.media_ext_id = ?)`).all(id, only, only);
  if (rows.length === 0 && only === null) throw new Error("No synced files. Sync the library first.");

  // Bazarr's own subtitle list is part of the evidence. If it lists almost none of these paths, the path styles
  // differ and external subtitles would look absent. Say so rather than flag everything.
  const listed = rows.filter((r) => r.bz_subs !== null).length;
  // Only for a whole library: a title that was just imported may not be in Bazarr yet.
  if (only === null && rows.length >= 20 && listed / rows.length < 0.5) {
    throw new Error(`Bazarr lists only ${listed} of ${rows.length} files here. Its paths may not match this arr's, so nothing was recorded.`);
  }

  const candidates: { f: NewFinding; arrAudio: string[]; state: string; original: unknown }[] = [];
  let withSubs = 0, englishAudio = 0;
  for (const r of rows) {
    if (list(r.sub_langs).length > 0 || subCount(r.bz_subs) > 0) { withSubs++; continue; }
    const audio = list(r.audio_langs).map((x) => x.toLowerCase());
    if (hearsEnglish(audio, r.original_language)) { englishAudio++; continue; }
    const path = String(r.path);
    const state = bazarrState(r.bz_subs !== null, Number(r.bz_monitored) === 1, list(r.bz_missing));
    candidates.push({
      arrAudio: audio, state, original: r.original_language,
      f: { subject: Number(r.ext_id), mediaExtId: Number(r.media_ext_id), location: String(r.title ?? "Unknown title"), path, reason: "" },
    });
  }

  const maps = listMaps();
  const keep: NewFinding[] = [];
  let confirmed = 0, cleared = 0, unconfirmed = 0, englishByProbe = 0;
  await pool(candidates, 4, async ({ f, arrAudio, state, original }) => {
    const local = f.path ? mapPath(f.path, maps) : null;
    const probe = local && f.path ? await probeFile(f.path, local) : null;
    const name = (f.path ?? "").split("/").pop() ?? "";
    let audio = arrAudio;
    if (probe?.ok) {
      if (probe.result.subtitles.length > 0) { cleared++; return; }
      audio = probe.result.audio.map((a) => a.lang);
      if (hearsEnglish(audio, original)) { englishByProbe++; return; }
      confirmed++;
    } else {
      unconfirmed++;
    }
    keep.push({ ...f, reason: `${name} has no subtitles${audio.length ? ` (audio: ${audio.join(", ")})` : ""}. ${state}` });
  });
  recordFindings(id, "no-subtitles", ruleSeverity("no-subtitles"), "No subtitles", now, keep, only);
  return `${keep.length} without subtitles (${confirmed} confirmed by ffprobe, ${unconfirmed} not confirmed` +
    (cleared ? `, ${cleared} cleared: ffprobe found embedded subtitles` : "") + `); ${englishAudio + englishByProbe} skipped for English audio`;
}
