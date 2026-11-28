import { useState, type FormEvent } from "react";
import { Badge, Button, Card, CardHeader, Field } from "@/components/ui";
import { auth, type AuthMode } from "@/lib/auth";

/** Settings card: change the shared password, or turn the sign-in off (or back on). */
export default function AccessCard({ mode, onChange }: { mode: AuthMode; onChange: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);

  const run = async (fn: () => Promise<unknown>, done: string, after?: () => void) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setCurrent(""); setNext(""); setAgain(""); setConfirmOff(false);
      setMsg({ ok: true, text: done });
      after?.();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (next !== again) return setMsg({ ok: false, text: "The two new passwords do not match." });
    void run(() => (mode === "password" ? auth.changePassword(current, next) : auth.enable(next)), mode === "password" ? "Password changed. Other browsers were signed out." : "Sign-in is on.", onChange);
  };

  return (
    <Card className="mb-4">
      <CardHeader
        title="Access"
        subtitle="One shared password for the whole app. Webhooks from Sonarr and Radarr use their own secret and are not affected."
        action={<Badge tone={mode === "password" ? "ok" : "warn"}>{mode === "password" ? "Password required" : "No sign-in"}</Badge>}
      />
      <form onSubmit={submit} className="space-y-3 px-4 py-3">
        {mode === "none" && <p className="text-warn">Anyone who can reach this address can use Librarrian, including the fixes that delete files. Only leave it like this if something in front of it, such as a reverse proxy, asks for a login.</p>}
        <div className="grid gap-3 md:grid-cols-3">
          {mode === "password" && <Field label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />}
          <Field label={mode === "password" ? "New password" : "Password"} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          <Field label="Repeat" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={busy || !next || (mode === "password" && !current)}>{mode === "password" ? "Change password" : "Turn sign-in on"}</Button>
          {mode === "password" && !confirmOff && <Button type="button" disabled={busy} onClick={() => setConfirmOff(true)}>Turn sign-in off</Button>}
          {msg && <span className={msg.ok ? "text-ok" : "text-bad"} role="status">{msg.text}</span>}
        </div>
        {mode === "password" && confirmOff && (
          <div className="rounded-md border border-bad/30 bg-bad/5 p-3">
            <p className="text-bad">Turn the password off? Everyone who can reach this address will have full access. Type the current password to confirm.</p>
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <div className="w-56"><Field label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></div>
              <Button type="button" variant="danger" disabled={busy || !current} onClick={() => void run(() => auth.disable(current), "Sign-in is off.", onChange)}>Turn off</Button>
              <Button type="button" onClick={() => { setConfirmOff(false); setCurrent(""); }}>Cancel</Button>
            </div>
          </div>
        )}
      </form>
    </Card>
  );
}
