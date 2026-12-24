import { useState } from "react";
import { Plus, RefreshCw, Trash2, Plug } from "lucide-react";
import FeaturesCard from "@/components/Features";
import WebhooksCard from "@/components/Webhooks";
import SearchLimitsCard from "@/components/SearchLimits";
import LanguageProfilesCard from "@/components/LanguageProfiles";
import PathMaps from "@/components/PathMaps";
import AccessCard from "@/components/Access";
import { useAuthMode } from "@/lib/authContext";
import PageHeader from "@/components/PageHeader";
import { Badge, Button, Card, CardHeader, Empty, Field, Toggle } from "@/components/ui";
import { instances, useInstances, type Instance, type Kind } from "@/lib/instances";

const placeholder: Record<Kind, string> = { sonarr: "http://tower:8989", radarr: "http://tower:7878", bazarr: "http://tower:6767", qbittorrent: "http://tower:8080", rtorrent: "http://tower:8080/RPC2" };

function ConnBadge({ i }: { i: Instance }) {
  if (i.reachable === null) return <Badge>Not tested</Badge>;
  return i.reachable ? <Badge tone="ok">Connected · v{i.version}</Badge> : <Badge tone="bad">{i.error ?? "Unreachable"}</Badge>;
}

function InstanceRow({ i }: { i: Instance }) {
  const [name, setName] = useState(i.name);
  const [url, setUrl] = useState(i.url);
  const [username, setUsername] = useState(i.username);
  const [key, setKey] = useState("");
  const qbit = i.kind === "qbittorrent" || i.kind === "rtorrent";   // torrent clients log in with a username and password
  const [busy, setBusy] = useState<"test" | "sync" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dirty = name !== i.name || url !== i.url || key !== "" || username !== i.username;
  const running = i.sync.status === "running";

  const run = async (what: "test" | "sync", fn: () => Promise<void>) => {
    setBusy(what); setErr(null);
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const save = () => run("test", async () => {
    await instances.update(i.id, { name, url, apiKey: key, ...(qbit ? { username } : {}) });
    setKey("");
    await instances.test(i.id);
  });

  return (
    <li className="space-y-3 px-4 py-3">
      <div className={qbit ? "grid gap-3 md:grid-cols-[1fr_2fr_auto]" : "grid gap-3 md:grid-cols-[1fr_2fr_1.5fr_auto]"}>
        <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Field label="URL" placeholder={placeholder[i.kind]} value={url} onChange={(e) => setUrl(e.target.value)} />
        {!qbit && (
          <Field
            label="API key" type="password" autoComplete="off" value={key}
            placeholder={i.hasKey ? "Saved. Type to replace" : ""}
            onChange={(e) => setKey(e.target.value)}
          />
        )}
        <div className="flex items-end gap-3 pb-1.5">
          <Toggle label="Enabled" checked={i.enabled} onChange={(v) => void instances.update(i.id, { enabled: v })} />
          <Button variant="danger" aria-label={`Remove ${i.name}`} onClick={() => void instances.remove(i.id)}>
            <Trash2 size={14} />
          </Button>
        </div>
      </div>
      {qbit && (
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Username" autoComplete="off" value={username} placeholder={i.kind === "rtorrent" ? "Leave empty if it has no login" : "Leave empty if this address is whitelisted"} onChange={(e) => setUsername(e.target.value)} />
          <Field
            label="Password" type="password" autoComplete="off" value={key}
            placeholder={i.hasKey ? "Saved. Type to replace" : ""}
            onChange={(e) => setKey(e.target.value)}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!dirty || busy !== null} onClick={() => void save()}>Save &amp; test</Button>
        <Button disabled={busy !== null || dirty || (!i.hasKey && !qbit)} onClick={() => void run("test", () => instances.test(i.id))}>
          <Plug size={14} /> Test
        </Button>
        {(i.kind === "sonarr" || i.kind === "radarr") && (
          <Button disabled={busy !== null || running || dirty || !i.reachable} onClick={() => void run("sync", () => instances.sync(i.id))}>
            <RefreshCw size={14} className={running ? "animate-spin" : ""} /> {running ? "Syncing" : "Sync library"}
          </Button>
        )}
        <ConnBadge i={i} />
        {running && <span className="text-muted tnum">{i.sync.stage} {i.sync.total ? `${i.sync.done.toLocaleString()} / ${i.sync.total.toLocaleString()}` : ""}</span>}
        {!running && i.counts.files > 0 && <span className="text-muted tnum">{i.counts.media.toLocaleString()} titles · {i.counts.files.toLocaleString()} files</span>}
        {i.sync.status === "failed" && <Badge tone="bad">Sync failed: {i.sync.error}</Badge>}
        {err && <Badge tone="bad">{err}</Badge>}
      </div>
    </li>
  );
}

function Section({ kind, title, hint }: { kind: Kind; title: string; hint?: string }) {
  const { items } = useInstances();
  const list = items.filter((i) => i.kind === kind);
  return (
    <Card className="mb-4">
      <CardHeader
        title={title}
        subtitle={hint ?? `${list.length} configured`}
        action={<Button variant="primary" onClick={() => void instances.add(kind)}><Plus size={14} /> Add</Button>}
      />
      {list.length === 0 ? (
        <Empty title={`No ${title} instances`} hint="Add one to connect it." />
      ) : (
        <ul className="divide-y divide-line">{list.map((i) => <InstanceRow key={i.id} i={i} />)}</ul>
      )}
    </Card>
  );
}

export default function Settings() {
  const { error } = useInstances();
  const { mode, reload } = useAuthMode();
  return (
    <>
      <PageHeader title="Settings" subtitle="API keys are stored on the server and never sent back to the browser." />
      {error && <p className="mb-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-bad">Cannot reach the API: {error}</p>}
      <Section kind="sonarr" title="Sonarr" />
      <Section kind="radarr" title="Radarr" />
      <Section kind="bazarr" title="Bazarr" />
      <Section kind="qbittorrent" title="qBittorrent" hint="Read-only. Used to show whether a replacement is downloading or seeding. Librarrian never changes anything in qBittorrent." />
      <Section kind="rtorrent" title="rTorrent" hint="Read-only, over XML-RPC (the /RPC2 address Sonarr and Radarr use). Used the same way as qBittorrent. Librarrian never changes anything in rTorrent." />
      <SearchLimitsCard />
      <LanguageProfilesCard />
      <FeaturesCard />
      <WebhooksCard />
      <PathMaps />
      {mode !== "setup" && <AccessCard mode={mode} onChange={reload} />}
    </>
  );
}
