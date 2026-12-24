import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useInstances } from "@/lib/instances";

export interface ApiFinding {
  id: number; instanceId: string; instanceName: string; kind: string; checkId: string;
  severity: "critical" | "high" | "medium" | "low"; title: string; location: string; reason: string; path: string | null;
  firstSeen: string; resolvedAt: string | null; link: string | null;
  probe: null | ProbeResult;
  /** Torrent cleanup only: the saved audit facts. Null fields are unknown, not zero. */
  torrent: null | { ratio: number | null; ageDays: number | null; label: string | null; matchedRules: string[] };
  /** Default-audio findings only: is a torrent sharing the file, and would the fix change it. */
  audioFix: null | { seed: "linked" | "copy" | "none" | "unknown"; torrent: string | null; fixable: boolean; why: string | null };
  details: null | {
    originalLanguage: string | null; audio: string[]; subtitles: string[]; codec: string | null;
    quality: string | null; size: number | null; runtimeSecs: number | null;
  };
}
export interface ProbeResult {
  container: string; durationSecs: number | null;
  video: { index: number; codec: string; width: number | null; height: number | null }[];
  audio: { index: number; codec: string; lang: string; channels: number | null; layout: string | null; title: string | null; default: boolean }[];
  subtitles: { index: number; codec: string; lang: string; title: string | null; default: boolean; forced: boolean }[];
}
export interface AppEvent {
  id: number; at: string; category: "job" | "instance" | "rule" | "paths" | "fix"; title: string; detail: string | null;
  status: "info" | "ok" | "failed"; instanceName: string | null; trigger: string;
}
export interface JobRun { instanceId: string; instanceName: string; status: "running" | "ok" | "failed"; summary: string | null; error: string | null; startedAt: string; finishedAt: string | null }
export interface JobType {
  id: string; name: string; description: string; manualOnly: boolean; instances: { id: string; name: string; kind: string }[];
  runs: JobRun[];
}
export interface Job {
  id: number; kind: "sync" | "audit"; instanceId: string; instanceName: string; instanceKind: string;
  status: "running" | "ok" | "failed"; trigger: string; summary: string | null; error: string | null;
  startedAt: string; finishedAt: string | null;
}

export interface FindingGroup {
  checkId: string; title: string; instanceId: string; instanceName: string; location: string; count: number;
  severity: "critical" | "high" | "medium" | "low"; sampleReason: string; firstSeen: string; link: string | null; bazarrLink: string | null; recheck: boolean; fixes: { id: string; button: string; destructive: boolean; unavailable: string | null }[];
}
export interface RecheckResult { title: string; cleared: number; opened: number; stillOpen: number; summary: string }
/** Re-read one title from its arr and re-check it. Rejects with the server's reason (e.g. a sync is running). */
export async function recheckGroup(g: Pick<FindingGroup, "checkId" | "instanceId" | "location">): Promise<RecheckResult[]> {
  const r = await api<{ results: RecheckResult[] }>("/recheck", { method: "POST", body: JSON.stringify(g), headers: { "Content-Type": "application/json" } });
  return r.results;
}

export interface HookStatus { instanceId: string; connected: boolean; pointsHere: boolean; lastEventAt: string | null; lastEvent: string | null; error: string | null }
export const getWebhooks = () => api<{ baseUrl: string; items: HookStatus[] }>("/webhooks");
export const saveWebhookBase = (baseUrl: string) =>
  api<{ baseUrl: string }>("/webhooks", { method: "PUT", body: JSON.stringify({ baseUrl }), headers: { "Content-Type": "application/json" } });
export const connectWebhook = (id: string) => api<{ result: string }>(`/webhooks/${id}/connect`, { method: "POST" });
export const removeWebhook = (id: string) => api<{ removed: boolean }>(`/webhooks/${id}`, { method: "DELETE" });

export interface LanguageProfile { instanceId: string; instanceName: string; profileId: number; profileName: string; language: string | null }
export const getLanguageProfiles = () => api<LanguageProfile[]>("/language-profiles");
export async function saveLanguageProfile(profile: Pick<LanguageProfile, "instanceId" | "profileId" | "language">): Promise<void> {
  const res = await fetch("/api/language-profiles", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile) });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
}

