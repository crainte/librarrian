import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ago, duration } from "../src/lib/api";
import { stageOf } from "../src/lib/medal";
import { parts } from "../src/lib/text";

describe("parts", () => {
  it("splits at semicolons and pipes", () => {
    expect(parts("a; b | c")).toEqual(["a", "b", "c"]);
  });
  it("keeps brackets together", () => {
    expect(parts("7 stored twice (560 skipped; 16 ambiguous); next")).toEqual(["7 stored twice (560 skipped; 16 ambiguous)", "next"]);
  });
  it("splits at newlines and drops empties", () => {
    expect(parts("one\n\ntwo;  ")).toEqual(["one", "two"]);
  });
  it("leaves a single line alone", () => {
    expect(parts("just this")).toEqual(["just this"]);
  });
});

describe("ago", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  const before = (ms: number) => new Date(Date.now() - ms).toISOString();

  it("handles missing values", () => {
    expect(ago(null)).toBe("never");
    expect(ago(undefined)).toBe("never");
  });
  it("uses the right unit", () => {
    expect(ago(before(10_000))).toBe("just now");
    expect(ago(before(5 * 60_000))).toBe("5 min ago");
    expect(ago(before(3 * 3_600_000))).toBe("3 h ago");
    expect(ago(before(2 * 86_400_000))).toBe("2 d ago");
  });
});

describe("duration", () => {
  it("formats seconds and minutes", () => {
    expect(duration("2026-03-10T12:00:00Z", "2026-03-10T12:00:42Z")).toBe("42s");
    expect(duration("2026-03-10T12:00:00Z", "2026-03-10T12:02:05Z")).toBe("2m 5s");
  });
  it("is empty without a start and never negative", () => {
    expect(duration(null)).toBe("");
    expect(duration("2026-03-10T12:00:10Z", "2026-03-10T12:00:00Z")).toBe("0s");
  });
});

describe("stageOf", () => {
  it("clamps to the first and last stage", () => {
    expect(stageOf(0)).toBe(stageOf(1));
    expect(stageOf(99)).toBe(stageOf(20));
  });
  it("progresses from star to platinum trophy", () => {
    expect(stageOf(1).kind).toBe("star");
    expect(stageOf(7).kind).toBe("medal");
    expect(stageOf(13).kind).toBe("gem");
    expect(stageOf(20).label).toBe("Platinum trophy");
  });
});
