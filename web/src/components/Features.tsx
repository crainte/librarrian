import { useEffect, useState } from "react";
import { Card, CardHeader, Toggle } from "@/components/ui";
import { getFeatures, saveFeatures, type Features } from "@/lib/data";

/** Switches for features that change files on disk. All start off. */
export default function FeaturesCard() {
  const [f, setF] = useState<Features | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { getFeatures().then(setF, (e: Error) => setErr(e.message)); }, []);
  const set = async (change: Partial<Features>) => {
    setErr(null);
    try { setF(await saveFeatures(change)); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card className="mb-4">
      <CardHeader title="Features" subtitle="Off by default. Turning one on only makes its button available on Issues; nothing runs until you confirm it there." />
      <div className="px-4 py-3">
        <div className="flex items-center gap-3">
          <Toggle checked={f?.hardlink ?? false} onChange={(v) => void set({ hardlink: v })} label="Hardlink fix" />
          <span className="font-semibold">Hardlink fix</span>
        </div>
        <p className="mt-1 text-muted">Replaces a library copy of a torrent file with a hardlink, so the data is stored once. Each file is checked for write access, the same disk and identical contents before it is touched.</p>
      </div>
      <div className="border-t border-line px-4 py-3">
        <div className="flex items-center gap-3">
          <Toggle checked={f?.defaultAudio ?? false} onChange={(v) => void set({ defaultAudio: v })} label="Default audio fix" />
          <span className="font-semibold">Default audio fix</span>
        </div>
        <p className="mt-1 text-muted">Makes an MKV start in the title's original language by changing its track flags in place. Nothing is re-encoded. Files shared with a seeding torrent, or whose seeding state is unclear, are never changed. The old flags are kept.</p>
      </div>
      <div className="border-t border-line px-4 py-3">
        <div className="flex items-center gap-3">
          <Toggle checked={f?.trash ?? false} onChange={(v) => void set({ trash: v })} label="Trash fix" />
          <span className="font-semibold">Trash fix</span>
        </div>
        <p className="mt-1 text-muted">Moves unknown videos into a hidden .librarrian-trash folder inside the library root. Nothing is deleted, and each file can be restored from Issues. Needs write access to the library.</p>
      </div>
      <div className="border-t border-line px-4 py-3">
        <div className="flex items-center gap-3">
          <Toggle checked={f?.torrentRemove ?? false} onChange={(v) => void set({ torrentRemove: v })} label="Torrent removal" />
          <span className="font-semibold">Torrent removal</span>
        </div>
        <p className="mt-1 text-muted">Removes torrents that match your cleanup rules from rTorrent. Downloaded files stay on disk. Each torrent is checked against rTorrent again just before it is removed, and a run removes at most 25.</p>
      </div>
      {err && <p className="px-4 pb-3 text-bad">{err}</p>}
    </Card>
  );
}
