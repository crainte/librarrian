import { useState } from "react";
import { ChevronRight } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Badge, Card, Empty, FilterRow, Pill, cx } from "@/components/ui";
import { ago } from "@/lib/api";
import { useReplacements, useSubtitleSearches, type Replacement, type ReplState, type SubState } from "@/lib/data";

type Tone = "ok" | "warn" | "bad" | "muted" | "accent" | "info";
const STATE: Record<ReplState, { label: string; tone: Tone; needsYou: boolean }> = {
  searching: { label: "Searching", tone: "info", needsYou: false },
  downloading: { label: "Downloading", tone: "info", needsYou: false },
  waiting: { label: "Importing", tone: "info", needsYou: false },
  imported: { label: "Imported", tone: "ok", needsYou: false },
  nothing: { label: "Nothing found", tone: "warn", needsYou: true },
  grabbed: { label: "Grabbed, gone", tone: "warn", needsYou: true },
  blocked: { label: "Blocked", tone: "bad", needsYou: true },
  failed: { label: "Failed", tone: "bad", needsYou: true },
  unknown: { label: "Unknown", tone: "muted", needsYou: true },
};
// Worst first, so a title with a problem sorts above one that is simply working.
const ORDER: ReplState[] = ["blocked", "failed", "nothing", "grabbed", "unknown", "searching", "downloading", "waiting", "imported"];

