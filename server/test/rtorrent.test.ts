import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeResponse, encodeCall, toTorrent } from "../src/rtorrent.ts";

const wrap = (v: string) => `<?xml version="1.0" encoding="UTF-8"?><methodResponse><params><param><value>${v}</value></param></params></methodResponse>`;

test("a string and an untyped value both decode", () => {
  assert.equal(decodeResponse(wrap("<string>0.16.29</string>")), "0.16.29");
  assert.equal(decodeResponse(wrap("plain")), "plain");
});

test("numbers, booleans and entities decode", () => {
  assert.deepEqual(decodeResponse(wrap("<array><data><value><i8>5368709120</i8></value><value><i4>-1</i4></value><value><boolean>1</boolean></value><value><string>A &amp; B &lt;x&gt;</string></value></data></array>")),
    [5368709120, -1, true, "A & B <x>"]);
});

test("empty strings and nested arrays (a multicall) decode", () => {
  const v = decodeResponse(wrap("<array><data><value><array><data><value><string>AB12</string></value><value><string></string></value><value><string/></value><value><i8>7</i8></value></data></array></value><value><array><data></data></array></value></data></array>"));
  assert.deepEqual(v, [["AB12", "", "", 7], []]);
});

test("a fault becomes an error with rTorrent's message", () => {
  const xml = `<?xml version="1.0"?><methodResponse><fault><value><struct><member><name>faultCode</name><value><i4>-506</i4></value></member><member><name>faultString</name><value><string>Method 'x' not defined</string></value></member></struct></value></fault></methodResponse>`;
  assert.throws(() => decodeResponse(xml), /Method 'x' not defined/);
});

test("something that is not XML-RPC is refused", () => {
  assert.throws(() => decodeResponse("<html>nope</html>"), /not XML-RPC/);
});

test("a call escapes its parameters", () => {
  assert.match(encodeCall("d.multicall2", ["", "main", "a<b"]), /<string>a&lt;b<\/string>/);
});

const row = (over: Record<number, unknown> = {}) => {
  const base: unknown[] = ["ABCDEF", "Show.S01", 1000, 1000, 2500, 4096, 1, 1, 0, "", "/downloads/tv/Show.S01", 1, "sonarr", 1700000000, 12, 0, 1];
  for (const [i, v] of Object.entries(over)) base[Number(i)] = v;
  return base as never[];
};

test("a seeding multi-file torrent maps to qBittorrent's shape", () => {
  const t = toTorrent(row(), 1700003600);
  assert.equal(t.hash, "abcdef");
  assert.equal(t.save_path, "/downloads/tv");   // the torrent's own folder is not part of the save path
  assert.equal(t.multi, true);
  assert.equal(t.ratio, 2.5);
  assert.equal(t.progress, 1);
  assert.equal(t.seeding_time, 3600);
  assert.equal(t.tags, "private");
  assert.equal(t.category, "sonarr");
  assert.equal(t.state, "stalledUP");
});

test("a single-file torrent keeps its directory as the save path", () => {
  const t = toTorrent(row({ 10: "/downloads/movies/", 11: 0 }), 1700003600);
  assert.equal(t.save_path, "/downloads/movies");
  assert.equal(t.multi, false);
});

test("downloading, stopped, hashing and errored states", () => {
  assert.equal(toTorrent(row({ 7: 0, 3: 400 }), 0).state, "forcedDL");
  assert.equal(toTorrent(row({ 7: 0, 6: 0, 3: 400 }), 0).state, "pausedDL");
  assert.equal(toTorrent(row({ 6: 0 }), 0).state, "pausedUP");
  assert.equal(toTorrent(row({ 8: 1 }), 0).state, "checkingUP");
  assert.equal(toTorrent(row({ 7: 0, 6: 0, 9: "Tracker: unregistered" }), 0).state, "error");
});

test("an unfinished torrent has no seeding time and zero-size does not divide by zero", () => {
  const t = toTorrent(row({ 13: 0, 2: 0, 3: 0, 7: 0 }), 1700003600);
  assert.equal(t.seeding_time, 0);
  assert.equal(t.progress, 0);
});
