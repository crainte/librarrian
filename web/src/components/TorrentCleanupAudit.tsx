import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card, CardHeader, Empty, Field } from "@/components/ui";
import { getRTorrentAudits, saveRTorrentAudit, type RTorrentAudit, type RTorrentAuditCondition, type RTorrentAuditField, type RTorrentAuditGroup, type RTorrentAuditNode, type RTorrentAuditRule, type RTorrentAuditSettings } from "@/lib/data";

const MAX_DEPTH = 64;
const MAX_NODES = 512;
const fields: { value: RTorrentAuditField; name: string }[] = [
  { value: "ratio", name: "Ratio" }, { value: "ageDays", name: "Days since completion" },
  { value: "sizeGiB", name: "Size (GiB)" }, { value: "label", name: "Cascade label" },
  { value: "tracker", name: "Tracker hostname" }, { value: "state", name: "State" },
];
const numeric = (field: RTorrentAuditField) => field === "ratio" || field === "ageDays" || field === "sizeGiB";
const makeCondition = (field: RTorrentAuditField = "ratio"): RTorrentAuditCondition => ({
  type: "condition", field, operator: numeric(field) ? "gte" : "eq", value: numeric(field) ? 0 : field === "state" ? "active" : "",
});
const makeGroup = (): RTorrentAuditGroup => ({ type: "group", mode: "all", children: [makeCondition()] });
const makeRule = (): RTorrentAuditRule => ({ id: globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, name: "", enabled: true, root: makeGroup() });
const selectClass = "min-w-0 rounded-md border border-line bg-bg px-2 py-2 text-sm text-fg focus:border-accent";

/** Validate before serializing: NaN and blank values must never become a silent zero or JSON null. */
export function auditSettingsProblem(settings: RTorrentAuditSettings): string | null {
  if (settings.enabled && !settings.rules.some((rule) => rule.enabled)) return "Enable at least one rule before enabling the audit.";
  let count = 0;
  const check = (node: RTorrentAuditNode, depth: number): string | null => {
    count++;
    if (count > MAX_NODES) return `Use at most ${MAX_NODES} groups and conditions per instance.`;
    if (node.type === "group") {
      if (depth > MAX_DEPTH) return `Use at most ${MAX_DEPTH} nested groups.`;
      if (!node.children.length) return "Add a condition or group to every group.";
      for (const child of node.children) { const error = check(child, depth + (child.type === "group" ? 1 : 0)); if (error) return error; }
    } else if (numeric(node.field)) {
      if (typeof node.value !== "number" || !Number.isFinite(node.value) || node.value < 0 || node.value > 1e12) return "Enter a non-negative number up to 1,000,000,000,000 for every numeric condition.";
    } else if (typeof node.value !== "string") return "Enter a valid condition value.";
    else if (node.field === "label" && node.value.length > 500) return "Labels must be at most 500 characters.";
    else if (node.field === "tracker" && (!/^[a-z0-9.-]+$/i.test(node.value) || node.value.startsWith(".") || node.value.endsWith(".") || node.value.length > 253)) return "Enter a tracker hostname without a URL or port.";
    return null;
  };
  for (const rule of settings.rules) {
    if (!rule.name.trim()) return "Give every rule a name.";
    const error = check(rule.root, 1);
    if (error) return error;
  }
  return null;
}

