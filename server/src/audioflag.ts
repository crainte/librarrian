import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { db } from "./db.ts";
import { live } from "./live.ts";
import { listMaps, mapPath } from "./paths.ts";
import { probeFile, type ProbeAudio, type ProbeResult } from "./probe.ts";
import { LANG_CODES, UNKNOWN_TRACK } from "./checks/library.ts";
import { effectiveDefault, seedState } from "./checks/defaultaudio.ts";

/** One run changes at most this many files. */
export const MAX_AUDIO_FLAG = 25;

const SETTING = "features.defaultaudio";
export const audioFlagEnabled = (): boolean => db.prepare("SELECT value FROM settings WHERE key = ?").get(SETTING)?.value === "1";
export const setAudioFlagEnabled = (on: boolean): void => {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(SETTING, on ? "1" : "0");
};
export const audioFlagUnavailable = (): string | null => (audioFlagEnabled() ? null : "This feature is disabled, enable it in settings");

export interface AudioRow { id: number; subject: number; mediaId: number; path: string | null; reason: string }
export interface AudioLine { status: "ok" | "failed" | "skipped"; text: string }

const NAME_OF = new Map<string, string>();
for (const [name, codes] of Object.entries(LANG_CODES)) for (const c of codes) NAME_OF.set(c, name);
const nameOf = (code: string) => NAME_OF.get(code) ?? code;
const base = (p: string) => p.split("/").pop() ?? p;

type Verdict =
  | { kind: "fix"; target: number; from: ProbeAudio; to: ProbeAudio }   // target = 0-based audio ordinal to make default
  | { kind: "fine" }
  | { kind: "skip"; why: string };

/** Pure: what would make this file's default audio the original language, or why it cannot be done. */
export function judge(result: ProbeResult, want: string[]): Verdict {
  const audio = result.audio;
  const cur = effectiveDefault(audio);
  if (!cur || UNKNOWN_TRACK.has(cur.lang) || want.includes(cur.lang)) return { kind: "fine" };
  const target = audio.findIndex((a) => want.includes(a.lang));
  if (target < 0) return { kind: "skip", why: "it has no original-language audio track." };
  if (!result.container.includes("matroska")) return { kind: "skip", why: "it is not an MKV, so the flag cannot be changed without rebuilding the file." };
  return { kind: "fix", target, from: cur, to: audio[target] };
}

/** Pure: only a file no torrent shares may be edited in place. Anything unclear stays as it is. */
export function seedVerdict(state: string, torrent: string | null): string | null {
  if (state === "none" || state === "copy") return null;
  if (state === "linked") return `it is hardlinked to torrent "${torrent}", so changing it would change the seeded file.`;
  return "whether it is seeded could not be checked.";
}

const wantOf = db.prepare("SELECT m.original_language ol, f.path FROM files f JOIN media m ON m.instance_id = f.instance_id AND m.ext_id = f.media_ext_id WHERE f.instance_id = ? AND f.ext_id = ?");
const cachedProbe = db.prepare("SELECT result FROM file_probes WHERE path = ?");

/** What the fix would do to each file, from stored data only (no disk access). The same checks run again for real at fix time. */
export function previewAudioFix(instanceId: string, rows: AudioRow[]): { items: string[]; eligible: number; summary: string } {
  const lines: { ok: boolean; text: string }[] = [];
  const why = new Map<string, number>();
  for (const r of rows) {
    const label = base(r.path ?? r.reason);
    const skip = (w: string) => { lines.push({ ok: false, text: `${label}: skipped, ${w}` }); why.set(w, (why.get(w) ?? 0) + 1); };
    const meta = wantOf.get(instanceId, r.subject);
    const want = LANG_CODES[String(meta?.ol ?? "")];
    const row = r.path ? cachedProbe.get(r.path) : null;
    if (!want || !row) { skip("it has not been read with ffprobe yet."); continue; }
    const v = judge(JSON.parse(String(row.result)) as ProbeResult, want);
    if (v.kind === "fine") { lines.push({ ok: false, text: `${label}: already starts in the right language.` }); continue; }
    if (v.kind === "skip") { skip(v.why); continue; }
    const s = seedState(instanceId, r.subject);
    const blocked = seedVerdict(s.state, s.torrent);
    if (blocked) { skip(blocked); continue; }
    lines.push({ ok: true, text: `${label}: ${nameOf(v.from.lang)} → ${nameOf(v.to.lang)} (track ${v.target + 1}) becomes the default` });
  }
  lines.sort((a, b) => Number(b.ok) - Number(a.ok));
  const eligible = lines.filter((l) => l.ok).length;
  return { items: lines.map((l) => l.text), eligible, summary: [...why].map(([w, n]) => `${n} ×  ${w.replace(/\.$/, "")}`).join("; ") };
}

