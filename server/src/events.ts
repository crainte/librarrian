import { db } from "./db.ts";

export type EventCategory = "job" | "instance" | "rule" | "paths" | "fix" | "hook";
export type EventStatus = "info" | "ok" | "failed";

/** Append one line to the history. Never throws: failing to log must not break the action being logged. */
export function logEvent(category: EventCategory, title: string, opts: { detail?: string | null; status?: EventStatus; instance?: string | null; trigger?: string } = {}) {
  try {
    db.prepare("INSERT INTO events (at, category, title, detail, status, instance_name, trigger) VALUES (?,?,?,?,?,?,?)")
      .run(new Date().toISOString(), category, title, opts.detail ?? null, opts.status ?? "info", opts.instance ?? null, opts.trigger ?? "manual");
  } catch (e) {
    console.error("could not log event", e);
  }
}

const EVENT_COUNT = db.prepare("SELECT COUNT(*) AS n FROM events WHERE (@category IS NULL OR category = @category)");
const EVENT_PAGE = db.prepare(`SELECT id, at, category, title, detail, status, instance_name AS instanceName, trigger FROM events
                               WHERE (@category IS NULL OR category = @category) ORDER BY id DESC LIMIT @limit OFFSET @offset`);

export function recentEvents(limit: number, offset: number, category?: string) {
  const cat = category ?? null;
  // SAFETY: the shape is the COUNT(*) query above.
  const total = (EVENT_COUNT.get({ category: cat }) as { n: number }).n;
  const items = EVENT_PAGE.all({ category: cat, limit, offset });
  return { total, items };
}
