import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.ts";
import { auditRtorrent, configOf, evaluateRule, listRtorrentAudits, saveRtorrentAudit, selectCleanup, validAuditConfig, type AuditConfig, type Condition, type Group } from "../src/rtorrent-audit.ts";
import { rtorrentTrackerHosts, toCleanupTorrent, type CleanupTorrent } from "../src/rtorrent.ts";

const cond = (field: Condition["field"], operator: Condition["operator"], value: string | number): Condition => ({ type: "condition", field, operator, value });
const group = (mode: Group["mode"], ...children: Group["children"]): Group => ({ type: "group", mode, children });
const config: AuditConfig = { enabled: true, rules: [{ id: "one", name: "Example rule", enabled: true, root: group("all", cond("ratio", "gte", 2), cond("ageDays", "gte", 7), cond("label", "eq", "TV shows")) }] };
const now = 2_000_000;
const hash = "a".repeat(40);
const torrent = (patch: Partial<CleanupTorrent> = {}): CleanupTorrent => ({ hash, name: "Example", ratio: 2, finishedAt: now - 7 * 86400, label: "TV shows", complete: true, sizeBytes: 3 * 1073741824, active: true, trackers: { hosts: ["tracker.example"], complete: true }, ...patch });

test("rTorrent cleanup fields decode Cascade labels and preserve unknown fields", () => {
  const row = toCleanupTorrent([hash.toUpperCase(), "Example", 2000, now - 7 * 86400, "TV%20shows", 1, 3 * 1073741824, 1]);
  assert.deepEqual(row, torrent({ trackers: null }));
  assert.equal(toCleanupTorrent([hash, "Example", 2000, 1, "bad%xx", 1]).label, null);
  assert.equal(toCleanupTorrent([hash, "Example", "bad", 0, "", 1]).ratio, null);
});

test("nested AND/OR, numeric thresholds, state, size, labels and independent rules", () => {
  const complex = group("all", group("any", cond("ratio", "gte", 10), group("all", cond("ageDays", "gte", 7), cond("sizeGiB", "lte", 4))), cond("state", "eq", "active"), cond("label", "neq", "keep"));
  assert.equal(evaluateRule(complex, torrent(), now), true);
  assert.equal(evaluateRule(complex, torrent({ active: false }), now), false);
  const c: AuditConfig = { enabled: true, rules: [{ id: "one", name: "First", enabled: true, root: complex }, { id: "two", name: "Second", enabled: true, root: group("all", cond("ratio", "gte", 2)) }] };
  assert.deepEqual(selectCleanup([torrent(), torrent({ complete: false })], c, now).items[0].matchedRules, ["First", "Second"]);
});

test("three-valued logic never treats missing data as a match", () => {
  const noRatio = torrent({ratio: null});
  assert.equal(evaluateRule(group("any", cond("ratio", "gte", 2), cond("label", "eq", "TV shows")), noRatio, now), true);
  assert.equal(evaluateRule(group("all", cond("ratio", "gte", 2), cond("label", "eq", "different")), noRatio, now), false);
  assert.equal(evaluateRule(group("all", cond("ratio", "gte", 2), cond("label", "eq", "TV shows")), noRatio, now), null);
  assert.equal(selectCleanup([noRatio, torrent({complete: false})], config, now).unknown, 1);
  assert.equal(evaluateRule(cond("ageDays", "gte", 0), torrent({finishedAt: now + 1}), now), null);
});

test("tracker predicates require trustworthy complete host information for negative matches", () => {
  assert.equal(evaluateRule(cond("tracker", "eq", "TRACKER.EXAMPLE"), torrent(), now), true);
  assert.equal(evaluateRule(cond("tracker", "neq", "other.example"), torrent({trackers: {hosts: ["tracker.example"], complete: false}}), now), null);
  assert.equal(evaluateRule(cond("tracker", "eq", "tracker.example"), torrent({trackers: {hosts: ["tracker.example"], complete: false}}), now), true);
});

test("legacy settings migrate to the same AND and exclusion semantics", () => {
  const old = configOf(JSON.stringify({ enabled: true, minRatio: 2, minAgeDays: 7, includeLabel: "TV shows", excludeLabels: "keep, protected" }));
  assert.equal(old.enabled, true);
  assert.equal(selectCleanup([torrent()], old, now).items.length, 1);
  assert.equal(selectCleanup([torrent({label: "keep"})], old, now).items.length, 0);
  assert.equal(selectCleanup([torrent({ratio: 1})], old, now).items.length, 0);
});

test("config validation rejects empty groups, bad operators and tracker URLs", () => {
  assert.equal(validAuditConfig(config), true);
  const wrap = (root: Group) => ({enabled: true, rules: [{id:"a",name:"rule",enabled:true,root}]});
  assert.equal(validAuditConfig(wrap(group("all"))), false);
  assert.equal(validAuditConfig(wrap(group("all", cond("ratio", "eq", 2)))), false);
  assert.equal(validAuditConfig(wrap(group("all", cond("tracker", "eq", "https://user:pass@tracker/secret")))), false);
  let nested = group("all", cond("ratio", "gte", 1));
  for (let i = 1; i < 64; i++) nested = group("all", nested);
  assert.equal(validAuditConfig(wrap(nested)), true);
  assert.equal(validAuditConfig(wrap(group("all", nested))), false);
});

test("tracker URLs are reduced to hostnames and malformed URLs stay unknown", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(`<?xml version="1.0"?><methodResponse><params><param><value><array><data><value><array><data><value><string>https://user:pass@Tracker.Example/secret?passkey=secret</string></value></data></array></value><value><array><data><value><string>bad</string></value></data></array></value></data></array></value></param></params></methodResponse>`);
  try { assert.deepEqual(await rtorrentTrackerHosts({kind:"rtorrent",url:"http://localhost",apiKey:""}, hash), {hosts:["tracker.example"], complete:false}); }
  finally { globalThis.fetch = previous; }
});

test("audit is opt-in, read-only, persists results and clears them when settings change", async () => {
  db.prepare("INSERT INTO instances (id, name, kind) VALUES ('rt-audit', 'Test', 'rtorrent')").run();
  assert.equal(listRtorrentAudits().find((i) => i.instanceId === "rt-audit")?.enabled, false);
  saveRtorrentAudit("rt-audit", config);
  const previous = globalThis.fetch;
  let body = "";
  globalThis.fetch = async (_input, init) => {
    body = String(init?.body);
    const v = (x: string) => `<value><string>${x}</string></value>`;
    const i = (x: number) => `<value><i8>${x}</i8></value>`;
    const row = [v(hash), v("Example"), i(2000), i(Math.floor(Date.now() / 1000) - 8 * 86400), v("TV%20shows"), i(1), i(1000), i(1)].join("");
    return new Response(`<?xml version="1.0"?><methodResponse><params><param><value><array><data><value><array><data>${row}</data></array></value></data></array></value></param></params></methodResponse>`);
  };
  try {
    assert.match(await auditRtorrent("rt-audit", { kind: "rtorrent", url: "http://localhost", apiKey: "" }) ?? "", /1 matching torrents/);
    assert.match(body, /<methodName>d.multicall2<\/methodName>/);
    assert.equal(listRtorrentAudits().find((i) => i.instanceId === "rt-audit")?.items.length, 1);
    saveRtorrentAudit("rt-audit", { ...config, enabled: false });
    const after = listRtorrentAudits().find((i) => i.instanceId === "rt-audit");
    assert.equal(after?.lastRun, null); assert.equal(after?.items.length, 0);
  } finally { globalThis.fetch = previous; }
});
