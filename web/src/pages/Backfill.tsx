import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";
import PageHeader from "@/components/PageHeader";
import { Badge, Button, Card, Empty, FilterRow, FilterSelect, Pill, cx } from "@/components/ui";
import { ago } from "@/lib/api";
import { setSearchExcluded, useReplacements, useSchedules, useSearchQueue, type QueueItem, type QueueStatus } from "@/lib/data";
import { useInstances } from "@/lib/instances";

const PAGE = 50;
type Tab = QueueStatus | "imported";
const TABS: { id: Tab; label: string; hint: string }[] = [
  { id: "queued", label: "Queued", hint: "Will be searched, in this order" },
  { id: "cooling", label: "Cooling down", hint: "Searched recently, waiting out the cooldown" },
  { id: "excluded", label: "Excluded", hint: "Not searched any more" },
  { id: "imported", label: "Imported", hint: "Backfill searches that ended with the arr importing a file" },
];

/** Short date and time, in the browser's own timezone. */
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function Row({ it, batch, max, onChange }: { it: QueueItem; batch: number; max: number; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const act = async (excluded: boolean) => {
    setBusy(true);
    try { await setSearchExcluded(it.instanceId, it.subject, excluded, `${it.location}: ${it.reason}`); onChange(); } finally { setBusy(false); }
  };
  const next = it.status === "queued" && it.position !== null && it.position <= batch;
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <span className="w-10 shrink-0 pt-0.5 text-right tnum text-muted">{it.position ?? ""}</span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold">{it.location}</span>
          {it.link && <a href={it.link} target="_blank" rel="noreferrer" aria-label={`Open ${it.location} in ${it.instanceName}`} className="text-muted hover:text-fg"><ExternalLink size={12} /></a>}
          {next && <Badge tone="accent">Next search</Badge>}
        </p>
        <p className="break-words text-[12px] text-muted">{it.reason}</p>
        <p className="mt-0.5 text-[11px] text-muted">
          <span className="text-fg">{it.instanceName}</span> · tried <span className={cx("tnum", it.attempts >= max - 1 && it.attempts > 0 && "text-warn")}>{it.attempts} of {max}</span>
          {it.lastSearchedAt ? ` · last searched ${ago(it.lastSearchedAt)}` : " · never searched by librarrian"}
          {it.nextEligible ? ` · can be searched again ${when(it.nextEligible)}` : ""}
          {it.excludedBy === "attempts" ? ` · given up after ${max} tries` : it.excludedBy === "you" ? " · excluded by you" : ""}
        </p>
      </div>
      <div className="shrink-0">
        {it.status === "excluded"
          ? <Button disabled={busy} onClick={() => void act(false)} title="Start searching again, with a fresh set of tries">Restore</Button>
          : <Button disabled={busy} onClick={() => void act(true)} title="Stop searching for this item">Exclude</Button>}
      </div>
    </li>
  );
}

