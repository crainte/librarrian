import { Fragment, useEffect, useState } from "react";
import PageHeader from "@/components/PageHeader";
import { Badge, Card, CardHeader, Toggle } from "@/components/ui";
import RTorrentAuditsCard from "@/components/TorrentCleanupAudit";
import { api } from "@/lib/api";

type Severity = "critical" | "high" | "medium" | "low";
interface Rule {
  id: string; name: string; summary: string; group: string; needs: string;
  severity: Severity; defaultSeverity: Severity; enabled: boolean; openFindings: number;
}

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

export default function Rules() {
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Rule[]>("/rules").then(setRules, (e: Error) => setError(e.message));
  }, []);

  const patch = async (id: string, body: { enabled?: boolean; severity?: Severity }) => {
    try {
      setRules(await api<Rule[]>(`/rules/${id}`, { method: "PATCH", body: JSON.stringify(body) }));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const groups = [...new Set((rules ?? []).map((r) => r.group))];

  return (
    <>
      <PageHeader
        title="Rules"
        subtitle="Choose which checks count. Turning a rule off hides its issues straight away; a new severity applies from the next audit."
      />
      {error && <p className="mb-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-bad">{error}</p>}
      {groups.map((g) => (
        <Fragment key={g}>
        <Card className="mb-4">
          <CardHeader title={g} />
          <ul className="divide-y divide-line">
            {(rules ?? []).filter((r) => r.group === g).map((r) => (
              <li key={r.id} className="flex flex-wrap items-start gap-x-6 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1 basis-72">
                  <p className="flex flex-wrap items-center gap-2 font-semibold">
                    {r.name}
                    {r.enabled && r.openFindings > 0 && <Badge tone="warn">{r.openFindings.toLocaleString()} open</Badge>}
                  </p>
                  <p className="text-muted">{r.summary}</p>
                  <p className="mt-0.5 text-[11px] text-muted">Needs: {r.needs}</p>
                </div>
                <label className="flex items-center gap-2 text-muted">
                  Severity
                  <select
                    value={r.severity}
                    onChange={(e) => void patch(r.id, { severity: e.target.value as Severity })}
                    className="rounded-md border border-line bg-bg px-2 py-1 text-fg"
                  >
                    {SEVERITIES.map((s) => (
                      <option key={s} value={s}>{s}{s === r.defaultSeverity ? " (default)" : ""}</option>
                    ))}
                  </select>
                </label>
                <Toggle label={`${r.name} enabled`} checked={r.enabled} onChange={(v) => void patch(r.id, { enabled: v })} />
              </li>
            ))}
          </ul>
        </Card>
        {g === "Torrents" && <RTorrentAuditsCard />}
        </Fragment>
      ))}
    </>
  );
}
