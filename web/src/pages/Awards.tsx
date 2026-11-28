import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronRight, Trophy } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Card, Empty, FilterRow, Pill, cx } from "@/components/ui";
import MedalIcon from "@/components/MedalIcon";
import { useAwards, type AwardLadder } from "@/lib/data";
import { GROUPS } from "@/lib/medal";

const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });

function Ladder({ l, linked }: { l: AwardLadder; linked: boolean }) {
  // Arriving from a Dashboard prize: start open and bring this ladder into view.
  const [open, setOpen] = useState(linked);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (linked) ref.current?.scrollIntoView({ block: "center" }); }, [linked]);
  const next = l.tiers[l.earned];
  const best = l.earned > 0 ? l.tiers[l.earned - 1] : null;
  return (
    <div ref={ref} className="scroll-mt-4">
    <Card className={cx("p-0", linked && "border-accent/60")}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-start gap-3 px-4 py-3 text-left">
        <ChevronRight size={14} className={cx("mt-1 shrink-0 text-muted transition", open && "rotate-90")} aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold">{l.label}</span>
            <span className="text-muted tnum">{fmt(l.value)} {l.unit}</span>
          </p>
          <p className="mt-0.5 text-[12px]">
            {best ? <span className="inline-flex items-center gap-1 text-fg"><MedalIcon rung={l.earned} size={12} />{best.name}</span> : <span className="text-muted">Nothing earned yet</span>}
            {next && <span className="text-muted"> · next: {next.name} at {fmt(next.threshold)}</span>}
            {!next && <span className="text-muted"> · every tier earned</span>}
          </p>
          {next && (
            <div className="mt-1.5 h-1 w-full max-w-sm overflow-hidden rounded bg-line" role="progressbar" aria-valuenow={Math.round((l.nextProgress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={`Progress to ${next.name}`}>
              <div className="h-full bg-accent" style={{ width: `${Math.round((l.nextProgress ?? 0) * 100)}%` }} />
            </div>
          )}
        </div>
        <span className="shrink-0 pt-0.5 text-muted tnum">{l.earned}/{l.tiers.length}</span>
      </button>
      {open && (
        <ol className="grid gap-x-6 gap-y-0.5 border-t border-line px-4 py-3 pl-11 sm:grid-cols-2">
          {l.tiers.map((t, i) => (
            <li key={t.name} className={cx("flex items-baseline gap-2 text-[12px]", t.earned ? "text-fg" : "text-muted/70")}>
              <span className="w-5 shrink-0 text-right tnum text-muted">{i + 1}</span>
              <span className={cx("inline-flex items-center gap-1", t.earned && "font-semibold")}>{t.earned && <MedalIcon rung={i + 1} size={11} />}{t.name}</span>
              <span className="ml-auto shrink-0 tnum text-muted">{fmt(t.threshold)}</span>
            </li>
          ))}
        </ol>
      )}
    </Card>
    </div>
  );
}

export default function Awards() {
  const { data, error } = useAwards();
  const [params] = useSearchParams();
  const linkedId = params.get("ladder");
  const [group, setGroup] = useState("");
  const groups = data ? [...new Set(data.ladders.map((l) => l.group))] : [];
  const shown = data ? data.ladders.filter((l) => !group || l.group === group) : [];
  return (
    <>
      <PageHeader title="Awards" subtitle="Pointless trophies for real numbers in your library and for the work librarrian does. Nothing here is made up: each award is a threshold on something that was measured." />
      {error && <p className="text-bad">{error}</p>}
      {!data && !error && <Empty title="Counting" />}
      {data && (
        <>
          <p className="mb-3 flex items-center gap-2">
            <Trophy size={16} className="text-accent" aria-hidden />
            <span className="text-[15px] font-semibold tnum">{data.earned.toLocaleString()}</span>
            <span className="text-muted">of {data.total.toLocaleString()} earned</span>
          </p>
          <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px]" aria-label="Ladders by best prize">
            {GROUPS.map((g) => (
              <li key={g.id} className="inline-flex items-center gap-1.5 text-muted">
                <MedalIcon rung={g.sample} />
                <span className="tnum text-fg">{data.ladders.filter((l) => g.has(l.earned)).length}</span>
                {g.label}
              </li>
            ))}
          </ul>
          <FilterRow label="Filter by group">
            {["", ...groups].map((g) => <Pill key={g || "all"} active={group === g} onClick={() => setGroup(g)}>{g || "All"}</Pill>)}
          </FilterRow>
          <div className="flex flex-col gap-2">{shown.map((l) => <Ladder key={l.id} l={l} linked={l.id === linkedId} />)}</div>
        </>
      )}
    </>
  );
}
