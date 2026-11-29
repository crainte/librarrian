import type { ProbeResult } from "@/lib/data";

/** Language names as the arrs report them, with the three-letter codes files use (both ISO 639-2 forms where they differ). */
const CODES: Record<string, string[]> = {
  english: ["eng"], japanese: ["jpn"], korean: ["kor"], chinese: ["zho", "chi", "cmn"], cantonese: ["yue"],
  french: ["fra", "fre"], german: ["deu", "ger"], spanish: ["spa"], italian: ["ita"], portuguese: ["por"],
  russian: ["rus"], hindi: ["hin"], thai: ["tha"], arabic: ["ara"], dutch: ["nld", "dut"], swedish: ["swe"],
  danish: ["dan"], norwegian: ["nor", "nob"], finnish: ["fin"], polish: ["pol"], turkish: ["tur"],
  indonesian: ["ind"], vietnamese: ["vie"], hebrew: ["heb"], greek: ["ell", "gre"], czech: ["ces", "cze"],
  hungarian: ["hun"], ukrainian: ["ukr"], tagalog: ["fil", "tgl"],
};

/** Is this track language code the language the arr calls `name`? Unknown names fall back to their first three letters. */
export function isLanguage(name: string | null | undefined, code: string): boolean {
  if (!name) return false;
  const n = name.trim().toLowerCase();
  const c = code.trim().toLowerCase();
  return (CODES[n] ?? [n.slice(0, 3)]).includes(c);
}

/** The track a player starts with: the first one flagged default, else the first one. */
export function defaultTrack(audio: ProbeResult["audio"]): ProbeResult["audio"][number] | null {
  return audio.find((a) => a.default) ?? audio[0] ?? null;
}
