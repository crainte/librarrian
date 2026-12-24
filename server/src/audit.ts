import { db } from "./db.ts";
import { ruleEnabled } from "./rules.ts";
import { type Target } from "./arr.ts";
import { diskChecks } from "./checks/disk.ts";
import { hardlinkChecks } from "./checks/links.ts";
import { originalAudio, unreadableMedia } from "./checks/library.ts";
import { defaultAudio } from "./checks/defaultaudio.ts";
import { noSubtitles } from "./checks/subtitles.ts";
import { profileSubtitles } from "./checks/profile-subtitles.ts";
import { orphanFiles } from "./checks/orphans.ts";
import { arrChecks } from "./checks/downloads.ts";

const running = new Set<string>();
export const isAuditing = (id: string) => running.has(id);

// One fixed statement per column, so no SQL text is ever built from a variable.
const UPDATES: Record<string, string> = {
  status: "UPDATE audit_state SET status = ? WHERE instance_id = ?",
  done: "UPDATE audit_state SET done = ? WHERE instance_id = ?",
  total: "UPDATE audit_state SET total = ? WHERE instance_id = ?",
  skipped: "UPDATE audit_state SET skipped = ? WHERE instance_id = ?",
  started_at: "UPDATE audit_state SET started_at = ? WHERE instance_id = ?",
  finished_at: "UPDATE audit_state SET finished_at = ? WHERE instance_id = ?",
  error: "UPDATE audit_state SET error = ? WHERE instance_id = ?",
};

const setState = (id: string, patch: Record<string, string | number | null>) => {
  db.prepare("INSERT OR IGNORE INTO audit_state (instance_id) VALUES (?)").run(id);
  for (const [col, val] of Object.entries(patch)) {
    const sql = UPDATES[col];
    if (!sql) throw new Error(`Unknown audit_state column: ${col}`);
    db.prepare(sql).run(val, id);
  }
};

/** Run one named check. A check that throws is reported, but never stops the others or resolves anything. */
type StepResult = string | string[];

async function step(name: string, fn: () => StepResult | Promise<StepResult>, parts: string[], errors: string[]) {
  try {
    const r = await fn();
    parts.push(...(Array.isArray(r) ? r : [r]));
  } catch (e) {
    errors.push(`${name}: ${(e as Error).message}`);
  }
}

/**
 * Runs every enabled rule against one instance. Resolves to a one-line summary.
 * If any check fails, the others still record their findings and the audit ends as failed with the reasons.
 */
export async function auditInstance(id: string, t: Target): Promise<string | null> {
  if (running.has(id)) return null;
  running.add(id);
  setState(id, { status: "running", done: 0, total: 0, skipped: 0, started_at: new Date().toISOString(), finished_at: null, error: null });
  const now = new Date().toISOString();
  const parts: string[] = [], errors: string[] = [];
  try {
    const on = (r: string) => ruleEnabled(r);
    const disk = { missing: on("missing-file"), empty: on("empty-file"), container: on("wrong-container") };
    if (disk.missing || disk.empty || disk.container) {
      await step("Disk checks", () => diskChecks(id, now, disk, (done, total, skipped) => setState(id, { done, total, skipped })), parts, errors);
    }
    if (on("not-hardlinked")) await step("Hardlinks", () => hardlinkChecks(id, now), parts, errors);
    if (on("original-audio")) await step("Original-language audio", () => originalAudio(id, now), parts, errors);
    if (on("default-audio")) await step("Default audio", () => defaultAudio(id, now), parts, errors);
    if (on("unreadable-media")) await step("Unreadable video", () => unreadableMedia(id, now), parts, errors);
    if (on("no-subtitles")) await step("Subtitles", () => noSubtitles(id, now), parts, errors);
    if (on("profile-subtitles")) await step("Preferred subtitles", () => profileSubtitles(id, now), parts, errors);
    if (on("orphan-file")) await step("Unknown videos", () => orphanFiles(id, t.kind === "sonarr" ? "Sonarr" : "Radarr", now), parts, errors);
    const api = { download: on("download-stuck"), imports: on("import-stuck"), missing: on("missing-media") };
    if (api.download || api.imports || api.missing) await step("Downloads", () => arrChecks(id, t, now, api), parts, errors);

    const summary = parts.length ? parts.join("; ") : "No rules are enabled";
    const finished = new Date().toISOString();
    if (errors.length) {
      setState(id, { status: "failed", error: errors.join(" | "), finished_at: finished });
      throw new Error(errors.join(" | "));
    }
    setState(id, { status: "ok", finished_at: finished });
    return summary;
  } finally {
    running.delete(id);
  }
}

