import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeProfileSubtitles, profileSubtitles } from "../src/checks/profile-subtitles.ts";
import { db } from "../src/db.ts";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProbeAudio, ProbeSub } from "../src/probe.ts";

const audio = (lang: string, def = false): ProbeAudio => ({ index: 0, codec: "aac", lang, channels: 2, layout: null, title: null, default: def });
const sub = (lang: string, forced = false): ProbeSub => ({ index: 1, codec: "ass", lang, title: null, default: false, forced });

test("Japanese default needs English subtitles even with English audio", () => {
  assert.equal(judgeProfileSubtitles([audio("jpn", true), audio("eng")], [sub("jpn"), sub("jpn")], [], "eng"), "missing");
  assert.equal(judgeProfileSubtitles([audio("jpn", true), audio("eng")], [sub("eng")], [], "eng"), "ok");
});

test("English default needs no subtitles; first track is used when no default is marked", () => {
  assert.equal(judgeProfileSubtitles([audio("eng", true)], [], null, "eng"), "ok");
  assert.equal(judgeProfileSubtitles([audio("jpn"), audio("eng")], [], [], "eng"), "missing");
});

test("external subtitles count, forced subtitles alone do not", () => {
  assert.equal(judgeProfileSubtitles([audio("jpn")], [], [{lang: "en", forced: false}], "eng"), "ok");
  assert.equal(judgeProfileSubtitles([audio("jpn")], [sub("eng", true)], [], "eng"), "missing");
});

test("ambiguous metadata is unknown, not missing", () => {
  assert.equal(judgeProfileSubtitles([audio("und")], [], [], "eng"), "unknown");
  assert.equal(judgeProfileSubtitles([audio("jpn", true), audio("eng", true)], [], [], "eng"), "unknown");
  assert.equal(judgeProfileSubtitles([audio("jpn")], [sub("und")], [], "eng"), "unknown");
  assert.equal(judgeProfileSubtitles([audio("jpn")], [], null, "eng"), "unknown");
  assert.equal(judgeProfileSubtitles([audio("jpn")], [], [], "zzz"), "unknown");
});

test("audit preserves an open finding when evidence becomes unknown, then resolves it on English external subtitles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "librarrian-profile-test-"));
  try {
    const local = join(dir, "episode.mkv"), path = "/library/episode.mkv";
    writeFileSync(local, "fixture");
    const st = statSync(local);
    db.prepare("INSERT INTO instances (id, kind, name) VALUES (?, ?, ?)").run("test-arr", "sonarr", "Test");
    db.prepare("INSERT INTO instances (id, kind, name) VALUES (?, ?, ?)").run("test-bazarr", "bazarr", "Bazarr");
    db.prepare("INSERT INTO quality_profiles VALUES (?, ?, ?)").run("test-arr", 7, "Anime");
    db.prepare("INSERT INTO language_profiles VALUES (?, ?, ?)").run("test-arr", 7, "eng");
    db.prepare("INSERT INTO media (instance_id, ext_id, title, quality_profile_id) VALUES (?, ?, ?, ?)").run("test-arr", 1, "Example", 7);
    db.prepare("INSERT INTO files (instance_id, ext_id, media_ext_id, path) VALUES (?, ?, ?, ?)").run("test-arr", 2, 1, path);
    db.prepare("INSERT INTO path_maps (remote, local) VALUES (?, ?)").run("/library", dir);
    db.prepare("INSERT INTO file_probes VALUES (?, ?, ?, ?, ?)").run(path, st.size, Math.floor(st.mtimeMs), JSON.stringify({container: "matroska", durationSecs: 1, video: [], audio: [audio("jpn", true), audio("eng")], subtitles: [sub("jpn")]}), "2020-01-01");
    const bazarr = db.prepare("INSERT INTO bazarr_files (instance_id, path, monitored, subs, missing) VALUES (?, ?, 1, ?, '[]')");
    bazarr.run("test-bazarr", path, "[]");
    await profileSubtitles("test-arr", "2024-01-01T00:00:00.000Z");
    const finding = () => db.prepare("SELECT resolved_at FROM findings WHERE instance_id = ? AND check_id = ?").get("test-arr", "profile-subtitles");
    assert.equal(finding()?.resolved_at, null);
    db.prepare("DELETE FROM bazarr_files WHERE instance_id = ?").run("test-bazarr");
    await profileSubtitles("test-arr", "2024-01-02T00:00:00.000Z");
    assert.equal(finding()?.resolved_at, null);
    bazarr.run("test-bazarr", path, JSON.stringify([{lang: "eng", embedded: false, forced: false, hi: false}]));
    await profileSubtitles("test-arr", "2024-01-03T00:00:00.000Z");
    assert.equal(finding()?.resolved_at, "2024-01-03T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
