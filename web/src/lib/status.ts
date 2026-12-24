import type { Instance } from "@/lib/instances";
import { ago, duration } from "@/lib/api";
import type { FindingGroup } from "@/lib/data";

/** What the dashboard shows, built from the real instances and findings. */
export type Health = "not-set-up" | "never-audited" | "healthy" | "attention" | "degraded";
export type Sev = "critical" | "high" | "medium" | "low";

export interface Row {
  id: string;
  name: string;
  kind: "sonarr" | "radarr" | "bazarr" | "qbittorrent" | "rtorrent";
  host: string;
  state: "unreachable" | "findings" | "clean" | "running" | "never" | "disabled" | "failed" | "connected";
  error?: string;
  findings: number | null;
  library?: string;
  progress?: { done: number; total: number; stage: string; elapsed: string };
  updated: string;
}
export interface Finding { id: string; title: string; where: string; why: string; sev: Sev; to: string }
export interface Snapshot { health: Health; rows: Row[]; findings: Finding[]; total: number; lastAudit: string }

const host = (u: string) => u.replace(/^https?:\/\//, "").replace(/\/$/, "") || "no URL";

/** Real state: connections, synced inventory and audit results. */
export function realSnapshot(all: Instance[], found: { total: number; items: FindingGroup[] } | null): Snapshot {
  const rows: Row[] = all.map((i) => {
    const syncing = i.sync.status === "running";
    const auditing = i.audit.status === "running";
    const audited = i.audit.status === "ok";
    const failedMsg = i.audit.status === "failed" ? i.audit.error : i.sync.status === "failed" ? i.sync.error : null;
    let state: Row["state"] = "never";
    if (!i.enabled) state = "disabled";
    else if (i.reachable === false) state = "unreachable";
    else if (syncing || auditing) state = "running";
    else if (failedMsg) state = "failed";
    else if (i.kind === "rtorrent" && audited && i.audit.openFindings > 0) state = "findings";
    else if (i.kind === "bazarr" || i.kind === "qbittorrent" || i.kind === "rtorrent") state = "connected"; // sources of evidence; rTorrent only reports its own cleanup matches
    else if (audited) state = i.audit.openFindings > 0 ? "findings" : "clean";
    const progress = syncing && i.sync.total
      ? { done: i.sync.done, total: i.sync.total, stage: i.sync.stage ?? "Syncing", elapsed: duration(i.sync.startedAt) }
      : auditing && i.audit.total
        ? { done: i.audit.done, total: i.audit.total, stage: "Checking files on disk", elapsed: duration(i.audit.startedAt) }
        : undefined;
    return {
      id: i.id, name: i.name, kind: i.kind, host: host(i.url), state, error: failedMsg ?? undefined,
      findings: audited ? i.audit.openFindings : null,
      library: i.counts.files ? `${i.counts.media.toLocaleString()} titles · ${i.counts.files.toLocaleString()} files` : undefined,
      progress,
      updated: ago(i.audit.finishedAt ?? i.sync.finishedAt),
    };
  });
  const enabled = all.filter((i) => i.enabled);
  const auditable = enabled.filter((i) => i.kind === "sonarr" || i.kind === "radarr");
  const total = all.reduce((n, i) => n + i.audit.openFindings, 0);
  const last = all.map((i) => i.audit.finishedAt).filter((x): x is string => !!x).sort().at(-1) ?? null;
  let health: Health = "never-audited";
  if (!all.length) health = "not-set-up";
  else if (rows.some((r) => r.state === "unreachable")) health = "degraded";
  else if (total > 0) health = "attention";
  else if (auditable.length > 0 && auditable.every((i) => i.audit.status === "ok")) health = "healthy";
  const findings: Finding[] = (found?.items ?? []).map((f) => ({
    id: `${f.checkId}${f.instanceId}${f.location}`, title: f.title, sev: f.severity, where: `${f.instanceName} · ${f.location}`,
    to: `/issues?${new URLSearchParams({ check: f.checkId, instance: f.instanceId, group: f.location })}`,
    why: f.count > 1 ? `${f.count.toLocaleString()} files. For example: ${f.sampleReason}` : f.sampleReason,
  }));
  return { health, rows, findings, total, lastAudit: ago(last) };
}