export type RTorrentAuditField = "ratio" | "ageDays" | "sizeGiB" | "label" | "tracker" | "state";
export type RTorrentAuditOperator = "gte" | "lte" | "eq" | "neq";
export interface RTorrentAuditCondition { type: "condition"; field: RTorrentAuditField; operator: RTorrentAuditOperator; value: number | string }
export interface RTorrentAuditGroup { type: "group"; mode: "all" | "any"; children: RTorrentAuditNode[] }
export type RTorrentAuditNode = RTorrentAuditCondition | RTorrentAuditGroup;
export interface RTorrentAuditRule { id: string; name: string; enabled: boolean; root: RTorrentAuditGroup }
export interface RTorrentAuditItem { hash: string; name: string; ratio: number | null; ageDays: number | null; label: string | null; matchedRules: string[] }
export interface RTorrentAuditSettings { enabled: boolean; rules: RTorrentAuditRule[] }
export interface RTorrentAudit extends RTorrentAuditSettings {
  instanceId: string; instanceName: string; lastRun: string | null; unknown: number; items: RTorrentAuditItem[];
}
export const getRTorrentAudits = () => api<RTorrentAudit[]>("/rtorrent-audits");
export const saveRTorrentAudit = (instanceId: string, settings: RTorrentAuditSettings) =>
  api<void>(`/rtorrent-audits/${encodeURIComponent(instanceId)}`, { method: "PUT", body: JSON.stringify(settings) });

export interface RuleCount { checkId: string; title: string; count: number }

/** A value that changes whenever any sync or audit starts, finishes or changes the findings count. Refetch on it. */
export function useActivityKey(): string {
  const { items } = useInstances();
  return items.map((i) => `${i.sync.status}${i.sync.finishedAt}${i.audit.status}${i.audit.finishedAt}${i.audit.openFindings}`).join("|");
}

export function useFindings(limit: number, offset = 0) {
  const key = useActivityKey();
  const [data, setData] = useState<{ total: number; items: ApiFinding[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ total: number; items: ApiFinding[] }>(`/findings?limit=${limit}&offset=${offset}`).then(
      (d) => { setData(d); setError(null); },
      (e: Error) => setError(e.message),
    );
  }, [key, limit, offset]);
  return { data, error };
}

export function useJobs() {
  const key = useActivityKey();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  useEffect(() => {
    api<Job[]>("/jobs").then(setJobs, () => setJobs([]));
  }, [key]);
  return jobs;
}

export const refreshAll = () => api<{ started: number }>("/jobs/refresh", { method: "POST" });

export function useGroups(limit: number, offset = 0, check?: string, instance?: string) {
  const key = useActivityKey();
  const [data, setData] = useState<{ total: number; items: FindingGroup[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const q = `limit=${limit}&offset=${offset}${check ? `&check=${encodeURIComponent(check)}` : ""}${instance ? `&instance=${encodeURIComponent(instance)}` : ""}`;
    api<{ total: number; items: FindingGroup[] }>(`/finding-groups?${q}`).then(
      (d) => { setData(d); setError(null); },
      (e: Error) => setError(e.message),
    );
  }, [key, limit, offset, check, instance]);
  return { data, error };
}

export function useRuleCounts(instance?: string) {
  const key = useActivityKey();
  const [counts, setCounts] = useState<RuleCount[]>([]);
  useEffect(() => {
    api<RuleCount[]>(`/finding-counts${instance ? `?instance=${encodeURIComponent(instance)}` : ""}`).then(setCounts, () => setCounts([]));
  }, [key, instance]);
  return counts;
}

export function fetchGroupItems(g: Pick<FindingGroup, "checkId" | "instanceId" | "location">) {
  const q = `limit=200&check=${encodeURIComponent(g.checkId)}&instance=${g.instanceId}&location=${encodeURIComponent(g.location)}`;
  return api<{ total: number; items: ApiFinding[] }>(`/findings?${q}`);
}

export function useEvents(limit: number, offset: number, category?: string) {
  const key = useActivityKey();
  const [data, setData] = useState<{ total: number; items: AppEvent[] } | null>(null);
  useEffect(() => {
    const q = `limit=${limit}&offset=${offset}${category ? `&category=${category}` : ""}`;
    api<{ total: number; items: AppEvent[] }>(`/events?${q}`).then(setData, () => setData({ total: 0, items: [] }));
  }, [key, limit, offset, category]);
  return data;
}

export function useJobTypes() {
  const key = useActivityKey();
  const [types, setTypes] = useState<JobType[] | null>(null);
  useEffect(() => {
    api<JobType[]>("/job-types").then(setTypes, () => setTypes([]));
  }, [key]);
  return types;
}