function ConditionEditor({ condition, onChange, onRemove, context }: { condition: RTorrentAuditCondition; onChange: (c: RTorrentAuditCondition) => void; onRemove: () => void; context: string }) {
  const isNumber = numeric(condition.field);
  return (
    <div className="flex flex-col gap-2 py-2 sm:flex-row sm:flex-wrap sm:items-center">
      <select aria-label={`Condition field, ${context}`} className={selectClass} value={condition.field} onChange={(e) => onChange(makeCondition(e.target.value as RTorrentAuditField))}>
        {fields.map((field) => <option key={field.value} value={field.value}>{field.name}</option>)}
      </select>
      <select aria-label={`Condition comparison, ${context}`} className={selectClass} value={condition.operator} onChange={(e) => onChange({ ...condition, operator: e.target.value as RTorrentAuditCondition["operator"] })}>
        {isNumber ? <><option value="gte">at least</option><option value="lte">at most</option></> : <><option value="eq">is</option><option value="neq">is not</option></>}
      </select>
      {condition.field === "state" ? (
        <select aria-label={`State value, ${context}`} className={selectClass} value={String(condition.value)} onChange={(e) => onChange({ ...condition, value: e.target.value })}>
          <option value="active">Active</option><option value="stopped">Not active</option>
        </select>
      ) : (
        <input aria-label={`Condition value, ${context}`} className={`${selectClass} w-full sm:w-44`} type={isNumber ? "number" : "text"} min={isNumber ? 0 : undefined} step={isNumber ? "any" : undefined}
          placeholder={condition.field === "tracker" ? "tracker.example.org" : condition.field === "label" ? "Blank means no label" : undefined}
          value={typeof condition.value === "number" && Number.isNaN(condition.value) ? "" : condition.value}
          onChange={(e) => onChange({ ...condition, value: isNumber ? (e.target.value.trim() === "" ? Number.NaN : Number(e.target.value)) : e.target.value })} />
      )}
      <Button type="button" aria-label={`Remove condition, ${context}`} onClick={onRemove}>Remove</Button>
    </div>
  );
}

function GroupEditor({ group, depth, context, onChange, onRemove }: { group: RTorrentAuditGroup; depth: number; context: string; onChange: (g: RTorrentAuditGroup) => void; onRemove?: () => void }) {
  const setChild = (index: number, child: RTorrentAuditNode) => onChange({ ...group, children: group.children.map((old, i) => i === index ? child : old) });
  return (
    <fieldset className={depth > 3 ? "min-w-0 p-0" : "min-w-0 rounded-md border border-line p-3"}>
      <legend className="px-1 text-xs font-semibold text-muted">{depth === 1 ? "Rule conditions" : `Group · level ${depth}`}</legend>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <label className="flex items-center gap-2">Match
          <select aria-label={`Match conditions, ${context}`} className={selectClass} value={group.mode} onChange={(e) => onChange({ ...group, mode: e.target.value as "all" | "any" })}>
            <option value="all">all</option><option value="any">any</option>
          </select> of these conditions
        </label>
        {onRemove && <Button type="button" aria-label={`Remove group, ${context}`} onClick={onRemove}>Remove group</Button>}
      </div>
      <div className="mt-2 space-y-2">
        {group.children.map((child, index) => {
          const childContext = `${context}, item ${index + 1}`;
          const remove = () => onChange({ ...group, children: group.children.filter((_, i) => i !== index) });
          return child.type === "group"
            ? <GroupEditor key={index} group={child} depth={depth + 1} context={childContext} onChange={(next) => setChild(index, next)} onRemove={remove} />
            : <ConditionEditor key={index} condition={child} context={childContext} onChange={(next) => setChild(index, next)} onRemove={remove} />;
        })}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" onClick={() => onChange({ ...group, children: [...group.children, makeCondition()] })}>Add condition</Button>
        <Button type="button" disabled={depth >= MAX_DEPTH} title={depth >= MAX_DEPTH ? `Maximum ${MAX_DEPTH} levels` : undefined} onClick={() => onChange({ ...group, children: [...group.children, makeGroup()] })}>Add group</Button>
      </div>
      {depth >= MAX_DEPTH && <p className="mt-2 text-xs text-muted">Maximum {MAX_DEPTH} group levels reached.</p>}
    </fieldset>
  );
}

