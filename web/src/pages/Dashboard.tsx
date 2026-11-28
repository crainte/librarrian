import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, RefreshCw, Trophy } from "lucide-react";
import { Badge, Button, Card, CardHeader, Empty, cx } from "@/components/ui";
import { useInstances } from "@/lib/instances";
import MedalIcon from "@/components/MedalIcon";
import { refreshAll, useAwardRecord, useGroups } from "@/lib/data";
import { realSnapshot, type Finding, type Health, type Row } from "@/lib/status";

const verdict: Record<Health, { label: string; tone: string; line: string }> = {
  "not-set-up": { label: "Not set up", tone: "text-muted", line: "Add a Sonarr or Radarr instance to begin." },
  "never-audited": { label: "Never audited", tone: "text-info", line: "Instances are configured. No audit has run." },
  healthy: { label: "Healthy", tone: "text-ok", line: "Every instance is connected and clean." },
  attention: { label: "Needs attention", tone: "text-warn", line: "Findings are waiting." },
  degraded: { label: "Degraded", tone: "text-bad", line: "Instances are unreachable." },
};

const sevTone = { critical: "bad", high: "warn", medium: "info", low: "muted" } as const;

function RowStatus({ r }: { r: Row }) {
  switch (r.state) {
    case "unreachable": return <Badge tone="bad">Unreachable</Badge>;
    case "findings": return <Badge tone="warn">Findings</Badge>;
    case "clean": return <Badge tone="ok">Clean</Badge>;
    case "running": return <Badge tone="info">Auditing</Badge>;
    case "disabled": return <Badge>Disabled</Badge>;
    case "failed": return <Badge tone="bad">Failed</Badge>;
    case "connected": return <Badge tone="ok">Connected</Badge>;
    default: return <Badge>Never audited</Badge>;
  }
}