const bytes = (n: number) => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
};
const hours = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`);

function Torrent({ t }: { t: NonNullable<Replacement["torrent"]> }) {
  const parts = [
    t.state,
    t.progress < 1 ? `${Math.round(t.progress * 100)}% downloaded` : null,
    `ratio ${t.ratio.toFixed(2)}`,
    `${bytes(t.uploaded)} uploaded`,
    t.seedingSecs > 0 ? `seeding ${hours(t.seedingSecs)}` : null,
    t.seeds > 0 ? `${t.seeds} ${t.seeds === 1 ? "seed" : "seeds"} connected` : null,
  ].filter(Boolean);
  return <p className="mt-0.5 text-[11px] text-muted"><span className="text-fg">{t.instanceName}</span> · {parts.join(" · ")}{t.tags ? ` · tag ${t.tags}` : ""}</p>;
}

function Item({ r }: { r: Replacement }) {
  const s = r.status;
  return (
    <li className="py-2">
      <div className="flex items-start gap-3">
        <span className="w-28 shrink-0 pt-0.5"><Badge tone={STATE[s.state].tone}>{STATE[s.state].label}</Badge></span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-[12px]">{r.label || "(unnamed)"}</p>
          <p className="text-muted">{s.text}</p>
          {s.progress !== null && s.state === "downloading" && (
            <div className="mt-1 h-1 w-48 overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={Math.round(s.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full bg-info" style={{ width: `${Math.round(s.progress * 100)}%` }} />
            </div>
          )}
          {s.release && <p className="mt-0.5 truncate font-mono text-[11px] text-muted" title={s.release}>{s.release}</p>}
          {(s.indexer || s.client) && <p className="text-[11px] text-muted">{[s.indexer && `via ${s.indexer}`, s.client && `in ${s.client}`, s.at && ago(s.at)].filter(Boolean).join(" · ")}</p>}
          {r.torrent && <Torrent t={r.torrent} />}
        </div>
      </div>
    </li>
  );
}

function Title({ items, expandAll }: { items: Replacement[]; expandAll: boolean }) {
  const first = items[0];
  const counts = new Map<ReplState, number>();
  for (const r of items) counts.set(r.status.state, (counts.get(r.status.state) ?? 0) + 1);
  const states = ORDER.filter((s) => counts.has(s));
  const [open, setOpen] = useState<boolean | null>(null);
  // Every group starts collapsed; the badges already say which ones have problems. "Expand all" overrides unless one was toggled by hand.
  const shown = open ?? expandAll;
  const worst = [...items].sort((a, b) => ORDER.indexOf(a.status.state) - ORDER.indexOf(b.status.state));
  return (
    <li>
      <button type="button" onClick={() => setOpen(!shown)} aria-expanded={shown} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-raised/40">
        <ChevronRight size={14} className={cx("mt-1 shrink-0 text-muted transition", shown && "rotate-90")} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{first.location} <span className="font-normal text-muted">· {items.length} {items.length === 1 ? "item" : "items"} · {first.instanceName} · {first.fixId === "replace-file" ? "replaced" : "searched"} {ago(first.startedAt)}</span></p>
          <p className="mt-1 flex flex-wrap gap-1.5">
            {states.map((s) => <Badge key={s} tone={STATE[s].tone}>{counts.get(s)} {STATE[s].label.toLowerCase()}</Badge>)}
          </p>
        </div>
      </button>
      {shown && (
        <ul className="divide-y divide-line/60 border-t border-line bg-bg/40 py-1 pl-12 pr-4">
          {worst.map((r) => <Item key={r.id} r={r} />)}
        </ul>
      )}
    </li>
  );
}

const SUB: Record<SubState, { label: string; tone: Tone }> = {
  searching: { label: "Searching", tone: "info" },
  found: { label: "Found", tone: "ok" },
  partial: { label: "Some found", tone: "warn" },
  nothing: { label: "Nothing found", tone: "warn" },
  unknown: { label: "Unknown", tone: "muted" },
};

/** Subtitle searches sent to Bazarr. Found means Bazarr now lists subtitles for a file that had none. Recheck the title on Issues to update its finding. */
function SubtitleSearches() {
  const items = useSubtitleSearches();
  if (!items || items.length === 0) return null;
  return (
    <>
      <h2 className="mb-2 mt-6 text-[13px] font-semibold">Subtitle searches</h2>
      <Card>
        <ul className="divide-y divide-line">
          {items.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
              <span className="w-28 shrink-0"><Badge tone={SUB[s.state].tone}>{SUB[s.state].label}</Badge></span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">{s.location}</p>
                <p className="text-[11px] text-muted">{s.note}</p>
              </div>
              <span className="shrink-0 text-[11px] text-muted">{s.instanceName} · Bazarr · {ago(s.startedAt)}</span>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

type View = "all" | "needs" | "active" | "done";
const VIEWS: Record<View, { label: string; match: (r: Replacement) => boolean }> = {
  all: { label: "All", match: () => true },
  needs: { label: "Need a look", match: (r) => STATE[r.status.state].needsYou },
  active: { label: "In progress", match: (r) => ["searching", "downloading", "waiting"].includes(r.status.state) },
  done: { label: "Imported", match: (r) => r.status.state === "imported" },
};

export default function Replacements() {
  const { data, error } = useReplacements();
  const [expandAll, setExpandAll] = useState(false);
  const [view, setView] = useState<View>("all");
  const groups = new Map<string, Replacement[]>();
  for (const r of (data?.items ?? []).filter(VIEWS[view].match)) {
    const k = `${r.instanceName}|${r.location}|${r.fixId}|${r.startedAt.slice(0, 16)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const list = [...groups.values()];
  const total = data?.items.length ?? 0;
  const count = (v: View) => (data?.items ?? []).filter(VIEWS[v].match).length;

  return (
    <>
      <PageHeader title="Replacements" subtitle="What librarrian has asked Sonarr, Radarr and Bazarr to search for or replace, and where each one has got to. Read live. Kept for 14 days." />
      {error && <p className="mb-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-bad">{error}</p>}
      {data?.warnings.map((w) => <p key={w} className="mb-3 rounded-md border border-warn/30 bg-warn/5 px-3 py-2 text-warn">{w}</p>)}
      {total > 0 && (
        <FilterRow label="Filter replacements">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <Pill key={v} active={view === v} onClick={() => setView(v)} count={count(v).toLocaleString()}>{VIEWS[v].label}</Pill>
          ))}
          <Pill active={expandAll} onClick={() => setExpandAll(!expandAll)} className="ml-auto">{expandAll ? "Collapse all" : "Expand all"}</Pill>
        </FilterRow>
      )}
      <Card>
        {!data ? (
          <Empty title="Loading" />
        ) : list.length === 0 && total > 0 ? (
          <Empty title="Nothing here" hint="No replacements match this filter." />
        ) : list.length === 0 ? (
          <Empty title="Nothing being followed" hint="When you use Search or Replace on the Issues page, each episode or movie shows up here until it is imported." />
        ) : (
          <ul className="divide-y divide-line">{list.map((g) => <Title key={`${g[0].id}:${expandAll}`} items={g} expandAll={expandAll} />)}</ul>
        )}
      </Card>
      <SubtitleSearches />
    </>
  );
}
