import { test } from "node:test";
import assert from "node:assert/strict";
import { judge, seedVerdict } from "../src/audioflag.ts";
import type { ProbeAudio, ProbeResult } from "../src/probe.ts";

const track = (index: number, lang: string, def = false): ProbeAudio => ({ index, codec: "aac", lang, channels: 2, layout: null, title: null, default: def });
const file = (audio: ProbeAudio[], container = "matroska,webm"): ProbeResult => ({ container, durationSecs: 1, video: [], audio, subtitles: [] });
const JPN = ["jpn", "ja"];

test("already defaulting to the original language is fine", () => {
  assert.equal(judge(file([track(1, "jpn", true), track(2, "eng")]), JPN).kind, "fine");
});

test("the first track is the default when none is flagged", () => {
  assert.equal(judge(file([track(1, "jpn"), track(2, "eng")]), JPN).kind, "fine");
});

test("a dub flagged as default gets fixed towards the original track", () => {
  const v = judge(file([track(1, "eng"), track(2, "jpn", false)]), JPN);
  assert.equal(v.kind, "fix");
  if (v.kind === "fix") assert.equal(v.target, 1);
});

test("untagged audio is never judged", () => {
  assert.equal(judge(file([track(1, "und", true), track(2, "jpn")]), JPN).kind, "fine");
});

test("no original-language track means skip, not fix", () => {
  const v = judge(file([track(1, "eng", true), track(2, "ger")]), JPN);
  assert.equal(v.kind, "skip");
});

test("non-MKV files are skipped", () => {
  const v = judge(file([track(1, "eng", true), track(2, "jpn")], "mov,mp4,m4a"), JPN);
  assert.equal(v.kind, "skip");
});

test("only unseeded files may be edited", () => {
  assert.equal(seedVerdict("none", null), null);
  assert.equal(seedVerdict("copy", "t"), null);
  assert.match(seedVerdict("linked", "My Torrent") ?? "", /hardlinked to torrent "My Torrent"/);
  assert.match(seedVerdict("unknown", null) ?? "", /could not be checked/);
});
