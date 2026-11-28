import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { parts } from "@/lib/text";
import PageHeader from "@/components/PageHeader";
import { Badge, Button, Card, Empty, FilterRow, Pill, cx } from "@/components/ui";
import { ago } from "@/lib/api";
import { useEvents } from "@/lib/data";

const PAGE = 50;
const CATEGORIES = [
  { id: undefined, label: "Everything" },
  { id: "job", label: "Jobs" },
  { id: "instance", label: "Instances" },
  { id: "rule", label: "Rules" },
  { id: "fix", label: "Fixes" },
  { id: "hook", label: "Webhooks" },
  { id: "paths", label: "Library paths" },
] as const;
const tone = { ok: "ok", failed: "bad", info: "muted" } as const;

/** What happened, as terminal output. One part shows inline; several collapse behind a count so long audits stay tidy. */
function Detail({ text, failed }: { text: string; failed: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = parts(text);
  const colour = failed ? "text-bad" : "text-muted";
  if (lines.length <= 1) return <p className={cx("mt-0.5 break-words font-mono text-[12px]", colour)}>{text}</p>;
  return (
    <div className="mt-1 rounded-md border border-line bg-bg font-mono text-[12px] leading-relaxed">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-muted hover:bg-raised/40">
        <ChevronRight size={12} aria-hidden className={cx("shrink-0 transition", open && "rotate-90")} />
        <span className={cx("min-w-0 flex-1 truncate", failed && "text-bad")}>{open ? `${lines.length} lines` : lines[0]}</span>
        {!open && <span className="shrink-0 text-[11px]">+{lines.length - 1} more</span>}
      </button>
      {open && (
        <div className="border-t border-line px-3 py-2" role="log">
          {lines.map((l, i) => <p key={i} className={cx("break-words", failed ? "text-bad" : "text-fg")}>{l}</p>)}
        </div>
      )}
    </div>
  );
}

export default function History() {
  const [offset, setOffset] = useState(0);
  const [category, setCategory] = useState<string | undefined>();
  const data = useEvents(PAGE, offset, category);
  const total = data?.total ?? 0;

  return (
    <>
      <PageHeader title="History" subtitle="Everything Librarrian has done or been told to do, newest first: job runs, settings changes, connection tests." />
      <FilterRow label="Filter by type">
        {CATEGORIES.map((c) => (
          <Pill key={c.label} active={category === c.id} onClick={() => { setCategory(c.id); setOffset(0); }}>{c.label}</Pill>
        ))}
      </FilterRow>
      <Card>
        {!data ? <Empty title="Loading" /> : total === 0 ? (
          <Empty title="Nothing yet" hint="Job runs and settings changes will be listed here." />
        ) : (
          <>
            <ul className="divide-y divide-line">
              {data.items.map((e) => (
                <li key={e.id} className="flex items-start gap-3 px-4 py-2.5">
                  <span className="w-16 shrink-0 pt-0.5"><Badge tone={tone[e.status]}>{e.status === "info" ? e.category : e.status}</Badge></span>
                  <div className="min-w-0 flex-1">
                    <p><span className="font-semibold">{e.title}</span>{e.instanceName && <span className="text-muted"> · {e.instanceName}</span>}</p>
                    {e.detail && <Detail text={e.detail} failed={e.status === "failed"} />}
                  </div>
                  <time dateTime={e.at} title={new Date(e.at).toLocaleString()} className="shrink-0 text-[11px] text-muted tnum">
                    {ago(e.at)}{e.trigger === "schedule" ? " · scheduled" : ""}
                  </time>
                </li>
              ))}
            </ul>
            {total > PAGE && (
              <div className="flex items-center justify-between border-t border-line px-4 py-2 text-muted">
                <span className="tnum">{offset + 1}–{Math.min(offset + PAGE, total)} of {total}</span>
                <div className="flex gap-2">
                  <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</Button>
                  <Button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>Older</Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}