export const runJob = (type: string, instance?: string) =>
  api<{ started: number }>("/jobs/run", { method: "POST", body: JSON.stringify({ type, instance }), headers: { "Content-Type": "application/json" } });

export interface FixPlan {
  fixId: string; check: string; instanceId: string; location: string; name: string; destructive: boolean; instanceName: string;
  count: number; steps: string[]; warnings: string[]; items: string[]; moreItems: number; confirmLabel: string;
}
export interface FixResult { ok: boolean; summary: string; lines: { status: "ok" | "failed" | "skipped"; text: string }[]; remaining?: number }
export interface FixLine { status: "cmd" | "ok" | "failed" | "skipped"; text: string }

const post = <T,>(path: string, body: unknown) => api<T>(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
type GroupKey = Pick<FindingGroup, "checkId" | "instanceId" | "location">;
export const planFix = (g: GroupKey, fixId: string) => post<FixPlan>("/fixes/plan", { ...g, fixId });
/** Read a streamed fix response: one JSON object per line, {line} as steps happen, then {result} or {error}. */
export async function readFixStream(body: ReadableStream<Uint8Array>, onLine: (l: FixLine) => void): Promise<FixResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let result: FixResult | null = null;
  const handle = (raw: string) => {
    if (!raw.trim()) return;
    const ev = JSON.parse(raw) as { line?: FixLine; result?: FixResult; error?: string };
    if (ev.error) throw new Error(ev.error);
    if (ev.line) onLine(ev.line);
    if (ev.result) result = ev.result;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const part of parts) handle(part);
  }
  handle(buf);
  if (!result) throw new Error("The connection closed before the fix finished. Check History to see what happened.");
  return result;
}

/** Carry out a fix and report each line as the server produces it. Resolves with the final result. */
export async function runFix(g: GroupKey, expect: number, fixId: string, onLine: (l: FixLine) => void): Promise<FixResult> {
  const res = await fetch("/api/fixes/run?stream=1", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...g, expect, fixId }) });
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
  return readFixStream(res.body, onLine);
}

export interface Ignore { id: number; checkId: string; title: string | null; location: string; note: string; createdAt: string; instanceName: string; hidden: number }
export function useIgnores() {
  const key = useActivityKey();
  const [list, setList] = useState<Ignore[]>([]);
  useEffect(() => {
    api<Ignore[]>("/ignores").then(setList, () => setList([]));
  }, [key]);
  return list;
}
export const addIgnore = (g: GroupKey, note: string) => post<{ ok: boolean; hidden: number }>("/ignores", { ...g, note });
export const removeIgnore = (id: number) => api<void>(`/ignores/${id}`, { method: "DELETE" });

export type ReplState = "searching" | "nothing" | "downloading" | "waiting" | "blocked" | "failed" | "grabbed" | "imported" | "unknown";
export interface Replacement {
  id: number; startedAt: string; fixId: string; instanceName: string; kind: string; location: string; label: string;
  status: { state: ReplState; text: string; progress: number | null; release: string | null; indexer: string | null; client: string | null; protocol: string | null; at: string | null; downloadId: string | null };
  torrent: { name: string; state: string; progress: number; ratio: number; uploaded: number; seedingSecs: number; seeds: number; tags: string; instanceName: string } | null;
  attempt: number;
}

