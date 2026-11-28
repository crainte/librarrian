import { Gem, Medal, Star, Trophy } from "lucide-react";
import { stageOf } from "@/lib/medal";

const ICONS = { star: Star, medal: Medal, gem: Gem, trophy: Trophy };

/** The icon for a rung, filled in its metal or stone colour. The label is the accessible name. */
export default function MedalIcon({ rung, size = 13 }: { rung: number; size?: number }) {
  const { kind, color, label } = stageOf(rung);
  const Icon = ICONS[kind];
  return <Icon size={size} color={color} fill={color} fillOpacity={kind === "star" ? 1 : 0.3} aria-label={label} role="img" />;
}
