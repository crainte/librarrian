import { AsyncLocalStorage } from "node:async_hooks";

/** One line of a running fix. `cmd` is a step being started; the rest are results. */
export interface LiveLine { status: "cmd" | "ok" | "failed" | "skipped"; text: string }

const sink = new AsyncLocalStorage<(line: LiveLine) => void>();

/** Run `fn` so that every line pushed to a live() array inside it is also passed to `onLine` as it happens. */
export const withLive = <T>(onLine: (line: LiveLine) => void, fn: () => Promise<T>): Promise<T> => sink.run(onLine, fn);

/** An array of result lines. Pushing to it also reports the line to whoever is watching this run, if anyone is. */
export function live<T extends { status: "ok" | "failed" | "skipped"; text: string }>(): T[] {
  const a: T[] = [];
  const push = a.push.bind(a);
  a.push = (...items: T[]) => {
    const out = sink.getStore();
    if (out) for (const i of items) out({ status: i.status, text: i.text });
    return push(...items);
  };
  return a;
}
