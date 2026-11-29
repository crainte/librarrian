import { describe, expect, it } from "vitest";
import { defaultTrack, isLanguage } from "../src/lib/lang";

const t = (index: number, lang: string, def = false) => ({ index, codec: "aac", lang, channels: 2, layout: "stereo", title: null, default: def });

describe("isLanguage", () => {
  it("matches names to file codes, including where the first letters differ", () => {
    expect(isLanguage("Japanese", "jpn")).toBe(true);
    expect(isLanguage("French", "fre")).toBe(true);
    expect(isLanguage("French", "fra")).toBe(true);
    expect(isLanguage("German", "ger")).toBe(true);
    expect(isLanguage("Chinese", "zho")).toBe(true);
  });
  it("does not match other languages", () => {
    expect(isLanguage("Japanese", "eng")).toBe(false);
    expect(isLanguage("English", "jpn")).toBe(false);
  });
  it("is forgiving about case and falls back to the first three letters", () => {
    expect(isLanguage("ENGLISH", "ENG")).toBe(true);
    expect(isLanguage("Klingon", "kli")).toBe(true);
  });
  it("is false without a language", () => {
    expect(isLanguage(null, "eng")).toBe(false);
    expect(isLanguage(undefined, "eng")).toBe(false);
  });
});

describe("defaultTrack", () => {
  it("is the track flagged default", () => {
    expect(defaultTrack([t(1, "eng"), t(2, "jpn", true)])?.lang).toBe("jpn");
  });
  it("is the first track when none is flagged", () => {
    expect(defaultTrack([t(1, "eng"), t(2, "jpn")])?.lang).toBe("eng");
  });
  it("is null without audio", () => {
    expect(defaultTrack([])).toBeNull();
  });
});
