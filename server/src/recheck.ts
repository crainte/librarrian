import { db } from "./db.ts";
import type { Target } from "./arr.ts";
import { isAuditing } from "./audit.ts";
import { diskChecks } from "./checks/disk.ts";
import { missingForTitle } from "./checks/downloads.ts";
import { orphanFiles } from "./checks/orphans.ts";
import { originalAudio, unreadableMedia } from "./checks/library.ts";
import { refreshBazarrTitle, bazarrTarget } from "./subtitles.ts";
import { defaultAudio } from "./checks/defaultaudio.ts";
import { noSubtitles } from "./checks/subtitles.ts";
import { profileSubtitles } from "./checks/profile-subtitles.ts";
import { logEvent } from "./events.ts";
import { forgetReplacementCache } from "./replacements.ts";
import { ruleEnabled } from "./rules.ts";
import { isSyncing, resyncTitle, TitleGone } from "./sync.ts";

/** Rules a recheck re-evaluates. Orphans, hardlinks and queue problems need the whole library or the queue job. */
export const RECHECK_RULES = ["missing-file", "empty-file", "wrong-container", "original-audio", "unreadable-media", "no-subtitles", "profile-subtitles", "missing-media", "orphan-file", "default-audio"];

export interface RecheckResult { title: string; cleared: number; opened: number; stillOpen: number; summary: string }

export class Busy extends Error {}

// A title's findings: those tied to its id, plus unknown-video findings, which belong to its folder name instead.
const openFor = db.prepare(`SELECT check_id AS checkId, file_ext_id AS subject FROM findings WHERE instance_id = ? AND resolved_at IS NULL
  AND (media_ext_id = ? OR (media_ext_id IS NULL AND check_id = 'orphan-file' AND location = ?))`);
const pathOf = db.prepare("SELECT path FROM media WHERE instance_id = ? AND ext_id = ?");
const folderOf = (instanceId: string, mediaId: number): string | null => {
  const p = pathOf.get(instanceId, mediaId)?.path;
  return p ? String(p).replace(/\/+$/, "").split("/").pop() ?? null : null;
};
const titleOf = db.prepare("SELECT title FROM media WHERE instance_id = ? AND ext_id = ?");
const resolveAll = db.prepare("UPDATE findings SET resolved_at = ? WHERE instance_id = ? AND media_ext_id = ? AND resolved_at IS NULL");

const keyOf = (r: Record<string, unknown>) => `${String(r.checkId)}:${String(r.subject)}`;

/**
 * Re-read one series or movie from its arr and re-run the file rules for just that title.
 * Findings for any other title are never touched. If a sync or audit is running, it refuses (Busy): that run
 * is about to rewrite the same rows, and the caller can try again.
 */