function Progress({ r }: { r: Row }) {
  if (!r.progress) return <span className="text-muted">{r.state === "findings" || r.state === "clean" ? "Audited" : "—"}</span>;
  const { done, total, stage, elapsed } = r.progress;
  const pct = Math.round((done / total) * 100);
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <div className="h-1 w-24 overflow-hidden rounded-full bg-raised" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${r.name} audit`}>
          <div className="h-full rounded-full bg-info" style={{ width: `${pct}%` }} />
        </div>
        <span className="tnum">{done.toLocaleString()} / {total.toLocaleString()}</span>
      </div>
      <p className="mt-0.5 text-[11px] text-muted">{stage} · {elapsed}</p>
    </div>
  );
}

function Tile({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: string }) {
  return (
    <div className="rounded-lg bg-raised px-3.5 py-3">
      <p className="text-muted">{label}</p>
      <p className={cx("mt-0.5 text-base font-semibold tnum", tone)}>{value}</p>
      {hint && <p className="text-[11px] text-muted">{hint}</p>}
    </div>
  );
}

export default function Dashboard() {
  const { items: all } = useInstances();
  const { data: found } = useGroups(5);
  const [starting, setStarting] = useState(false);
  const s = realSnapshot(all, found);
  const anyRunning = all.some((i) => i.sync.status === "running" || i.audit.status === "running");
  const refresh = async () => { setStarting(true); try { await refreshAll(); } finally { setStarting(false); } };
  const v = verdict[s.health];
  const connected = s.rows.filter((r) => r.state !== "unreachable" && r.state !== "disabled").length;
  const running = s.rows.filter((r) => r.state === "running").length;
  const unreachable = s.rows.filter((r) => r.state === "unreachable").length;
  const hasData = s.health === "attention" || s.health === "healthy" || s.rows.some((r) => r.findings !== null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Overview</h1>
          <p className="text-muted">
            <span className={cx("font-semibold", v.tone)}>{v.label}</span> · {hasData ? `${s.rows.filter((r) => r.state === "findings").length} of ${s.rows.length} instances have findings${running ? ` · ${running} audit running` : ""}` : v.line}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button disabled={starting || anyRunning || all.length === 0} onClick={() => void refresh()}>
            <RefreshCw size={14} className={anyRunning ? "animate-spin" : ""} /> {anyRunning ? "Running" : "Refresh now"}
          </Button>
          <Link to="/issues">
            <Button variant="primary">Fix issues here <ArrowRight size={14} /></Button>
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <Tile label="Status" value={v.label} tone={v.tone} />
        <Tile label="Findings" value={hasData ? String(s.total) : "—"} hint={hasData ? undefined : "No audit yet"} />
        <Tile label="Connected" value={`${connected} / ${s.rows.length}`} hint={unreachable ? `${unreachable} unreachable` : undefined} />
        <Tile label="Last audit" value={s.lastAudit} />
      </div>

      <Card>
        <CardHeader title="Instances" subtitle="Ranked by urgency" action={<Link to="/settings" className="text-accent hover:underline">Manage</Link>} />
        {s.rows.length === 0 ? (
          <Empty title="Nothing connected yet" hint="Add your Sonarr and Radarr instances in Settings." action={<Link to="/settings" className="text-accent hover:underline">Open settings →</Link>} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full tnum">
              <thead>
                <tr className="text-left text-[11px] font-semibold text-muted">
                  <th className="px-4 py-2">Instance</th>
                  <th className="px-2 py-2">Status</th>
                  <th className="hidden px-2 py-2 sm:table-cell">Findings</th>
                  <th className="px-2 py-2">Progress</th>
                  <th className="hidden px-4 py-2 md:table-cell">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line border-t border-line">
                {s.rows.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2"><p className="font-semibold">{r.name}</p><p className="text-[11px] text-muted">{r.kind} · {r.host}{r.library ? ` · ${r.library}` : ""}</p></td>
                    <td className="px-2 py-2"><RowStatus r={r} /></td>
                    <td className="hidden px-2 py-2 sm:table-cell">{r.findings ? <Link to={`/issues?instance=${r.id}`} className="text-accent hover:underline" title={`Show only ${r.name} issues`}>{r.findings}</Link> : (r.findings ?? "—")}</td>
                    <td className="px-2 py-2"><Progress r={r} />{r.error && <p className="max-w-xs text-[11px] text-bad">{r.error}</p>}</td>
                    <td className="hidden px-4 py-2 text-muted md:table-cell">{r.updated}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader title="Needs attention" subtitle="Top findings, with the reason each was raised" action={s.total > 0 && <Link to="/issues" className="text-accent hover:underline">All {s.total}</Link>} />
        {s.findings.length === 0 ? (
          <Empty title="No findings" hint={hasData ? "Nothing to fix." : "Press Refresh now to sync your libraries and check them."} />
        ) : (
          <ul className="divide-y divide-line">
            {s.findings.map((f: Finding) => (
              <li key={f.id}>
                <Link to={f.to} className="flex items-start gap-3 px-4 py-2.5 hover:bg-raised/40" title="Open this issue">
                  <span className="w-16 shrink-0 pt-0.5"><Badge tone={sevTone[f.sev]}>{f.sev}</Badge></span>
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">{f.title}</p>
                    <p className="text-[11px] text-muted">{f.where}</p>
                    <p className="text-muted">{f.why}</p>
                  </div>
                  <ArrowRight size={14} className="mt-1 shrink-0 text-muted" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <AwardRecordCard />

    </div>
  );
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const dayOf = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/** Latest awards, newest first, grouped by day. Silly on purpose: nothing here says anything about library health. */
function AwardRecordCard() {
  const rec = useAwardRecord(6);
  if (!rec || rec.entries === 0) return null;
  let lastDay = "";
  return (
    <Card>
      <CardHeader
        title={<span className="inline-flex items-center gap-2"><Trophy size={14} className="text-accent" aria-hidden />Useless Prizes</span>}
        subtitle={`${rec.entries.toLocaleString()} won · ${rec.points.toLocaleString()} pts · none of them matter`}
        action={<Link to="/awards" className="text-accent hover:underline">All prizes</Link>}
      />
      <ul>
        {rec.latest.map((e) => {
          const day = dayOf(e.earnedAt);
          const head = day !== lastDay;
          lastDay = day;
          return (
            <li key={`${e.ladderId}-${e.tier}`}>
              {head && <p className="border-t border-line bg-white/[0.02] px-4 py-1 text-[11px] text-muted first:border-t-0">{day}</p>}
              <div className="flex items-center gap-3 px-4 py-2">
                <span className="flex h-7 w-11 shrink-0 items-center justify-center gap-1 rounded border border-line text-[11px] text-muted tnum" title={`Rung ${e.tier} of its ladder`}><MedalIcon rung={e.tier} size={11} />{e.tier}</span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold"><Link to={`/awards?ladder=${encodeURIComponent(e.ladderId)}`} className="hover:text-accent hover:underline" title={`See the whole ${e.ladder} ladder`}>{e.name}</Link></p>
                  <p className="truncate text-[11px] text-muted">{e.ladder} · {e.detail.replace(/^rung \d+ of \d+ · /, "")}</p>
                </div>
                <span className="shrink-0 text-[11px] text-muted tnum" title={new Date(e.earnedAt).toLocaleString()}>{timeOf(e.earnedAt)}</span>
                <span className="shrink-0 rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] font-semibold text-accent tnum">+{e.points}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
