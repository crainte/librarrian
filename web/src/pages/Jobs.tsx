import { useState } from "react";
import { ChevronRight, Play } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Badge, Button, Card, Empty, cx } from "@/components/ui";
import { ago, duration } from "@/lib/api";
import { runJob, saveSchedule, useJobTypes, useSchedules, type JobRun, type JobType, type Schedule } from "@/lib/data";
import { refresh, useInstances } from "@/lib/instances";

const PRESETS: { label: string; cron: string }[] = [
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every 6 hours", cron: "0 */6 * * *" },
  { label: "Every 12 hours", cron: "0 */12 * * *" },
  { label: "Every day at 03:00", cron: "0 3 * * *" },
  { label: "Every Sunday at 03:00", cron: "0 3 * * 0" },
];

/** Optional cron schedule for one job. Off until switched on; the server refuses anything firing more often than every 5 minutes. */
function ScheduleRow({ type, s, tz, onSaved }: { type: string; s: Schedule | undefined; tz: string; onSaved: () => void }) {
  const [cron, setCron] = useState(s?.cron ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enabled = s?.enabled ?? false;
  const save = async (c: string, on: boolean) => {
    setBusy(true); setErr(null);
    try { await saveSchedule(type, c, on); onSaved(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const dirty = cron.trim() !== (s?.cron ?? "");
  return (
    <div className="mt-3 border-t border-line pt-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 font-semibold">
          <input type="checkbox" checked={enabled} disabled={busy || (!enabled && !cron.trim())} onChange={(e) => void save(cron || s?.cron || "", e.target.checked)} />
          Schedule
        </label>
        <select aria-label="Pick a common schedule" value="" onChange={(e) => e.target.value && setCron(e.target.value)} className="rounded-md border border-line bg-raised px-2 py-1">
          <option value="">Presets…</option>
          {PRESETS.map((p) => <option key={p.cron} value={p.cron}>{p.label}</option>)}
        </select>
        <input aria-label="Cron expression" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 3 * * *" spellCheck={false}
          className="w-36 rounded-md border border-line bg-bg px-2 py-1 font-mono" />
        {dirty && <Button disabled={busy || !cron.trim()} onClick={() => void save(cron, enabled)}>Save</Button>}
        <span className="text-muted">{enabled && s?.nextRun ? `Next run ${new Date(s.nextRun).toLocaleString()}` : "Not scheduled"} · {tz || "server time"}</span>
      </div>
      {err && <p className="mt-1 text-bad">{err}</p>}
    </div>
  );
}

const tone = { ok: "ok", failed: "bad", running: "info" } as const;

/** The last run as terminal output: a status line, then one line per part of the summary. */
function LastRun({ last, name }: { last: JobRun; name?: string }) {
  const [open, setOpen] = useState(false);
  const failed = last.status === "failed";
  const lines = (last.error ?? last.summary ?? "").split(/;\s+|\s\|\s/).map((l) => l.trim()).filter(Boolean);
  return (
    <div className="rounded-md border border-line bg-bg font-mono text-[12px] leading-relaxed">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        disabled={lines.length === 0}
        className="flex w-full flex-wrap items-center gap-x-2 px-3 py-2 text-left text-muted enabled:hover:bg-raised/40"
      >
        <ChevronRight size={12} aria-hidden className={cx("shrink-0 transition", open && "rotate-90", lines.length === 0 && "opacity-0")} />
        <span aria-hidden>$</span>
        {name && <span className="text-fg">{name}</span>}
        <Badge tone={tone[last.status]}>{last.status}</Badge>
        <span>{ago(last.startedAt)}</span>
        <span aria-hidden>·</span>
        <span>took {duration(last.startedAt, last.finishedAt)}</span>
      </button>
      {open && (
        <div className="border-t border-line px-3 py-2" role="log">
          {lines.map((l, i) => <p key={i} className={cx("break-words", failed ? "text-bad" : "text-fg")}>{l}</p>)}
        </div>
      )}
    </div>
  );
}

function JobCard({ t, busyIds, s, tz, onSaved }: { t: JobType; busyIds: Set<string>; s: Schedule | undefined; tz: string; onSaved: () => void }) {
  const [scope, setScope] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setStarting(true);
    setError(null);
    try {
      await runJob(t.id, scope || undefined);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };
  // Sync, audit and refresh would trip over a running sync or audit. Check queue and Backfill are separate work and never wait.
  // With "All instances" the server skips busy ones and runs the rest, so only block when every target is busy.
  const targets = scope ? [scope] : t.instances.map((i) => i.id);
  const conflicts = t.id === "refresh" || t.id === "sync" || t.id === "audit";
  const blocked = conflicts && targets.length > 0 && targets.every((id) => busyIds.has(id));
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-xl">
          <h2 className="text-[14px] font-semibold">{t.name}</h2>
          <p className="mt-0.5 text-muted">{t.description}</p>
        </div>
        <div className="flex items-center gap-2">
          <label className="sr-only" htmlFor={`scope-${t.id}`}>Run on</label>
          <select id={`scope-${t.id}`} value={scope} onChange={(e) => setScope(e.target.value)}
            className="rounded-md border border-line bg-raised px-2 py-1.5 text-[13px]">
            <option value="">All instances</option>
            {t.instances.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </select>
          <Button variant="primary" disabled={starting || blocked || t.instances.length === 0} onClick={go}>
            <Play size={13} aria-hidden /> {blocked ? "Running" : "Run"}
          </Button>
        </div>
      </div>
      {error && <p className="mt-2 text-bad">{error}</p>}
      {!t.manualOnly && <ScheduleRow key={`${t.id}:${s?.cron}:${s?.enabled}`} type={t.id} s={s} tz={tz} onSaved={onSaved} />}
      <div className="mt-3 border-t border-line pt-3">
        {t.runs.length === 0 ? <p className="text-[12px] text-muted">Never run.</p> : (
          <div className="space-y-2">
            {t.runs.map((r) => <LastRun key={r.instanceId} last={r} name={t.runs.length > 1 ? r.instanceName : undefined} />)}
          </div>
        )}
      </div>
    </Card>
  );
}

export default function Jobs() {
  const types = useJobTypes();
  const { data: sched, reload } = useSchedules();
  const { items } = useInstances();
  const busyIds = new Set(items.filter((i) => i.sync.status === "running" || i.audit.status === "running").map((i) => i.id));
  return (
    <>
      <PageHeader title="Jobs" subtitle="Start work by hand, or put it on a cron schedule. Schedules are off until you switch them on. Every run is listed on the History page." />
      {!types ? <Empty title="Loading" /> : (
        <div className="flex flex-col gap-3">
          {types.filter((t) => !t.manualOnly).map((t) => <JobCard key={t.id} t={t} busyIds={busyIds} s={sched?.items.find((x) => x.type === t.id)} tz={sched?.timezone ?? ""} onSaved={reload} />)}
          {types.some((t) => t.manualOnly) && <h2 className="mt-2 px-1 text-[12px] font-semibold uppercase tracking-wide text-muted">Manual only</h2>}
          {types.filter((t) => t.manualOnly).map((t) => <JobCard key={t.id} t={t} busyIds={busyIds} s={undefined} tz="" onSaved={reload} />)}
          <p className="px-1 text-muted">Fixes (search, replace, find subtitles) are started from a group on the Issues page, with a confirmation first, and are logged on History.</p>
        </div>
      )}
    </>
  );
}