export async function recheckTitle(instanceId: string, t: Target, mediaId: number): Promise<RecheckResult> {
  if (isSyncing(instanceId) || isAuditing(instanceId)) throw new Busy("A sync or audit is running on this instance. Try again when it finishes.");
  const folderBefore = folderOf(instanceId, mediaId);
  const before = new Set(openFor.all(instanceId, mediaId, folderBefore ?? "").map(keyOf));
  const now = new Date().toISOString();
  const errors: string[] = [];
  let name = String(titleOf.get(instanceId, mediaId)?.title ?? `#${mediaId}`);

  try {
    await resyncTitle(instanceId, t, mediaId);
    name = String(titleOf.get(instanceId, mediaId)?.title ?? name);
    const on = ruleEnabled;
    const disk = { missing: on("missing-file"), empty: on("empty-file"), container: on("wrong-container") };
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (e) { errors.push(`${label}: ${(e as Error).message}`); }
    };
    if (disk.missing || disk.empty || disk.container) await run("Disk checks", () => diskChecks(instanceId, now, disk, () => undefined, mediaId));
    if (on("original-audio")) await run("Original-language audio", () => originalAudio(instanceId, now, mediaId));
    if (on("default-audio")) await run("Default audio", () => defaultAudio(instanceId, now, mediaId));
    if (on("unreadable-media")) await run("Unreadable video", () => unreadableMedia(instanceId, now, mediaId));
    if ((on("no-subtitles") || on("profile-subtitles")) && bazarrTarget()) {
      await refreshBazarrTitle(t.kind, mediaId).catch(() => undefined);
    }
    if (on("no-subtitles")) await run("Subtitles", () => noSubtitles(instanceId, now, mediaId));
    if (on("profile-subtitles")) await run("Preferred subtitles", () => profileSubtitles(instanceId, now, mediaId));
    if (on("missing-media")) await run("Missing media", () => missingForTitle(instanceId, t, now, mediaId));
    const folder = folderOf(instanceId, mediaId);
    if (on("orphan-file") && folder) await run("Unknown videos", () => orphanFiles(instanceId, t.kind === "sonarr" ? "Sonarr" : "Radarr", now, folder));
  } catch (e) {
    if (!(e instanceof TitleGone)) throw e;
    // Deleted in the arr: nothing about it can still be wrong.
    db.prepare("DELETE FROM files WHERE instance_id = ? AND media_ext_id = ?").run(instanceId, mediaId);
    db.prepare("DELETE FROM media WHERE instance_id = ? AND ext_id = ?").run(instanceId, mediaId);
    resolveAll.run(now, instanceId, mediaId);
  }
  forgetReplacementCache();
  if (errors.length) throw new Error(errors.join(" | "));

  const after = new Set(openFor.all(instanceId, mediaId, folderOf(instanceId, mediaId) ?? folderBefore ?? "").map(keyOf));
  const cleared = [...before].filter((k) => !after.has(k)).length;
  const opened = [...after].filter((k) => !before.has(k)).length;
  const summary = `${name}: ` + (cleared || opened ? [cleared && `${cleared} cleared`, opened && `${opened} new`].filter(Boolean).join(", ") : "no change") + `, ${after.size} open`;
  return { title: name, cleared, opened, stillOpen: after.size, summary };
}

const instanceName = db.prepare("SELECT name FROM instances WHERE id = ?");

/** recheckTitle plus a History line. `trigger` says who asked: the button or an arr webhook. */
export async function recheckLogged(instanceId: string, t: Target, mediaId: number, trigger: "manual" | "webhook"): Promise<RecheckResult> {
  const inst = String(instanceName.get(instanceId)?.name ?? "");
  try {
    const r = await recheckTitle(instanceId, t, mediaId);
    logEvent("job", "Rechecked one title", { detail: r.summary, status: "ok", instance: inst, trigger });
    return r;
  } catch (e) {
    if (!(e instanceof Busy)) logEvent("job", "Recheck failed", { detail: `#${mediaId}: ${(e as Error).message}`, status: "failed", instance: inst, trigger });
    throw e;
  }
}

/**
 * Re-scan one library folder for unknown videos. For a folder no series or movie owns any more, so there is no
 * title to re-read: only the disk is looked at.
 */
export async function recheckFolder(instanceId: string, t: Target, folder: string): Promise<RecheckResult> {
  if (isSyncing(instanceId) || isAuditing(instanceId)) throw new Busy("A sync or audit is running on this instance. Try again when it finishes.");
  const key = (r: Record<string, unknown>) => String(r.subject);
  const open = db.prepare("SELECT file_ext_id AS subject FROM findings WHERE instance_id = ? AND check_id = 'orphan-file' AND location = ? AND resolved_at IS NULL");
  const before = new Set(open.all(instanceId, folder).map(key));
  await orphanFiles(instanceId, t.kind === "sonarr" ? "Sonarr" : "Radarr", new Date().toISOString(), folder);
  const after = new Set(open.all(instanceId, folder).map(key));
  const cleared = [...before].filter((k) => !after.has(k)).length;
  const opened = [...after].filter((k) => !before.has(k)).length;
  const summary = `${folder}: ` + (cleared || opened ? [cleared && `${cleared} cleared`, opened && `${opened} new`].filter(Boolean).join(", ") : "no change") + `, ${after.size} open`;
  logEvent("job", "Rechecked one folder", { detail: summary, status: "ok", instance: String(instanceName.get(instanceId)?.name ?? ""), trigger: "manual" });
  return { title: folder, cleared, opened, stillOpen: after.size, summary };
}