function AuditRow({ audit, onSaved }: { audit: RTorrentAudit; onSaved: (settings: RTorrentAuditSettings) => void }) {
  const [settings, setSettings] = useState<RTorrentAuditSettings>({ enabled: audit.enabled, rules: audit.rules });
  const [saved, setSaved] = useState(JSON.stringify({ enabled: audit.enabled, rules: audit.rules }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = auditSettingsProblem(settings);
  const dirty = JSON.stringify(settings) !== saved;
  const updateRule = (index: number, rule: RTorrentAuditRule) => setSettings((current) => ({ ...current, rules: current.rules.map((r, i) => i === index ? rule : r) }));
  const save = async () => {
    if (problem) return;
    setBusy(true); setError(null);
    try { await saveRTorrentAudit(audit.instanceId, settings); setSaved(JSON.stringify(settings)); onSaved(settings); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <li className="px-4 py-4">
      <fieldset disabled={busy} className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold">{audit.instanceName}</h3>
          <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={settings.enabled} onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })} /> Enable audit</label>
        </div>
        <p className="mt-2 text-xs text-muted">A torrent matches if any enabled rule matches. Each group matches all or any of its own conditions.</p>
        {settings.rules.length === 0 && <p className="mt-3 text-xs text-muted">No rules yet. Add a rule to enable this audit.</p>}
        <div className="mt-3 space-y-4">
          {settings.rules.map((rule, index) => (
            <section key={rule.id} className="border-t border-line pt-3" aria-label={`Rule ${index + 1}`}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1"><Field label={`Rule ${index + 1} name`} value={rule.name} onChange={(e) => updateRule(index, { ...rule, name: e.target.value })} placeholder="Name this rule" /></div>
                <label className="flex items-center gap-2 pb-2 text-xs text-muted"><input type="checkbox" checked={rule.enabled} onChange={(e) => updateRule(index, { ...rule, enabled: e.target.checked })} /> Enabled</label>
                <Button type="button" aria-label={`Remove rule ${rule.name || index + 1}`} onClick={() => setSettings({ ...settings, rules: settings.rules.filter((_, i) => i !== index) })}>Remove rule</Button>
              </div>
              <div className="mt-3"><GroupEditor group={rule.root} depth={1} context={`rule ${index + 1}`} onChange={(root) => updateRule(index, { ...rule, root })} /></div>
            </section>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="button" onClick={() => setSettings({ ...settings, rules: [...settings.rules, makeRule()] })}>Add rule</Button>
          <Button type="button" variant="primary" disabled={!dirty || !!problem} onClick={() => void save()}>{busy ? "Saving" : "Save"}</Button>
        </div>
      </fieldset>
      {dirty && problem && <p className="mt-2 text-bad" role="alert">{problem}</p>}
      {error && <p className="mt-2 text-bad" role="alert">Cannot save: {error}</p>}
    </li>
  );
}

export default function RTorrentAuditsCard() {
  const [audits, setAudits] = useState<RTorrentAudit[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setLoading(true); setError(null);
    try { setAudits(await getRTorrentAudits()); }
    catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  return (
    <Card className="mb-4">
      <CardHeader title="rTorrent cleanup audit" subtitle="Off until enabled. Read-only preview: no torrents or files are removed. Only completed torrents are considered; time since completion includes stopped time."
        action={<Button disabled={loading} onClick={() => void load()}>{loading ? "Loading" : "Refresh"}</Button>} />
      <p className="px-4 pt-3 text-xs text-muted">Labels are case-sensitive; tracker hostnames are not. A tracker matches any hostname; “is not” requires complete tracker data. Active means rTorrent marks the torrent active, not necessarily that it is currently uploading. Saving clears previous results. The rule above turns the audit's issues on or off. Run or schedule the audit on <Link to="/jobs" className="text-accent underline">Jobs</Link>; matches are listed on <Link to="/issues" className="text-accent underline">Issues</Link>.</p>
      {error && <p className="px-4 py-3 text-bad" role="alert">Cannot load audit settings: {error}</p>}
      {!audits && loading && <p className="px-4 py-3 text-muted">Loading audit settings…</p>}
      {audits?.length === 0 && !error && <Empty title="No rTorrent instances" hint="Add an rTorrent instance above to configure an audit." />}
      {audits && audits.length > 0 && <ul className="divide-y divide-line">{audits.map((audit) => <AuditRow key={JSON.stringify([audit.instanceId, audit.enabled, audit.rules])} audit={audit} onSaved={(settings) => setAudits((current) => current?.map((item) => item.instanceId === audit.instanceId ? { ...item, ...settings, lastRun: null, unknown: 0, items: [] } : item) ?? null)} />)}</ul>}
    </Card>
  );
}
