import { useState, type FormEvent } from "react";
import Logo from "@/components/Logo";
import { Button, Field } from "@/components/ui";
import { auth, type AuthMode } from "@/lib/auth";

/** First-run setup and the sign-in screen. Shown instead of the app until the visitor is allowed in. */
export default function AuthScreen({ mode, onDone }: { mode: Exclude<AuthMode, "none">; onDone: () => void }) {
  const setup = mode === "setup";
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (setup && pw !== again) return setErr("The two passwords do not match.");
    void run(() => (setup ? auth.setup(pw) : auth.login(pw)));
  };

  return (
    <div className="flex min-h-full items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-surface p-6">
        <div className="flex items-center gap-2 text-base font-semibold"><Logo size={26} /> Librarrian</div>
        <div>
          <h1 className="text-[15px] font-semibold">{setup ? "Protect Librarrian" : "Sign in"}</h1>
          <p className="mt-1 text-muted">
            {setup ? "Choose one password for everyone who uses this. It can be changed later in Settings." : "Enter the password."}
          </p>
        </div>
        <Field label="Password" type="password" autoComplete={setup ? "new-password" : "current-password"} autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        {setup && <Field label="Repeat password" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />}
        {setup && <p className="text-[11px] text-muted">At least 8 characters.</p>}
        {err && <p className="text-bad" role="alert">{err}</p>}
        <Button variant="primary" type="submit" className="w-full justify-center py-2" disabled={busy || !pw}>{setup ? "Set password" : "Sign in"}</Button>
        {setup && (
          <div className="border-t border-line pt-4">
            <p className="text-muted">Something else already guards this address, such as a reverse proxy with its own login?</p>
            <Button type="button" className="mt-2" disabled={busy} onClick={() => void run(auth.setupWithoutPassword)}>Continue without a password</Button>
          </div>
        )}
      </form>
    </div>
  );
}
