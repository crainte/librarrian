import { useEffect, useState } from "react";
import { CheckCircle2, Plus, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { Badge, Button, Card, CardHeader, Field } from "@/components/ui";

interface PathMap { remote: string; local: string }
interface Verify extends PathMap {
  localDirExists: boolean; totalFiles: number; sampled: number; found: number; missingExamples: string[];
}
interface Result { maps: Verify[]; unmapped: number; totalFiles: number }

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { "Content-Type": "application/json" } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export default function PathMaps() {
  const [maps, setMaps] = useState<PathMap[]>([]);
  const [saved, setSaved] = useState<string>("[]");
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    call<PathMap[]>("/path-maps").then((m) => { setMaps(m); setSaved(JSON.stringify(m)); }, (e: Error) => setErr(e.message));
  }, []);

  const dirty = JSON.stringify(maps) !== saved;
  const edit = (i: number, patch: Partial<PathMap>) => setMaps(maps.map((m, j) => (j === i ? { ...m, ...patch } : m)));

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => act(async () => {
    const m = await call<PathMap[]>("/path-maps", { method: "PUT", body: JSON.stringify(maps) });
    setMaps(m); setSaved(JSON.stringify(m)); setResult(null);
  });
  const verify = () => act(async () => setResult(await call<Result>("/path-maps/verify", { method: "POST" })));

  return (
    <Card className="mb-4">
      <CardHeader
        title="Library paths"
        subtitle="Translate paths as Sonarr and Radarr see them into paths this server can read"
        action={<Button onClick={() => setMaps([...maps, { remote: "", local: "" }])}><Plus size={14} /> Add</Button>}
      />
      <div className="space-y-3 px-4 py-3">
        {maps.length === 0 && <p className="text-muted">No mappings. Without one, library files cannot be checked on disk.</p>}
        {maps.map((m, i) => (
          <div key={i} className="grid items-end gap-3 md:grid-cols-[1fr_1fr_auto]">
            <Field label="Path in the arr" placeholder="/shares" value={m.remote} onChange={(e) => edit(i, { remote: e.target.value })} />
            <Field label="Path on this server" placeholder="/mnt/tower" value={m.local} onChange={(e) => edit(i, { local: e.target.value })} />
            <div className="flex items-end pb-1.5">
              <Button variant="danger" aria-label="Remove mapping" onClick={() => setMaps(maps.filter((_, j) => j !== i))}><Trash2 size={14} /></Button>
            </div>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}>Save</Button>
          <Button disabled={busy || dirty || maps.length === 0} onClick={() => void verify()}><ShieldCheck size={14} /> Verify</Button>
          {dirty && <span className="text-muted">Unsaved changes</span>}
          {err && <Badge tone="bad">{err}</Badge>}
        </div>

        {result && (
          <ul className="divide-y divide-line rounded-md border border-line">
            {result.maps.map((v) => {
              const ok = v.localDirExists && v.sampled > 0 && v.found === v.sampled;
              return (
                <li key={v.remote} className="px-3 py-2">
                  <p className="flex flex-wrap items-center gap-2">
                    {ok ? <CheckCircle2 size={14} className="text-ok" /> : <TriangleAlert size={14} className="text-warn" />}
                    <span className="font-semibold">{v.remote} → {v.local}</span>
                    <span className="text-muted tnum">
                      {!v.localDirExists ? "Local folder not found. Is it mounted?" : `${v.found} of ${v.sampled} sampled files found (${v.totalFiles.toLocaleString()} files use this mapping)`}
                    </span>
                  </p>
                  {v.missingExamples.length > 0 && (
                    <ul className="mt-1 space-y-0.5 pl-6 text-[11px] text-muted">
                      {v.missingExamples.map((p) => <li key={p} className="break-all">Not found: {p}</li>)}
                    </ul>
                  )}
                </li>
              );
            })}
            {result.unmapped > 0 && (
              <li className="flex items-center gap-2 px-3 py-2 text-warn">
                <TriangleAlert size={14} /> {result.unmapped.toLocaleString()} of {result.totalFiles.toLocaleString()} files match no mapping and will be skipped.
              </li>
            )}
          </ul>
        )}
      </div>
    </Card>
  );
}
