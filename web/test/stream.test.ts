import { describe, expect, it } from "vitest";
import { readFixStream, type FixLine } from "../src/lib/data";

/** A response body that delivers the given chunks one at a time. */
const body = (...chunks: string[]) => new ReadableStream<Uint8Array>({
  start(c) { const e = new TextEncoder(); for (const x of chunks) c.enqueue(e.encode(x)); c.close(); },
});
const ok = { ok: true, summary: "done", lines: [], remaining: 0 };

describe("readFixStream", () => {
  it("reports each line as it arrives, then returns the result", async () => {
    const seen: FixLine[] = [];
    const r = await readFixStream(body('{"line":{"status":"cmd","text":"go"}}\n', '{"line":{"status":"ok","text":"a"}}\n', `{"result":${JSON.stringify(ok)}}\n`), (l) => seen.push(l));
    expect(seen.map((l) => l.text)).toEqual(["go", "a"]);
    expect(r.remaining).toBe(0);
  });
  it("copes with a line split across chunks", async () => {
    const seen: FixLine[] = [];
    await readFixStream(body('{"line":{"status":"ok","te', 'xt":"whole"}}\n{"res', `ult":${JSON.stringify(ok)}}\n`), (l) => seen.push(l));
    expect(seen).toEqual([{ status: "ok", text: "whole" }]);
  });
  it("throws the server's error", async () => {
    await expect(readFixStream(body('{"error":"This group changed"}\n'), () => {})).rejects.toThrow("This group changed");
  });
  it("throws when the stream ends without a result", async () => {
    await expect(readFixStream(body('{"line":{"status":"ok","text":"a"}}\n'), () => {})).rejects.toThrow("closed before");
  });
});