/** Items a backfill search found and the arr imported. Read live from the arr's history, so it matches the Replacements page. */
function ImportedList({ instanceName }: { instanceName: string | null }) {
  const { data, error } = useReplacements();
  if (error) return <p className="px-4 py-3 text-bad">{error}</p>;
  if (!data) return <Empty title="Loading" />;
  const arr = instanceName;
  const items = data.items.filter((r) => r.fixId === "search-missing" && r.status.state === "imported" && (!arr || r.instanceName === arr))
    .sort((a, b) => Date.parse(b.status.at ?? b.startedAt) - Date.parse(a.status.at ?? a.startedAt));
  if (items.length === 0) return <Empty title="Nothing imported yet" hint="Items appear here once a backfill search has found something and the arr has imported it. Kept for 14 days." />;
  return (
    <ul className="divide-y divide-line">
      {items.map((r) => {
        const code = /^S\d+E\d+/.test(r.label) ? r.label.split(" aired")[0] : "";
        return (
          <li key={r.id} className="px-4 py-2.5">
            <p className="flex flex-wrap items-center gap-2"><span className="font-semibold">{r.location}</span><Badge tone="ok">Imported</Badge></p>
            {code && <p className="break-words text-[12px] text-muted">{code}</p>}
            <p className="mt-0.5 text-[11px] text-muted">
              <span className="text-fg">{r.instanceName}</span>{r.status.at ? ` · imported ${ago(r.status.at)}` : ""}{r.attempt > 1 ? ` · found on search ${r.attempt}` : ""}{r.status.indexer ? ` · via ${r.status.indexer}` : ""}
              {r.status.release ? <> · <span className="font-mono break-all">{r.status.release}</span></> : null}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/** Time left until the next scheduled Backfill, kept current. Links to Jobs when nothing is scheduled. */
function NextRun({ iso }: { iso: string | null | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return <Link to="/jobs" className="shrink-0 text-muted hover:text-fg">Automatic backfill is off · set a schedule</Link>;
  const mins = Math.max(0, Math.round((new Date(iso).getTime() - now) / 60000));
  const left = mins < 1 ? "under a minute" : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
  return (
    <span className="shrink-0 text-muted" title={new Date(iso).toLocaleString()}>
      Next run in <span className="text-fg tnum">{left}</span>
    </span>
  );
}

export default function Backfill() {
  const [status, setStatus] = useState<Tab>("queued");
  const [instance, setInstance] = useState("");
  const [offset, setOffset] = useState(0);
  const [version, setVersion] = useState(0);
  const { items: instances } = useInstances();
  const { data, error } = useSearchQueue(status === "imported" ? "queued" : status, instance, offset, PAGE, version);
  const { data: sched } = useSchedules();
  const next = sched?.items.find((s) => s.type === "search");
  const arrs = instances.filter((i) => i.kind === "sonarr" || i.kind === "radarr");
  const pick = <T,>(set: (v: T) => void, v: T) => { set(v); setOffset(0); };

  return (
    <>
      <PageHeader
        title="Backfill"
        subtitle="Missing episodes and movies that are out, in the order they will be searched, and what those searches brought in."
        action={<NextRun iso={next?.enabled ? next.nextRun : null} />}
      />
      {error && <p className="mb-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-bad">{error}</p>}
      <FilterRow label="Filter backfill">
        {TABS.map((t) => (
          <Pill key={t.id} active={status === t.id} onClick={() => pick(setStatus, t.id)} title={t.hint}
            count={t.id === "imported" ? undefined : data ? data.summary[t.id].toLocaleString() : "·"}>
            {t.label}
          </Pill>
        ))}
        <FilterSelect aria-label="Instance" value={instance} onChange={(e) => pick(setInstance, e.target.value)}>
          <option value="">All instances</option>
          {arrs.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </FilterSelect>
      </FilterRow>
      <Card>
        {status === "imported" ? <ImportedList instanceName={arrs.find((i) => i.id === instance)?.name ?? null} /> : !data ? <Empty title="Loading" /> : data.items.length === 0 ? (
          <Empty
            title={status === "queued" ? "Nothing queued" : status === "cooling" ? "Nothing cooling down" : "Nothing excluded"}
            hint={status === "queued" ? "No missing media is waiting to be searched. Items appear here after an audit finds them." : status === "excluded" ? "Items you exclude, or that reach the try limit, are listed here." : undefined}
          />
        ) : (
          <>
            <ul className="divide-y divide-line">
              {data.items.map((it) => <Row key={`${it.instanceId}:${it.subject}`} it={it} batch={data.limits.batch} max={data.limits.maxAttempts} onChange={() => setVersion((v) => v + 1)} />)}
            </ul>
            {data.total > PAGE && (
              <div className="flex items-center justify-between border-t border-line px-4 py-2">
                <span className="tnum text-muted">{offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total.toLocaleString()}</span>
                <span className="flex gap-2">
                  <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
                  <Button disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
                </span>
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}
