import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink, MoreHorizontal } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import PageHeader from "@/components/PageHeader";
import { Badge, Button, Card, Empty, FilterRow, FilterSelect, cx } from "@/components/ui";
import { ago, api } from "@/lib/api";
import { defaultTrack, isLanguage } from "@/lib/lang";
import { addIgnore, fetchGroupItems, getTrash, restoreTrash, useActivityKey, type TrashItem, planFix, recheckGroup, removeIgnore, runFix, useGroups, useIgnores, useRuleCounts, type ApiFinding, type FindingGroup, type FixLine, type FixPlan, type FixResult } from "@/lib/data";
import { refresh, useInstances } from "@/lib/instances";

const PAGE = 40;
const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(0)} MB`);
const mins = (s: number) => `${Math.round(s / 60)} min`;
const list = (a: string[]) => (a.length ? a.join(", ") : "none");
const base = (p: string) => p.split("/").pop() ?? p;

// Rules where the reason just repeats the file name and a fact, so a row shows the file and the fact only.
const FILE_ROWS = new Set(["missing-file", "empty-file", "unreadable-media", "wrong-container", "not-hardlinked", "original-audio", "default-audio", "no-subtitles", "orphan-file"]);

/** Rule-specific fact shown at the right of a row. */
const fact = (f: ApiFinding): string | null => {
  if (f.checkId === "default-audio") {
    const d = f.probe ? defaultTrack(f.probe.audio) : null;
    return d ? `default: ${d.lang}` : "not probed";
  }
  if ((f.checkId !== "original-audio" && f.checkId !== "no-subtitles") || !f.details) return null;
  const langs = f.probe ? f.probe.audio.map((a) => a.lang) : f.details.audio;
  return `audio: ${list(langs)} · ${f.probe ? "ffprobe ✓" : "not probed"}`;
};

const chan = (c: number | null, layout: string | null) => (layout ?? (c === 1 ? "mono" : c === 2 ? "stereo" : c ? `${c}ch` : ""));

/** What ffprobe itself read from the file. For audio findings, tracks are listed so the finding can be judged by eye. */
function Probe({ f }: { f: ApiFinding }) {
  const p = f.probe;
  const want = f.details?.originalLanguage;
  if (!p) return <p className="mt-3 border-t border-line pt-2 text-muted">ffprobe: not probed. Librarrian could not read this file, or has not audited it since probing was added.</p>;
  const v = p.video[0];
  return (
    <div className="mt-3 border-t border-line pt-2">
      <p className="mb-1 text-muted">ffprobe results:</p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5">
        <dt className="text-muted">container</dt><dd>{p.container}{p.durationSecs ? ` · ${mins(p.durationSecs)}` : ""}</dd>
        {v && <><dt className="text-muted">video</dt><dd>{v.codec}{v.width ? ` · ${v.width}×${v.height}` : ""}</dd></>}
      </dl>
      <p className="mb-0.5 mt-2 text-muted">Audio tracks ({p.audio.length})</p>
      {p.audio.length === 0 ? <p>none</p> : (
        <ul className="font-mono text-[11px]">
          {p.audio.map((a) => (
            <li key={a.index} className="flex flex-wrap gap-x-3">
              <span className="text-muted">#{a.index}</span>
              <span className={isLanguage(want, a.lang) ? "font-semibold text-fg" : ""}>{a.lang}</span>
              <span>{a.codec}</span><span>{chan(a.channels, a.layout)}</span>
              {a.title && <span className="text-muted">“{a.title}”</span>}
              {a.default && <span className="text-info">default</span>}
            </li>
          ))}
        </ul>
      )}
      {p.subtitles.length === 0 && <p className="mt-2"><span className="text-muted">Subtitles (0): </span>none</p>}
      {p.subtitles.length > 0 && (
        <p className="mt-2"><span className="text-muted">Subtitles ({p.subtitles.length}): </span>
          {p.subtitles.map((s) => `${s.lang} ${s.codec}${s.forced ? " forced" : ""}`).join(", ")}</p>
      )}
    </div>
  );
}

/** Default-audio findings: the track the file starts with, and whether a torrent is seeding it. */
function AudioFacts({ f }: { f: ApiFinding }) {
  const audio = f.probe?.audio ?? [];
  const d = defaultTrack(audio);
  const a = f.audioFix;
  if (!a) return null;
  let torrent = "no";
  if (a.seed === "linked") torrent = `yes · ${a.torrent ?? ""}`;
  else if (a.seed === "unknown") torrent = "unknown";
  return (
    <dl className="mb-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5">
      <dt className="text-muted">default language</dt><dd>{d ? `${d.lang} (track ${audio.indexOf(d) + 1})` : "not read yet"}</dd>
      <dt className="text-muted">open torrent</dt><dd className="break-all">{torrent}</dd>
      {!a.fixable && <><dt className="text-muted">fix</dt><dd>can't fix: {a.why}</dd></>}
    </dl>
  );
}

type TorrentInfo = NonNullable<ApiFinding["torrent"]>;

/** Ratios are the good news here, so the higher the brighter. Unknown stays grey. */
const ratioTone = (r: number | null) => r === null ? "text-muted" : r >= 25 ? "text-accent font-bold" : r >= 10 ? "text-accent font-semibold" : r >= 5 ? "text-ok font-semibold" : r >= 2 ? "text-ok" : "text-fg";
const ratioText = (t: TorrentInfo) => (t.ratio === null ? "unknown" : t.ratio.toFixed(2));
const ageText = (t: TorrentInfo) => (t.ageDays === null ? "unknown" : `${t.ageDays.toFixed(1)} days`);

/** What the audit read from rTorrent for one torrent. Unknown values say so rather than showing zero. */
function TorrentDetails({ f }: { f: ApiFinding }) {
  const t = f.torrent;
  if (!t) return <div className="mb-2 ml-5 rounded-md border border-line bg-surface p-3 text-[12px] text-muted">Audit details are cleared. Run the audit again to see them.</div>;
  const line = "grid grid-cols-[5rem_1fr] items-baseline gap-x-3";
  return (
    <div className="mb-2 ml-5 space-y-1 rounded-md border border-line bg-surface p-3 text-[12px]">
      <p className={line}><span className="text-muted">Ratio</span><span className={cx("tnum text-[15px]", ratioTone(t.ratio))}>{ratioText(t)}</span></p>
      <p className={line}><span className="text-muted">Age</span><span className="tnum">{ageText(t)} since completion</span></p>
      <p className={line}><span className="text-muted">Label</span><span>{t.label === null ? <span className="text-muted">unknown</span> : t.label || <span className="text-muted">none</span>}</span></p>
      <p className={line}><span className="text-muted">Rules</span><span className="flex flex-wrap gap-1">{t.matchedRules.map((r) => <Badge key={r} tone="muted">{r}</Badge>)}</span></p>
      <p className={line}><span className="text-muted">First seen</span><span>{ago(f.firstSeen)}</span></p>
    </div>
  );
}

/** The arr's own record of the file. Shown so a finding can be checked by eye. It is not a scan of the file. */
function Details({ f, arr }: { f: ApiFinding; arr: string }) {
  const d = f.details;
  const rows: [string, string][] = [];
  if (d) {
    rows.push(["original language", d.originalLanguage ?? "unknown"], ["audio tracks", list(d.audio)], ["embedded subtitles", list(d.subtitles)],
      ["video", [d.codec, d.quality].filter(Boolean).join(" · ") || "not reported"],
      ["size", d.size ? bytes(d.size) : "not reported"], ["runtime", d.runtimeSecs ? mins(d.runtimeSecs) : "not reported"]);
  }
  rows.push(["first seen", ago(f.firstSeen)]);
  return (
    <div className="mb-2 ml-5 rounded-md border border-line bg-surface p-3 text-[12px]">
      {f.audioFix && <AudioFacts f={f} />}
      {d && <p className="mb-2 text-muted">As reported by {arr}.</p>}
      {f.path && <p className="mb-2 break-all font-mono text-[11px] text-fg">{f.path}</p>}
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5">
        {rows.flatMap(([k, v]) => [<dt key={k} className="text-muted">{k}</dt>, <dd key={`${k}v`} className="break-all">{v}</dd>])}
      </dl>
      {(f.checkId === "original-audio" || f.checkId === "default-audio" || f.checkId === "unreadable-media" || f.checkId === "no-subtitles" || f.checkId === "profile-subtitles") && <Probe f={f} />}
    </div>
  );
}

function Row({ f, arr }: { f: ApiFinding; arr: string }) {
  const [more, setMore] = useState(false);
  const plain = FILE_ROWS.has(f.checkId) && f.path;
  const t = f.checkId === "torrent-cleanup" ? f.torrent : null;
  const right = t ? null : fact(f);
  const stuck = f.audioFix && !f.audioFix.fixable ? f.audioFix.why : null;
  return (
    <li>
      <button type="button" onClick={() => setMore(!more)} aria-expanded={more} className="flex w-full items-baseline gap-2 py-1.5 text-left hover:text-fg">
        <ChevronRight size={12} className={cx("shrink-0 self-center text-muted transition", more && "rotate-90")} aria-hidden />
        <span className={cx("min-w-0 flex-1 break-words", stuck && "text-muted")}>{t ? t.matchedRules.join(", ") : plain ? base(f.path ?? "") : f.reason}</span>
        {t && <span className="shrink-0 text-[11px] text-muted tnum"><span className={cx("text-[13px]", ratioTone(t.ratio))}>{ratioText(t)}</span> ratio · {ageText(t)}</span>}
        {right && <span className={cx("shrink-0 font-mono text-[11px]", stuck ? "text-muted" : "text-warn")}>{right}</span>}
        {stuck && <span className="shrink-0 rounded-md border border-line px-1.5 text-[11px] text-muted" title="Fix default audio will skip this file">can't fix · {stuck}</span>}
      </button>
      {more && (f.checkId === "torrent-cleanup" ? <TorrentDetails f={f} /> : <Details f={f} arr={arr} />)}
    </li>
  );
}

export const sevTone = { critical: "bad", high: "warn", medium: "info", low: "muted" } as const;

/** One sentence stating the rule for this title. Original audio names the title and puts the expected language in white. */
function headline(g: FindingGroup, why: string | undefined, items: ApiFinding[] | null): ReactNode {
  const lang = items?.[0]?.details?.originalLanguage;
  if (g.checkId === "original-audio" && lang) {
    const L = <strong className="font-semibold text-fg">{lang}</strong>;
    return <>{g.location} is expected in {L}, but {g.count === 1 ? "this file has" : `these ${g.count.toLocaleString()} files have`} no {L} audio track.</>;
  }
  if (g.checkId === "torrent-cleanup") return <>Matches your cleanup rules. Preview only: nothing is removed from {g.instanceName}.</>;
  return why ?? g.sampleReason;
}

type FixState =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "confirm"; plan: FixPlan }
  | { step: "terminal"; plan: FixPlan }
  | { step: "error"; message: string };

/** Preview what a fix will do. Nothing is sent until the person presses the confirm button, which names what it will do. */
function FixPanel({ state, setState, onRun }: { state: FixState; setState: (s: FixState) => void; onRun: (p: FixPlan) => void }) {
  if (state.step === "idle" || state.step === "terminal") return null;
  const close = () => setState({ step: "idle" });
  const box = "mx-4 mb-3 rounded-md border p-3 text-[12px] ";
  if (state.step === "loading") return <div className={box + "border-line text-muted"}>Working out what this would do</div>;
  if (state.step === "error") {
    return <div className={box + "border-bad/40 bg-bad/5"}><p className="text-bad">{state.message}</p><Button className="mt-2" onClick={close}>Close</Button></div>;
  }
  const p = state.plan;
  return (
    <div className={box + (p.destructive ? "border-bad/40 bg-bad/5" : "border-line bg-surface")}>
      <p className="font-semibold">{p.destructive ? "This deletes files. " : ""}Here is what will happen in {p.instanceName}:</p>
      <ol className="mt-1 list-decimal pl-5">{p.steps.map((s) => <li key={s}>{s}</li>)}</ol>
      <p className="mb-0.5 mt-2 text-muted">{p.count.toLocaleString()} affected</p>
      <ul className="max-h-40 overflow-auto font-mono text-[11px]">
        {p.items.map((i) => <li key={i} className="truncate">{i}</li>)}
        {p.moreItems > 0 && <li className="text-muted">and {p.moreItems.toLocaleString()} more</li>}
      </ul>
      <ul className="mt-2 list-disc pl-5 text-muted">{p.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
      <div className="mt-3 flex gap-2">
        <Button variant={p.destructive ? "danger" : "primary"} onClick={() => onRun(p)}>{p.confirmLabel}</Button>
        <Button onClick={close}>Cancel</Button>
      </div>
    </div>
  );
}

const MARK = { cmd: "$", ok: "✓", failed: "✗", skipped: "–" } as const;
const TONE = { cmd: "text-accent", ok: "text-fg", failed: "text-bad", skipped: "text-muted" } as const;

/** The confirm panel turned into a terminal: runs the fix and prints each step as the server reports it. */
function Terminal({ g, plan, onFinish, onClose }: { g: FindingGroup; plan: FixPlan; onFinish: (r: FixResult) => void; onClose: () => void }) {
  const [lines, setLines] = useState<FixLine[]>([]);
  const [result, setResult] = useState<FixResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    runFix(g, plan.count, plan.fixId, (l) => setLines((x) => [...x, l])).then(
      (r) => { setResult(r); onFinish(r); },
      (e: Error) => { setError(e.message); onFinish({ ok: false, summary: e.message, lines: [] }); },
    );
    // Runs once per mount; the fix must never be sent twice.
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [lines.length, result, error]);
  const running = !result && !error;
  return (
    <div className="mx-4 mb-3 rounded-md border border-line bg-bg font-mono text-[11px]" role="log" aria-live="polite">
      <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-muted">
        <span className="truncate">$ {plan.name.toLowerCase()} · {plan.instanceName} · {g.location}</span>
        <span className="shrink-0">{running ? "running" : error || result?.ok === false ? "failed" : "done"}</span>
      </div>
      <div className="max-h-64 overflow-auto px-3 py-2">
        {lines.map((l, i) => <p key={`${i}${l.text}`} className={cx("break-words", TONE[l.status])}><span className="mr-2 text-muted">{MARK[l.status]}</span>{l.text}</p>)}
        {running && <p className="text-muted">working…</p>}
        {error && <p className="text-bad">✗ {error}</p>}
        {result && <p className={cx("mt-1 border-t border-line pt-1", result.ok ? "text-ok" : "text-bad")}>{result.summary}{result.remaining ? ` · ${result.remaining.toLocaleString()} still open in this group` : ""}</p>}
        <div ref={end} />
      </div>
      {!running && (
        <div className="flex items-center gap-3 border-t border-line px-3 py-1.5">
          <Button onClick={onClose}>{result?.remaining === 0 ? "Done" : "Close"}</Button>
          <Link to="/history" className="text-muted hover:text-fg">History</Link>
        </div>
      )}
    </div>
  );
}

/** Hide one title for one rule. Says what will be hidden and that it can be undone. */
function IgnorePanel({ g, onClose }: { g: FindingGroup; onClose: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      await addIgnore(g, note);
      void refresh();
    } catch (e) {
      setErr((e as Error).message); setBusy(false);
    }
  };
  return (
    <div className="mx-4 mb-3 rounded-md border border-line bg-surface p-3 text-[12px]">
      <p className="font-semibold">Ignore {g.location} for “{g.title}”?</p>
      <p className="mt-1 text-muted">
        This hides {g.count.toLocaleString()} {g.count === 1 ? "finding" : "findings"} here, and any new ones for this title and rule in {g.instanceName}.
        Nothing is changed in {g.instanceName}. You can undo it from the Ignored list at the bottom of this page.
      </p>
      <label className="mt-2 block text-muted">
        Why (optional, shown in the Ignored list and History)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="e.g. the arr has the wrong original language"
          className="mt-1 block w-full rounded-md border border-line bg-bg px-2 py-1.5 text-fg" />
      </label>
      {err && <p className="mt-2 text-bad">{err}</p>}
      <div className="mt-3 flex gap-2">
        <Button variant="primary" disabled={busy} onClick={() => void go()}>{busy ? "Working" : "Ignore"}</Button>
        <Button disabled={busy} onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}

function TrashList() {
  const key = useActivityKey();
  const [items, setItems] = useState<TrashItem[]>([]);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => { getTrash().then(setItems, () => setItems([])); }, [key, n]);
  if (items.length === 0) return null;
  const restore = async (i: TrashItem) => {
    setErr(null);
    try { await restoreTrash(i.id); setN((x) => x + 1); void refresh(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card className="mt-4">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <ChevronRight size={14} className={cx("shrink-0 text-muted transition", open && "rotate-90")} />
        <span className="font-semibold">Trash</span>
        <span className="text-muted tnum">{items.length} {items.length === 1 ? "file" : "files"}, {bytes(items.reduce((n, i) => n + i.size, 0))}</span>
      </button>
      {open && (
        <ul className="divide-y divide-line border-t border-line">
          {items.map((i) => (
            <li key={i.id} className="flex items-start gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold" title={i.name}>{i.name}</p>
                <p className="text-[11px] text-muted">{i.location} · {i.instanceName} · {bytes(i.size)} · moved {ago(i.at)}</p>
              </div>
              <Button onClick={() => void restore(i)}>Restore</Button>
            </li>
          ))}
          {err && <li className="px-4 py-2 text-bad" role="alert">{err}</li>}
        </ul>
      )}
    </Card>
  );
}

function IgnoredList() {
  const list = useIgnores();
  const [open, setOpen] = useState(false);
  if (list.length === 0) return null;
  return (
    <Card className="mt-4">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <ChevronRight size={14} className={cx("shrink-0 text-muted transition", open && "rotate-90")} />
        <span className="font-semibold">Ignored</span>
        <span className="text-muted tnum">{list.length} {list.length === 1 ? "title" : "titles"}, {list.reduce((n, i) => n + i.hidden, 0).toLocaleString()} findings hidden</span>
      </button>
      {open && (
        <ul className="divide-y divide-line border-t border-line">
          {list.map((i) => (
            <li key={i.id} className="flex items-start gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{i.location} <span className="font-normal text-muted">· {i.title ?? i.checkId} · {i.instanceName}</span></p>
                <p className="text-[11px] text-muted">{i.hidden > 0 ? `${i.hidden.toLocaleString()} hidden now` : "Nothing hidden right now"} · ignored {ago(i.createdAt)}{i.note ? ` · ${i.note}` : ""}</p>
              </div>
              <Button onClick={() => void removeIgnore(i.id).then(() => refresh())}>Restore</Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface MenuItem { label: string; hint?: string; href?: string; disabled?: boolean; onSelect?: () => void }

/** The quiet actions for a group. Closes on a pick, outside click or Escape. */
function MoreMenu({ items, label }: { items: MenuItem[]; label: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const row = "flex w-full items-center justify-between gap-3 whitespace-nowrap px-3 py-1.5 text-left hover:bg-raised disabled:opacity-50";
  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} aria-label={label} title="More actions" className="rounded-md border border-line p-1 text-muted hover:text-fg">
        <MoreHorizontal size={14} aria-hidden />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-20 mt-1 min-w-44 overflow-hidden rounded-md border border-line bg-surface py-1 shadow-lg">
          {items.map((i) => i.href ? (
            <a key={i.label} role="menuitem" href={i.href} target="_blank" rel="noreferrer" onClick={() => setOpen(false)} className={row}>
              {i.label} <ExternalLink size={11} className="text-muted" aria-hidden />
            </a>
          ) : (
            <button type="button" key={i.label} role="menuitem" title={i.hint} disabled={i.disabled} onClick={() => { setOpen(false); i.onSelect?.(); }} className={row}>{i.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The fix flow of one group: preview, terminal, and leaving once the fix has emptied the group. */
function useFixFlow(g: FindingGroup, open: boolean, setOpen: (o: boolean) => void, loaded: boolean, load: () => void) {
  const [fix, setFix] = useState<FixState>({ step: "idle" });
  // The finished run, kept so the group can stay on screen after its findings are gone, then leave when the person is done.
  const [finished, setFinished] = useState<FixResult | null>(null);
  const [leaving, setLeaving] = useState(false);
  const startFix = async (fixId: string) => {
    setFix({ step: "loading" });
    try {
      setFix({ step: "confirm", plan: await planFix(g, fixId) });
    } catch (e) {
      setFix({ step: "error", message: (e as Error).message });
    }
  };
  const run = (p: FixPlan) => {
    setFinished(null);
    setFix({ step: "terminal", plan: p });
    setOpen(true);
    if (!loaded) load();
  };
  // Finished with the terminal. A group the fix emptied shrinks to nothing and goes; one with findings left just closes it.
  const closeTerminal = () => {
    const gone = finished?.remaining === 0;
    setFix({ step: "idle" });
    setFinished(null);
    if (gone) { setLeaving(true); window.setTimeout(() => void refresh(), 320); return; }
    if (open) load();
    void refresh();
  };
  return { fix, setFix, finished, setFinished, leaving, startFix, run, closeTerminal };
}

function Group({ g, why, focus = false }: { g: FindingGroup; why?: string; focus?: boolean }) {
  const [open, setOpen] = useState(focus);
  const [items, setItems] = useState<ApiFinding[] | null>(null);
  const row = useRef<HTMLLIElement>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => { setItems(null); fetchGroupItems(g).then((r) => setItems(r.items), (e: Error) => setErr(e.message)); };
  const { fix, setFix, finished, setFinished, leaving, startFix, run, closeTerminal } = useFixFlow(g, open, setOpen, items !== null, load);
  const [ignoring, setIgnoring] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  // Links are named after the instances as called in Settings, so a second Sonarr (anime, 4K) stays distinguishable.
  // The server builds the Bazarr link from the first Bazarr by name, so the label uses the same one.
  const bazarrName = [...useInstances().items].filter((i) => i.kind === "bazarr").sort((x, y) => x.name.localeCompare(y.name))[0]?.name ?? "Bazarr";
  const recheck = async () => {
    setRechecking(true);
    setNote(null);
    try {
      const results = await recheckGroup(g);
      setNote({ text: results.map((r) => r.summary).join(" · "), bad: false });
      setItems(null);
      if (open) fetchGroupItems(g).then((r) => setItems(r.items), (e: Error) => setErr(e.message));
      void refresh();
    } catch (e) {
      setNote({ text: (e as Error).message, bad: true });
    } finally {
      setRechecking(false);
    }
  };
  // Arriving from a link: open the group, load its files and bring it into view.
  useEffect(() => {
    if (!focus) return;
    fetchGroupItems(g).then((r) => setItems(r.items), (e: Error) => setErr(e.message));
    row.current?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = () => {
    if (fix.step === "terminal") { if (finished) closeTerminal(); return; }
    const next = !open;
    setOpen(next);
    if (next && !items) fetchGroupItems(g).then((r) => setItems(r.items), (e: Error) => setErr(e.message));
  };

  return (
    <li ref={row} className={cx("grid grid-cols-[minmax(0,1fr)] transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none", leaving ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]", focus && "bg-accent/[0.04]")}>
      <div className={cx("min-h-0 min-w-0", leaving && "overflow-hidden")}>
      <div className="flex flex-col hover:bg-raised/40 sm:flex-row sm:items-start">
        <button type="button" onClick={toggle} aria-expanded={open} className="flex min-w-0 flex-1 items-start gap-3 px-4 py-3 text-left">
          <ChevronRight size={14} className={cx("mt-1 shrink-0 text-muted transition", open && "rotate-90")} />
          <span className="w-16 shrink-0 pt-0.5"><Badge tone={sevTone[g.severity]}>{g.severity}</Badge></span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{g.location} <span className="font-normal text-muted">· {g.title}{g.count > 1 ? ` · ${g.count.toLocaleString()} files` : ""}</span></p>
            {g.count === 1 && g.checkId !== "original-audio" && <p className="truncate text-muted">{g.sampleReason}</p>}
            <p className="mt-0.5 text-[11px] text-muted">{g.instanceName} · first seen {ago(g.firstSeen)}</p>
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-1.5 pb-3 pl-[3.25rem] pr-4 sm:p-3 sm:pl-0 sm:pr-3">
          {g.fixes.map((f) => (
            <button type="button" key={f.id} onClick={() => void startFix(f.id)} disabled={fix.step !== "idle" || f.unavailable !== null} title={f.unavailable ?? undefined} className="whitespace-nowrap rounded-md border border-accent/50 bg-accent/10 px-2 py-1 text-[11px] font-semibold text-accent hover:bg-accent/20 disabled:opacity-50 disabled:hover:bg-accent/10">
              {f.button}
            </button>
          ))}
          <MoreMenu
            label={`More actions for ${g.location}`}
            items={[
              ...(g.recheck ? [{ label: rechecking ? "Rechecking…" : "Recheck", hint: `Read ${g.location} from ${g.instanceName} again`, disabled: rechecking, onSelect: () => void recheck() }] : []),
              { label: "Ignore", hint: "Hide this group without changing anything in the arr", onSelect: () => setIgnoring(!ignoring) },
              ...(g.link ? [{ label: `Open in ${g.instanceName}`, href: g.link }] : []),
              ...(g.bazarrLink ? [{ label: `Open in ${bazarrName}`, href: g.bazarrLink }] : []),
            ]}
          />
        </div>
      </div>
      {note && <p className={cx("border-t border-line px-4 py-1.5 text-[11px]", note.bad ? "text-bad" : "text-muted")} role="status">{note.text}</p>}
      <FixPanel state={fix} setState={setFix} onRun={run} />
      {fix.step === "terminal" && <Terminal g={g} plan={fix.plan} onFinish={setFinished} onClose={closeTerminal} />}
      {ignoring && <IgnorePanel g={g} onClose={() => setIgnoring(false)} />}
      {open && (
        <div className="border-t border-line bg-bg/40 py-3 pl-12 pr-4">
          <p className="mb-2 text-muted">{headline(g, why, items)}</p>
          {err && <p className="text-bad">{err}</p>}
          {!items && !err && <p className="text-muted">Loading</p>}
          {items && <ul className="divide-y divide-line/60">{items.map((f) => <Row key={f.id} f={f} arr={g.instanceName} />)}</ul>}
          {items && g.count > items.length && <p className="mt-2 text-[11px] text-muted">Showing the first {items.length} of {g.count.toLocaleString()}.</p>}
        </div>
      )}
      </div>
    </li>
  );
}

export default function Issues() {
  const [offset, setOffset] = useState(0);
  const [params, setParams] = useSearchParams();
  // The dashboard links here with ?check=&instance=&group= so a finding opens its own group.
  const [check, setCheck] = useState<string | undefined>(params.get("check") ?? undefined);
  const focus = params.get("group");
  // The instance lives in the address (?instance=id) so the dashboard can link straight to one instance's issues.
  const instance = params.get("instance") ?? undefined;
  const { data, error } = useGroups(PAGE, offset, check, instance);
  const counts = useRuleCounts(instance);
  const { items: allInstances } = useInstances();
  const arrs = allInstances.filter((i) => i.kind === "sonarr" || i.kind === "radarr");
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  useEffect(() => {
    api<{ id: string; summary: string }[]>("/rules").then((r) => setSummaries(Object.fromEntries(r.map((x) => [x.id, x.summary]))), () => undefined);
  }, []);
  const all = counts.reduce((n, c) => n + c.count, 0);
  const total = data?.total ?? 0;
  const pick = (c?: string) => {
    setCheck(c);
    setOffset(0);
    if (focus) setParams(instance ? { instance } : {}, { replace: true });
  };
  const pickInstance = (id?: string) => {
    setParams(id ? { instance: id } : {}, { replace: true });
    setCheck(undefined);
    setOffset(0);
  };

  return (
    <>
      <PageHeader title="Issues" subtitle="Grouped by title, most severe first. Open a group to see each file and why it was raised." />
      {error && <p className="mb-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-bad">{error}</p>}
      <FilterRow label="Filter issues">
        {counts.length > 0 && (
          <FilterSelect aria-label="Rule" value={check ?? ""} onChange={(e) => pick(e.target.value || undefined)} className="!ml-0 min-w-56">
            <option value="">All rules ({all.toLocaleString()})</option>
            {counts.map((c) => <option key={c.checkId} value={c.checkId}>{c.title} ({c.count.toLocaleString()})</option>)}
          </FilterSelect>
        )}
        {arrs.length > 1 && (
          <FilterSelect aria-label="Instance" value={instance ?? ""} onChange={(e) => pickInstance(e.target.value || undefined)}>
            <option value="">All instances</option>
            {arrs.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </FilterSelect>
        )}
      </FilterRow>
      <Card>
        {!data ? (
          <Empty title="Loading" />
        ) : total === 0 ? (
          <Empty title="No open issues" hint="Run an audit from the Dashboard. Anything it finds will be listed here." />
        ) : (
          <>
            <ul className="divide-y divide-line">{data.items.map((g) => <Group key={`${g.checkId}${g.instanceId}${g.location}`} g={g} why={summaries[g.checkId]} focus={focus === g.location && (!check || check === g.checkId)} />)}</ul>
            {total > PAGE && (
              <div className="flex items-center justify-between border-t border-line px-4 py-2 text-muted">
                <span className="tnum">{offset + 1}–{Math.min(offset + PAGE, total)} of {total} groups</span>
                <div className="flex gap-2">
                  <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
                  <Button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
      <IgnoredList />
      <TrashList />
    </>
  );
}