export type SubState = "searching" | "found" | "partial" | "nothing" | "unknown";
export interface SubtitleSearch { id: number; startedAt: string; instanceName: string; location: string; files: number; found: number; state: SubState; note: string }
/** "Find subtitles" runs and what Bazarr has done since, read from Bazarr live every 20 seconds. */
export function useSubtitleSearches() {
  const [items, setItems] = useState<SubtitleSearch[] | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => api<{ items: SubtitleSearch[] }>("/subtitle-searches").then((d) => { if (!stop) setItems(d.items); }, () => undefined);
    void load();
    const t = setInterval(() => void load(), 20000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return items;
}

/** Tracked replacements, refreshed every 10 seconds while the page is open. The server reads the arrs live and caches for a few seconds. */
export function useReplacements() {
  const [data, setData] = useState<{ items: Replacement[]; warnings: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => api<{ items: Replacement[]; warnings: string[] }>("/replacements").then(
      (d) => { if (!stop) { setData(d); setError(null); } },
      (e: Error) => { if (!stop) setError(e.message); },
    );
    void load();
    const t = setInterval(() => void load(), 10000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return { data, error };
}

export interface Schedule { type: string; cron: string; enabled: boolean; nextRun: string | null }
export function useSchedules() {
  const key = useActivityKey();
  const [data, setData] = useState<{ timezone: string; items: Schedule[] } | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    api<{ timezone: string; items: Schedule[] }>("/schedules").then(setData, () => setData({ timezone: "", items: [] }));
  }, [key, n]);
  return { data, reload: () => setN((x) => x + 1) };
}
export const saveSchedule = (type: string, cron: string, enabled: boolean) =>
  api<{ ok: boolean }>(`/schedules/${type}`, { method: "PUT", body: JSON.stringify({ cron, enabled }), headers: { "Content-Type": "application/json" } });

export interface SearchLimits { batch: number; cooldownDays: number; maxAttempts: number }
export const getSearchLimits = () => api<SearchLimits>("/search-limits");
export const saveSearchLimits = (l: SearchLimits) =>
  api<SearchLimits>("/search-limits", { method: "PUT", body: JSON.stringify(l), headers: { "Content-Type": "application/json" } });

export interface Features { hardlink: boolean; defaultAudio: boolean; trash: boolean; torrentRemove: boolean }
export interface TrashItem { id: number; at: string; instanceName: string; location: string; name: string; originalPath: string; size: number }
export const getTrash = () => api<TrashItem[]>("/trash");
export const restoreTrash = (id: number) => api<{ ok: boolean; name: string }>(`/trash/${id}/restore`, { method: "POST" });
export const getFeatures = () => api<Features>("/features");
export const saveFeatures = (f: Partial<Features>) =>
  api<Features>("/features", { method: "PUT", body: JSON.stringify(f), headers: { "Content-Type": "application/json" } });

export type QueueStatus = "queued" | "cooling" | "excluded";
export interface QueueItem {
  instanceId: string; instanceName: string; instanceKind: string; subject: number; location: string; reason: string; link: string | null;
  attempts: number; lastSearchedAt: string | null; status: QueueStatus; position: number | null; nextEligible: string | null; excludedBy: "you" | "attempts" | null;
}
export interface SearchQueue {
  limits: SearchLimits; summary: Record<QueueStatus, number>; total: number; items: QueueItem[];
}

/** The planned order of search for missing media. Re-read every 20 seconds and after any action. */
export function useSearchQueue(status: QueueStatus, instance: string, offset: number, limit: number, version: number) {
  const [data, setData] = useState<SearchQueue | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const q = new URLSearchParams({ status, limit: String(limit), offset: String(offset) });
    if (instance) q.set("instance", instance);
    const load = () => api<SearchQueue>(`/search-queue?${q}`).then(
      (d) => { if (!stop) { setData(d); setError(null); } },
      (e: Error) => { if (!stop) setError(e.message); },
    );
    void load();
    const t = setInterval(() => void load(), 20000);
    return () => { stop = true; clearInterval(t); };
  }, [status, instance, offset, limit, version]);
  return { data, error };
}
export const setSearchExcluded = (instanceId: string, subject: number, excluded: boolean, label: string) =>
  api<{ ok: boolean }>("/search-queue/exclude", { method: "POST", body: JSON.stringify({ instanceId, subject, excluded, label }), headers: { "Content-Type": "application/json" } });

export interface AwardTier { name: string; threshold: number; earned: boolean }
export interface AwardLadder { id: string; group: string; label: string; unit: string; value: number; earned: number; whole: boolean; tiers: AwardTier[]; nextProgress: number | null }
export interface AwardsData { total: number; earned: number; ladders: AwardLadder[] }

/** Trophies worked out from real library and activity numbers. Loaded once per visit. */
export function useAwards() {
  const [data, setData] = useState<AwardsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<AwardsData>("/awards").then(setData, (e: Error) => setError(e.message));
  }, []);
  return { data, error };
}

export interface RecordEntry { ladderId: string; ladder: string; tier: number; name: string; detail: string; points: number; earnedAt: string; total: number }
export interface AwardRecord { entries: number; points: number; latest: RecordEntry[] }

/** The award record: totals and the newest entries. */
export function useAwardRecord(limit = 6) {
  const [data, setData] = useState<AwardRecord | null>(null);
  useEffect(() => { api<AwardRecord>(`/awards/record?limit=${limit}`).then(setData, () => setData(null)); }, [limit]);
  return data;
}
