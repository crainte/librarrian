import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.ts";
import { removeTorrents, torrentRemoveUnavailable, setTorrentRemoveEnabled } from "../src/torrentclean.ts";
import { saveRtorrentAudit } from "../src/rtorrent-audit.ts";

const keep = "b".repeat(40), drop = "a".repeat(40);
const v = (x: string) => `<value><string>${x}</string></value>`;
const i = (x: number) => `<value><i8>${x}</i8></value>`;
const row = (hash: string, label: string) => `<value><array><data>${v(hash)}${v("T " + hash[0])}${i(5000)}${i(1000)}${v(label)}${i(1)}${i(1000)}${i(1)}</data></array></value>`;

test("removal is off by default and only removes torrents that still match, never files", async () => {
  assert.match(torrentRemoveUnavailable() ?? "", /disabled, enable it in settings/);
  setTorrentRemoveEnabled(true);
  assert.equal(torrentRemoveUnavailable(), null);
  db.prepare("INSERT INTO instances (id, name, kind) VALUES ('rt-rm', 'Test', 'rtorrent')").run();
  saveRtorrentAudit("rt-rm", { enabled: true, rules: [{ id: "r", name: "Stale", enabled: true, root: { type: "group", mode: "all", children: [
    { type: "condition", field: "ratio", operator: "gte", value: 2 }, { type: "condition", field: "label", operator: "neq", value: "keep" }] } }] });
  const previous = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (_u, init) => {
    const body = String(init?.body);
    calls.push(body);
    if (body.includes("d.erase")) return new Response(`<?xml version="1.0"?><methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>`);
    return new Response(`<?xml version="1.0"?><methodResponse><params><param><value><array><data>${row(drop, "tv")}${row(keep, "keep")}</data></array></value></param></params></methodResponse>`);
  };
  try {
    const rows = [{ id: 1, path: drop, location: "Drop" }, { id: 2, path: keep, location: "Keep" }, { id: 3, path: null, location: "Old" }];
    const { lines, done } = await removeTorrents("rt-rm", { kind: "rtorrent", url: "http://localhost", apiKey: "" }, rows);
    assert.deepEqual(done.map((r) => r.id), [1]);
    assert.deepEqual(lines.map((l) => l.status), ["ok", "skipped", "skipped"]);
    const erases = calls.filter((c) => c.includes("d.erase"));
    assert.equal(erases.length, 1);
    assert.ok(erases[0].includes(drop.toUpperCase()));
    assert.ok(!calls.some((c) => /d\.delete|execute|unlink/i.test(c)));
  } finally { globalThis.fetch = previous; setTorrentRemoveEnabled(false); }
});
