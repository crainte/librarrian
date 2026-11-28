import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, CardHeader } from "@/components/ui";
import { ago } from "@/lib/api";
import { connectWebhook, getWebhooks, removeWebhook, saveWebhookBase, type HookStatus } from "@/lib/data";
import { useInstances } from "@/lib/instances";

/**
 * Lets Sonarr and Radarr tell Librarrian when a file is added, changed or deleted, so a title is re-checked within
 * a minute instead of waiting for the next refresh. Connecting creates a "Librarrian" webhook inside the arr.
 */
export default function WebhooksCard() {
  const { items: instances } = useInstances();
  const arrs = instances.filter((i) => i.kind === "sonarr" || i.kind === "radarr");
  const [base, setBase] = useState("");
  const [saved, setSaved] = useState("");
  const [status, setStatus] = useState<Record<string, HookStatus>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => getWebhooks().then((d) => {
    setSaved(d.baseUrl);
    setBase((b) => b || d.baseUrl);
    setStatus(Object.fromEntries(d.items.map((s) => [s.instanceId, s])));
  }, (e: Error) => setErr(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setErr(null);
    try { await fn(); await load(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const input = "block w-72 max-w-full rounded-md border border-line bg-bg px-2 py-1.5 text-fg";

  return (
    <Card className="mb-4">
      <CardHeader title="Webhooks" subtitle="Sonarr and Radarr tell Librarrian when a file is added, changed or removed, and the title is re-checked about 30 seconds later. Without this, issues only update on the next refresh." />
      <div className="flex flex-wrap items-end gap-3 px-4 py-3">
        <label className="text-muted">Address the arrs use to reach Librarrian
          <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="http://192.168.1.10:3000" className={input + " mt-1"} />
        </label>
        <Button variant="primary" disabled={base.trim() === saved} onClick={() => void act("base", () => saveWebhookBase(base))}>Save</Button>
      </div>
      <ul className="divide-y divide-line border-t border-line">
        {arrs.map((i) => {
          const s = status[i.id];
          const stale = s?.connected && !s.pointsHere;
          return (
            <li key={i.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{i.name} <span className="font-normal text-muted">· {i.kind}</span></p>
                <p className="text-[11px] text-muted">
                  {s?.error ? <span className="text-bad">{s.error}</span> : s?.lastEventAt ? `Last event: ${s.lastEvent ?? "?"}, ${ago(s.lastEventAt)}` : "No events received yet"}
                </p>
              </div>
              {!s ? <Badge>Checking</Badge> : stale ? <Badge tone="warn">Points elsewhere</Badge> : s.connected ? <Badge tone="ok">Connected</Badge> : <Badge>Not connected</Badge>}
              <Button disabled={busy === i.id || !saved} title={saved ? undefined : "Save an address first"} onClick={() => void act(i.id, () => connectWebhook(i.id))}>
                {busy === i.id ? "Working…" : s?.connected ? "Update" : "Connect"}
              </Button>
              {s?.connected && <Button disabled={busy === i.id} onClick={() => void act(i.id, () => removeWebhook(i.id))}>Remove</Button>}
            </li>
          );
        })}
      </ul>
      {err && <p className="border-t border-line px-4 py-2 text-bad">{err}</p>}
    </Card>
  );
}
