import { useEffect, useState } from "react";
import { Button, Card, CardHeader, NumberField } from "@/components/ui";
import { getSearchLimits, saveSearchLimits, type SearchLimits } from "@/lib/data";

/** How much one search may ask the arrs for. Small on purpose: private trackers punish heavy API use. */
export default function SearchLimitsCard() {
  const [saved, setSaved] = useState<SearchLimits | null>(null);
  const [batch, setBatch] = useState("5");
  const [days, setDays] = useState("7");
  const [tries, setTries] = useState("5");
  const [err, setErr] = useState<string | null>(null);
  const load = (l: SearchLimits) => { setSaved(l); setBatch(String(l.batch)); setDays(String(l.cooldownDays)); setTries(String(l.maxAttempts)); };
  useEffect(() => { getSearchLimits().then(load, (e: Error) => setErr(e.message)); }, []);
  const dirty = saved !== null && (Number(batch) !== saved.batch || Number(days) !== saved.cooldownDays || Number(tries) !== saved.maxAttempts);
  const save = async () => {
    setErr(null);
    try { load(await saveSearchLimits({ batch: Number(batch), cooldownDays: Number(days), maxAttempts: Number(tries) })); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card className="mb-4">
      <CardHeader title="Search limits" subtitle="Apply to the Search button on missing media and to the Backfill job. Only things that are already out are searched. An item that has been searched this many times without being found is excluded; see Backfill." />
      <div className="grid items-end gap-3 px-4 py-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_auto]">
        <div className="text-xs text-muted">
          <p>Items per search</p>
          <NumberField min={1} max={50} value={batch} onChange={setBatch} label="Items per search" className="flex" />
        </div>
        <div className="text-xs text-muted">
          <p>Don't repeat an item for (days)</p>
          <NumberField min={1} max={90} value={days} onChange={setDays} label="Days before repeating an item" className="flex" />
        </div>
        <div className="text-xs text-muted">
          <p>Give up after (tries)</p>
          <NumberField min={1} max={100} value={tries} onChange={setTries} label="Tries before giving up" className="flex" />
        </div>
        <Button variant="primary" className="py-2" disabled={!dirty} onClick={() => void save()}>Save</Button>
      </div>
      {err && <p className="px-4 pb-3 text-bad">{err}</p>}
    </Card>
  );
}
