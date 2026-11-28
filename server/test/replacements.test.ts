import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/replacements.ts";

const START = "2026-03-10T10:00:00Z";
const at = (min: number) => new Date(Date.parse(START) + min * 60_000).toISOString();
const MIN = 60_000;
const NOW = Date.parse(START);

test("just after the search it is still searching", () => {
  assert.equal(classify(START, NOW + 5 * MIN, [], [], "Sonarr").state, "searching");
});

test("after the grace period with nothing grabbed it says so", () => {
  assert.equal(classify(START, NOW + 30 * MIN, [], [], "Sonarr").state, "nothing");
});

test("an import after the search wins", () => {
  const s = classify(START, NOW + 60 * MIN, [], [
    { id: 1, eventType: "grabbed", date: at(2), downloadId: "d", sourceTitle: "Rel", data: { indexer: "Nyaa" } },
    { id: 2, eventType: "downloadFolderImported", date: at(10), downloadId: "d", sourceTitle: "Rel" },
  ], "Sonarr");
  assert.equal(s.state, "imported");
  assert.equal(s.indexer, "Nyaa");
});

test("history from before the search is ignored", () => {
  const s = classify(START, NOW + 60 * MIN, [], [{ id: 1, eventType: "downloadFolderImported", date: at(-120) }], "Sonarr");
  assert.equal(s.state, "nothing");
});

test("Librarrian's own blocklist step is not a failure", () => {
  const s = classify(START, NOW + 60 * MIN, [], [{ id: 1, eventType: "downloadFailed", date: at(1), data: { message: "Manually marked as failed" } }], "Sonarr");
  assert.equal(s.state, "nothing");
});

test("a real failed download is reported", () => {
  const s = classify(START, NOW + 60 * MIN, [], [{ id: 1, eventType: "downloadFailed", date: at(5), data: { message: "bad nzb" } }], "Sonarr");
  assert.equal(s.state, "failed");
  assert.match(s.text, /bad nzb/);
});

test("a queued download shows progress", () => {
  const s = classify(START, NOW + 60 * MIN, [{ id: 1, status: "downloading", trackedDownloadState: "downloading", size: 200, sizeleft: 50, added: at(3) }], [], "Sonarr");
  assert.equal(s.state, "downloading");
  assert.equal(s.progress, 0.75);
});

test("a blocked import is reported with its reason", () => {
  const s = classify(START, NOW + 60 * MIN, [{ id: 1, trackedDownloadState: "importBlocked", added: at(3), statusMessages: [{ title: "x", messages: ["No match"] }] }], [], "Radarr");
  assert.equal(s.state, "blocked");
  assert.match(s.text, /Radarr cannot import it: x · No match/);
});

test("a grab that vanished from the queue is called out", () => {
  const s = classify(START, NOW + 60 * MIN, [], [{ id: 1, eventType: "grabbed", date: at(4), downloadId: "d" }], "Sonarr");
  assert.equal(s.state, "grabbed");
});
