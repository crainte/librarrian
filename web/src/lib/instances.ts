import { useSyncExternalStore } from "react";

export type Kind = "sonarr" | "radarr" | "bazarr" | "qbittorrent" | "rtorrent";

export interface Instance {
  id: string;
  kind: Kind;
  name: string;
  url: string;
  username: string;
  enabled: boolean;
  hasKey: boolean;
  reachable: boolean | null;
  version: string | null;
  error: string | null;
  testedAt: string | null;
  sync: { status: "idle" | "running" | "ok" | "failed"; stage: string | null; done: number; total: number; startedAt: string | null; finishedAt: string | null; error: string | null };
  counts: { media: number; files: number };
  audit: { status: "idle" | "running" | "ok" | "failed"; done: number; total: number; skipped: number; startedAt: string | null; finishedAt: string | null; error: string | null; openFindings: number };
}

export interface Store { items: Instance[]; loaded: boolean; error: string | null }

let state: Store = { items: [], loaded: false, error: null };
const listeners = new Set<() => void>();
const emit = (patch: Partial<Store>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { "Content-Type": "application/json" } });
  if (!res.ok && res.status !== 409) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
  return res.status === 204 ? (undefined as T) : res.json();
}

export async function refresh() {
  try {
    emit({ items: await api<Instance[]>("/instances"), loaded: true, error: null });
  } catch (e) {
    emit({ loaded: true, error: (e as Error).message });
  }
}

const replace = (i: Instance) => emit({ items: state.items.map((x) => (x.id === i.id ? i : x)) });

export const instances = {
  async add(kind: Kind) {
    const i = await api<Instance>("/instances", { method: "POST", body: JSON.stringify({ kind }) });
    emit({ items: [...state.items, i] });
  },
  async update(id: string, patch: { name?: string; url?: string; apiKey?: string; username?: string; enabled?: boolean }) {
    replace(await api<Instance>(`/instances/${id}`, { method: "PATCH", body: JSON.stringify(patch) }));
  },
  async remove(id: string) {
    await api(`/instances/${id}`, { method: "DELETE" });
    emit({ items: state.items.filter((x) => x.id !== id) });
  },
  async test(id: string) {
    replace(await api<Instance>(`/instances/${id}/test`, { method: "POST" }));
  },
  async sync(id: string) {
    replace(await api<Instance>(`/instances/${id}/sync`, { method: "POST" }));
  },
  async audit(id: string) {
    replace(await api<Instance>(`/instances/${id}/audit`, { method: "POST" }));
  },
};

// Poll fast while any sync runs, slowly otherwise. Only while someone is subscribed.
let timer: ReturnType<typeof setTimeout> | undefined;
async function tick() {
  await refresh();
  const busy = state.items.some((i) => i.sync.status === "running" || i.audit.status === "running");
  timer = setTimeout(tick, busy ? 1500 : 20000);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (listeners.size === 1) void tick();
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) clearTimeout(timer);
  };
}

export function useInstances(): Store {
  return useSyncExternalStore(subscribe, () => state);
}
