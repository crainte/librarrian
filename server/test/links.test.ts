import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sameEnds } from "../src/checks/links.ts";

const dir = mkdtempSync(join(tmpdir(), "librarrian-links-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const MIB = 1 << 20;
const make = (name: string, size: number, edit?: (b: Buffer) => void) => {
  const b = Buffer.alloc(size, 7);
  edit?.(b);
  const p = join(dir, name);
  writeFileSync(p, b);
  return p;
};

describe("sameEnds", () => {
  const size = 5 * MIB;
  const base = make("base.mkv", size);

  it("is true for identical files", async () => {
    assert.equal(await sameEnds(base, make("same.mkv", size), size), true);
  });
  it("is false when the start was edited, like a changed track flag", async () => {
    assert.equal(await sameEnds(base, make("head.mkv", size, (b) => { b[57] = 1; }), size), false);
  });
  it("is false when the end was edited", async () => {
    assert.equal(await sameEnds(base, make("tail.mkv", size, (b) => { b[size - 3] = 1; }), size), false);
  });
  it("compares small files in full", async () => {
    const small = 3000;
    assert.equal(await sameEnds(make("s1.mkv", small), make("s2.mkv", small, (b) => { b[1500] = 1; }), small), false);
    assert.equal(await sameEnds(make("s3.mkv", small), make("s4.mkv", small), small), true);
  });
});