const edit = (file: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    execFile("mkvpropedit", [file, ...args], { timeout: 120_000 }, (err, stdout, stderr) => {
      if (!err) return resolve();
      const e = err as NodeJS.ErrnoException;
      reject(new Error(e.code === "ENOENT" ? "mkvpropedit is not installed in this container" : (stderr || stdout || e.message).trim().split("\n")[0]));
    });
  });

const logChange = db.prepare("INSERT INTO flag_changes (at, instance_id, path, before, after) VALUES (?,?,?,?,?)");

/**
 * Make each file's default audio track the title's original language, by changing track flags only (mkvpropedit:
 * no re-encode, no remux). Every file is judged again from a fresh read; anything shared with a torrent, not an MKV,
 * or not writable is skipped with the reason. The result is read back with ffprobe, and the old flags are kept.
 */
export async function setDefaultAudio(instanceId: string, rows: AudioRow[]): Promise<{ lines: AudioLine[]; done: AudioRow[] }> {
  const maps = listMaps();
  const lines = live<AudioLine>(), done: AudioRow[] = [];
  for (const r of rows) {
    const label = base(r.path ?? r.reason);
    try {
      const want = LANG_CODES[String(wantOf.get(instanceId, r.subject)?.ol ?? "")];
      const local = r.path ? mapPath(r.path, maps) : null;
      if (!want || !r.path || !local) { lines.push({ status: "skipped", text: `${label}: no readable path or original language.` }); continue; }
      const p = await probeFile(r.path, local);
      if (!p.ok) { lines.push({ status: "failed", text: `${label}: ffprobe could not read it (${p.error}).` }); continue; }
      const v = judge(p.result, want);
      if (v.kind === "fine") { lines.push({ status: "ok", text: `${label}: already starts in the right language.` }); done.push(r); continue; }
      if (v.kind === "skip") { lines.push({ status: "skipped", text: `${label}: ${v.why}` }); continue; }
      const s = seedState(instanceId, r.subject);
      const blocked = seedVerdict(s.state, s.torrent);
      if (blocked) { lines.push({ status: "skipped", text: `${label}: ${blocked}` }); continue; }
      try { await access(local, constants.W_OK); } catch { lines.push({ status: "skipped", text: `${label}: this server cannot write to the file (read-only mount or permissions).` }); continue; }

      const before = p.result.audio.map((a, i) => ({ track: i + 1, default: a.default }));
      const args = p.result.audio.flatMap((_, i) => ["--edit", `track:a${i + 1}`, "--set", `flag-default=${i === v.target ? 1 : 0}`]);
      await edit(local, args);

      const after = await probeFile(r.path, local);                 // size or mtime changed, so this reads the file again
      const now = after.ok ? effectiveDefault(after.result.audio) : null;
      if (!after.ok || !now || !want.includes(now.lang) || after.result.audio.filter((a) => a.default).length !== 1) {
        lines.push({ status: "failed", text: `${label}: the flag was written but ffprobe does not show the expected result. Check the file by hand.` });
        continue;
      }
      logChange.run(new Date().toISOString(), instanceId, r.path, JSON.stringify(before), JSON.stringify(after.result.audio.map((a, i) => ({ track: i + 1, default: a.default }))));
      done.push(r);
      lines.push({ status: "ok", text: `${label}: now starts in ${nameOf(now.lang)} (was ${nameOf(v.from.lang)}).` });
    } catch (e) {
      lines.push({ status: "failed", text: `${label}: ${(e as Error).message}` });
    }
  }
  return { lines, done };
}
