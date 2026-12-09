import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyQueue, releasedReason } from "../src/checks/downloads.ts";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

test("a healthy download is not a finding", () => {
  const r = classifyQueue([{ id: 1, status: "downloading", trackedDownloadState: "downloading", added: ago(HOUR), downloadId: "a" }], NOW);
  assert.equal(r.download.length, 0);
  assert.equal(r.imports.length, 0);
});

test("a failed download is high severity and names the cause", () => {
  const r = classifyQueue([{ id: 1, status: "failed", added: ago(HOUR), downloadId: "a", errorMessage: "disk full", series: { title: "Show" } }], NOW);
  assert.equal(r.download.length, 1);
  assert.equal(r.download[0].escalateTo, "high");
  assert.match(r.download[0].reason, /Download failed: disk full/);
  assert.equal(r.download[0].location, "Show");
});

test("a stalled warning is flagged, other warnings are not", () => {
  const stalled = classifyQueue([{ id: 1, status: "warning", added: ago(HOUR), downloadId: "a", errorMessage: "The download is stalled with no connections" }], NOW);
  assert.equal(stalled.download.length, 1);
  const other = classifyQueue([{ id: 2, status: "warning", added: ago(HOUR), downloadId: "b", errorMessage: "Some other warning" }], NOW);
  assert.equal(other.download.length, 0);
});

test("a slow download is only flagged after three days", () => {
  const rec = (age: number) => [{ id: 1, trackedDownloadState: "downloading", added: ago(age), downloadId: "a", size: 100, sizeleft: 25 }];
  assert.equal(classifyQueue(rec(2 * DAY), NOW).download.length, 0);
  const late = classifyQueue(rec(4 * DAY), NOW).download;
  assert.equal(late.length, 1);
  assert.match(late[0].reason, /4 days.*75% done/);
});

test("a blocked import waits an hour before it is a finding", () => {
  const rec = (age: number) => [{ id: 1, trackedDownloadState: "importBlocked", added: ago(age), downloadId: "a", statusMessages: [{ title: "Ep", messages: ["Series title mismatch"] }] }];
  assert.equal(classifyQueue(rec(30 * 60_000), NOW).imports.length, 0);
  const r = classifyQueue(rec(2 * HOUR), NOW).imports;
  assert.equal(r.length, 1);
  assert.equal(r[0].escalateTo, "high");
  assert.match(r[0].reason, /Series title mismatch/);
});

test("a season pack is one finding, however many episodes it covers", () => {
  const recs = [1, 2, 3].map((id) => ({ id, status: "failed", added: ago(HOUR), downloadId: "pack", series: { title: "Show" } }));
  const r = classifyQueue(recs, NOW);
  assert.equal(r.download.length, 1);
  assert.match(r.download[0].reason, /covers 3 items/);
});

test("queue findings link to the series or movie, not the episode", () => {
  const r = classifyQueue([{ id: 1, status: "failed", added: ago(HOUR), downloadId: "a", episodeId: 99, seriesId: 7 }], NOW);
  assert.equal(r.download[0].mediaExtId, 7);
});

const movie = (m: object) => ({ id: 1, title: "M", monitored: true, hasFile: false, isAvailable: true, ...m });

test("a movie is released once its digital date passed by the grace period", () => {
  assert.match(releasedReason(movie({ digitalRelease: ago(5 * DAY) }), NOW) ?? "", /digitally/);
  assert.equal(releasedReason(movie({ digitalRelease: ago(1 * DAY) }), NOW), null);
});

test("disc release counts too", () => {
  assert.match(releasedReason(movie({ physicalRelease: ago(10 * DAY) }), NOW) ?? "", /on disc/);
});

test("cinema-only films need a long run, and never count while a home date is pending", () => {
  assert.equal(releasedReason(movie({ inCinemas: ago(30 * DAY) }), NOW), null);
  assert.match(releasedReason(movie({ inCinemas: ago(200 * DAY) }), NOW) ?? "", /no home release date/);
  assert.equal(releasedReason(movie({ inCinemas: ago(200 * DAY), digitalRelease: new Date(NOW + 10 * DAY).toISOString() }), NOW), null);
});

test("a movie the arr still calls announced is not out, whatever its dates say", () => {
  // A release date that was moved: Radarr listed a past cinema date, then corrected it. The status is the arr's own word.
  assert.equal(releasedReason(movie({ status: "announced", inCinemas: ago(200 * DAY) }), NOW), null);
  assert.equal(releasedReason(movie({ status: "announced", digitalRelease: ago(30 * DAY) }), NOW), null);
});

test("a movie the arr calls released keeps the usual rules", () => {
  assert.match(releasedReason(movie({ status: "released", inCinemas: ago(200 * DAY) }), NOW) ?? "", /no home release date/);
  assert.match(releasedReason(movie({ status: "inCinemas", digitalRelease: ago(5 * DAY) }), NOW) ?? "", /digitally/);
});

test("a movie with no dates at all is not searched", () => {
  assert.equal(releasedReason(movie({}), NOW), null);
});
