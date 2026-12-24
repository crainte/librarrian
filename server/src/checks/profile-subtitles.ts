import { db } from "../db.ts";
import { pool } from "../arr.ts";
import { listMaps, mapPath } from "../paths.ts";
import { probeFile, type ProbeAudio, type ProbeSub } from "../probe.ts";
import { recordFindings, type NewFinding } from "../findings.ts";
import { ruleSeverity } from "../rules.ts";
import { LANG_CODES, UNKNOWN_TRACK } from "./library.ts";

export const LANGUAGES: Record<string, string> = { eng: "English", jpn: "Japanese", kor: "Korean", spa: "Spanish", fre: "French", ger: "German", ita: "Italian", por: "Portuguese" };
interface Subtitle { lang: string; forced: boolean }
const knownLanguages = new Set(Object.values(LANG_CODES).flat());
const unknownLanguage = (lang: string) => UNKNOWN_TRACK.has(lang) || !knownLanguages.has(lang);

/** Unknown external subtitles or untagged tracks cannot prove that the preferred language is absent. */
export function judgeProfileSubtitles(audio: ProbeAudio[], embedded: ProbeSub[], external: Subtitle[] | null, language: string): "ok" | "missing" | "unknown" {
  const codes = LANG_CODES[LANGUAGES[language] ?? ""];
  if (!codes) return "unknown";
  const defaults = audio.filter((a) => a.default);
  if (defaults.length > 1) return "unknown";
  const current = defaults[0] ?? audio[0];
  if (!current || unknownLanguage(current.lang)) return "unknown";
  if (codes.includes(current.lang)) return "ok";
  const subs = [...embedded, ...(external ?? [])].filter((s) => !s.forced);
  if (subs.some((s) => codes.includes(s.lang))) return "ok";
  if (external === null || subs.some((s) => unknownLanguage(s.lang))) return "unknown";
  return "missing";
}

function externalSubs(raw: unknown): Subtitle[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return null;
    const external: Subtitle[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || typeof item.embedded !== "boolean" || typeof item.lang !== "string" || typeof item.forced !== "boolean") return null;
      if (!item.embedded) external.push({ lang: item.lang.toLowerCase(), forced: item.forced });
    }
    return external;
  } catch { return null; }
}

export async function profileSubtitles(id: string, now: string, only: number | null = null): Promise<string> {
  const rows = db.prepare(`SELECT f.ext_id, f.media_ext_id, f.path, m.title, p.name AS profile_name, lp.language, b.subs
    FROM files f JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id
    JOIN language_profiles lp ON lp.instance_id = m.instance_id AND lp.profile_id = m.quality_profile_id
    JOIN quality_profiles p ON p.instance_id = lp.instance_id AND p.profile_id = lp.profile_id
    LEFT JOIN bazarr_files b ON b.path = f.path AND b.instance_id = (SELECT id FROM instances WHERE kind = 'bazarr' AND enabled = 1 ORDER BY created_at LIMIT 1)
    WHERE f.instance_id = ? AND (? IS NULL OR f.media_ext_id = ?)`).all(id, only, only);
  const maps = listMaps();
  const findings: NewFinding[] = [], unknown: number[] = [];
  await pool(rows, 4, async (r) => {
    const path = String(r.path), subject = Number(r.ext_id), local = mapPath(path, maps);
    const probe = local ? await probeFile(path, local) : null;
    if (!probe?.ok) { unknown.push(subject); return; }
    const ext = externalSubs(r.subs);
    const language = String(r.language);
    const verdict = judgeProfileSubtitles(probe.result.audio, probe.result.subtitles, ext, language);
    if (verdict === "unknown") { unknown.push(subject); return; }
    if (verdict === "missing") {
      const current = probe.result.audio.find((a) => a.default) ?? probe.result.audio[0];
      const subtitles = [...probe.result.subtitles, ...(ext ?? [])].map((s) => `${s.lang}${s.forced ? " (forced)" : ""}`);
      findings.push({ subject, mediaExtId: Number(r.media_ext_id), location: String(r.title), path,
        reason: `${String(r.profile_name)} expects ${LANGUAGES[language]} subtitles when default audio is not ${LANGUAGES[language]}. Default audio: ${current.lang}; subtitles: ${subtitles.join(", ") || "none"}.` });
    }
  });
  recordFindings(id, "profile-subtitles", ruleSeverity("profile-subtitles"), "Preferred subtitles missing", now, findings, only, null, unknown);
  return `${findings.length} without preferred subtitles; ${unknown.length} unknown`;
}
