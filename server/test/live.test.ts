import assert from "node:assert/strict";
import { test } from "node:test";
import { live, withLive } from "../src/live.ts";

type L = { status: "ok" | "failed" | "skipped"; text: string };

test("lines pushed inside a run are reported as they happen, and still kept", async () => {
  const seen: string[] = [];
  const lines = live<L>();
  await withLive((l) => seen.push(`${l.status}:${l.text}`), async () => {
    lines.push({ status: "ok", text: "a" });
    lines.push({ status: "failed", text: "b" }, { status: "skipped", text: "c" });
  });
  assert.deepEqual(seen, ["ok:a", "failed:b", "skipped:c"]);
  assert.equal(lines.length, 3);
});

test("lines pushed outside a run are kept and reported to nobody", () => {
  const lines = live<L>();
  lines.push({ status: "ok", text: "quiet" });
  assert.equal(lines.length, 1);
});

test("concurrent work reports to its own run only", async () => {
  const a: string[] = [], b: string[] = [];
  const work = (name: string, out: string[]) => withLive((l) => out.push(l.text), async () => {
    const lines = live<L>();
    await new Promise((r) => setTimeout(r, name === "a" ? 10 : 1));
    lines.push({ status: "ok", text: name });
  });
  await Promise.all([work("a", a), work("b", b)]);
  assert.deepEqual(a, ["a"]);
  assert.deepEqual(b, ["b"]);
});
