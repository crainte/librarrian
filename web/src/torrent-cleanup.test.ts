import { describe, expect, it } from "vitest";
import { auditSettingsProblem } from "./components/TorrentCleanupAudit";
import type { RTorrentAuditGroup, RTorrentAuditSettings } from "./lib/data";

const root: RTorrentAuditGroup = { type: "group", mode: "all", children: [{ type: "condition", field: "ratio", operator: "gte", value: 10 }] };
const settings = (): RTorrentAuditSettings => ({ enabled: true, rules: [{ id: "one", name: "Old", enabled: true, root }] });

describe("cleanup audit settings", () => {
  it("accepts nested AND and OR groups", () => {
    const s = settings();
    s.rules[0].root = { type: "group", mode: "any", children: [root, { type: "condition", field: "state", operator: "eq", value: "active" }] };
    expect(auditSettingsProblem(s)).toBeNull();
  });
  it("requires a named enabled rule for an enabled audit", () => {
    const s = settings();
    s.rules[0].enabled = false;
    expect(auditSettingsProblem(s)).toMatch(/Enable at least one rule/);
    s.rules[0].enabled = true;
    s.rules[0].name = "";
    expect(auditSettingsProblem(s)).toMatch(/name/);
  });
  it("rejects empty groups and missing numbers rather than serializing them as null", () => {
    const s = settings();
    s.rules[0].root = { type: "group", mode: "all", children: [] };
    expect(auditSettingsProblem(s)).toMatch(/every group/);
    s.rules[0].root = { type: "group", mode: "all", children: [{ type: "condition", field: "ratio", operator: "gte", value: NaN }] };
    expect(auditSettingsProblem(s)).toMatch(/non-negative number/);
  });
  it("enforces depth and node bounds", () => {
    const s = settings();
    let g = root;
    for (let i = 0; i < 64; i++) g = { type: "group", mode: "all", children: [g] };
    s.rules[0].root = g;
    expect(auditSettingsProblem(s)).toMatch(/64 nested groups/);
    s.rules[0].root = { type: "group", mode: "all", children: Array.from({ length: 512 }, () => ({ type: "condition", field: "ratio", operator: "gte", value: 0 })) };
    expect(auditSettingsProblem(s)).toMatch(/512 groups and conditions/);
  });
});
