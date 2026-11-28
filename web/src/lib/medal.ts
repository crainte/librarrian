/**
 * What a rung looks like. Twenty rungs climb through five shapes:
 * stars 1-6 (bronze, silver, gold, two rungs each), medals 7-12 (same), gems 13-16 (emerald, sapphire, amethyst, ruby),
 * then trophies: bronze 17, silver 18, gold 19 and platinum on the last rung.
 */
export type MedalKind = "star" | "medal" | "gem" | "trophy";

export interface Stage { kind: MedalKind; label: string; color: string }

const BRONZE = "#cd7f32";
const SILVER = "#c3cad6";
const GOLD = "#e6b93d";

const STAGES = [
  ...[BRONZE, BRONZE, SILVER, SILVER, GOLD, GOLD].map((color, i): Stage => ({ kind: "star", label: `${["Bronze", "Silver", "Gold"][Math.floor(i / 2)]} star`, color })),
  ...[BRONZE, BRONZE, SILVER, SILVER, GOLD, GOLD].map((color, i): Stage => ({ kind: "medal", label: `${["Bronze", "Silver", "Gold"][Math.floor(i / 2)]} medal`, color })),
  { kind: "gem", label: "Emerald gem", color: "#34d399" },
  { kind: "gem", label: "Sapphire gem", color: "#4f8cff" },
  { kind: "gem", label: "Amethyst gem", color: "#a97bff" },
  { kind: "gem", label: "Ruby gem", color: "#f0506e" },
  { kind: "trophy", label: "Bronze trophy", color: BRONZE },
  { kind: "trophy", label: "Silver trophy", color: SILVER },
  { kind: "trophy", label: "Gold trophy", color: GOLD },
  { kind: "trophy", label: "Platinum trophy", color: "#7fe0ee" },
] satisfies Stage[];

/** The look of a rung (1-based). Anything past the end is the top stage. */
export function stageOf(rung: number): Stage {
  return STAGES[Math.min(Math.max(rung, 1), STAGES.length) - 1];
}

/** Summary groups, best first, for counting ladders by their highest rung. */
export const GROUPS: { id: string; label: string; has: (rung: number) => boolean; sample: number }[] = [
  { id: "platinum", label: "Platinum trophy", sample: 20, has: (r) => r >= 20 },
  { id: "trophy", label: "Trophy", sample: 18, has: (r) => r >= 17 && r < 20 },
  { id: "gem", label: "Gem", sample: 15, has: (r) => r >= 13 && r < 17 },
  { id: "medal", label: "Medal", sample: 9, has: (r) => r >= 7 && r < 13 },
  { id: "star", label: "Star", sample: 3, has: (r) => r >= 1 && r < 7 },
];
