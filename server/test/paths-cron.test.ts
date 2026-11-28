import { test } from "node:test";
import assert from "node:assert/strict";
import { mapPath } from "../src/paths.ts";
import { cronProblem } from "../src/scheduler.ts";

const maps = [
  { remote: "/shares", local: "/mnt/tower" },
  { remote: "/shares/anime", local: "/mnt/anime" },
];

test("mapPath uses the longest matching prefix", () => {
  assert.equal(mapPath("/shares/anime/Show/e1.mkv", maps), "/mnt/anime/Show/e1.mkv");
  assert.equal(mapPath("/shares/movies/M.mkv", maps), "/mnt/tower/movies/M.mkv");
});

test("mapPath does not match a sibling that merely shares a prefix", () => {
  assert.equal(mapPath("/shares-old/x.mkv", maps), null);
  assert.equal(mapPath("/elsewhere/x.mkv", maps), null);
});

test("mapPath maps the root itself", () => {
  assert.equal(mapPath("/shares", maps), "/mnt/tower");
});

test("cron: ordinary schedules are accepted", () => {
  assert.equal(cronProblem("0 3 * * *"), null);
  assert.equal(cronProblem("*/15 * * * *"), null);
});

test("cron: too frequent, malformed and wrong-length expressions are refused", () => {
  assert.match(cronProblem("* * * * *") ?? "", /more often than every 5 minutes/);
  assert.match(cronProblem("0 3 * *") ?? "", /five fields/);
  assert.match(cronProblem("99 3 * * *") ?? "", /Not a valid cron/);
});
