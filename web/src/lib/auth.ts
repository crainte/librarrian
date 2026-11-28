import { useCallback, useEffect, useState } from "react";

export type AuthMode = "setup" | "password" | "none";
export interface AuthStatus { mode: AuthMode; authed: boolean }

const EXPIRED = "librarrian:auth-expired";

// Any call that comes back "sign in required" tells the gate to look again, wherever the call was made from.
const nativeFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const res = await nativeFetch(...args);
  if (res.status === 401) {
    const body = await res.clone().json().catch(() => null) as { code?: string } | null;
    if (body?.code === "login" || body?.code === "setup") window.dispatchEvent(new Event(EXPIRED));
  }
  return res;
};

async function post<T>(path: string, body?: unknown): Promise<T> {
  const res = await nativeFetch(`/api/auth/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export const auth = {
  setup: (password: string) => post<AuthStatus>("setup", { password }),
  setupWithoutPassword: () => post<AuthStatus>("setup", { disable: true }),
  login: (password: string) => post<AuthStatus>("login", { password }),
  logout: () => post<{ ok: true }>("logout"),
  changePassword: (current: string, next: string) => post<{ ok: true }>("password", { current, next }),
  disable: (password: string) => post<AuthStatus>("disable", { password }),
  enable: (password: string) => post<AuthStatus>("enable", { password }),
};

/** Where the app stands: loading, or the answer from the server. */
export function useAuth() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    nativeFetch("/api/auth/status").then((r) => r.json() as Promise<AuthStatus>).then((s) => { setStatus(s); setFailed(false); }, () => setFailed(true));
  }, []);
  useEffect(() => {
    load();
    window.addEventListener(EXPIRED, load);
    return () => window.removeEventListener(EXPIRED, load);
  }, [load]);
  return { status, failed, reload: load };
}
