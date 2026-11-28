import { Cron } from "croner";
import { db } from "./db.ts";
import { JOB_IDS, startJobs, type JobId } from "./jobs.ts";

/**
 * Scheduled runs of the jobs on the Jobs page. Off until a person turns one on, and each one runs the same code as the
 * Run button, on every eligible instance. A run missed while librarrian was stopped is not made up on start.
 */
export const TIMEZONE = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
/** No schedule may fire more often than this. A typo like "* * * * *" must not be able to hammer an arr or an indexer. */
const MIN_GAP_MS = 5 * 60_000;

const live = new Map<JobId, Cron>();

/** Null if the expression is acceptable, otherwise a sentence saying why not. Five fields only: minute to weekday. */
export function cronProblem(expr: string): string | null {
  if (expr.trim().split(/\s+/).length !== 5) return "Use five fields: minute, hour, day of month, month, day of week. Example: 0 3 * * * is every day at 03:00.";
  let c: Cron | null = null;
  try {
    c = new Cron(expr.trim(), { timezone: TIMEZONE, paused: true });
    const runs = c.nextRuns(12);
    if (runs.length === 0) return "That expression never fires.";
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].getTime() - runs[i - 1].getTime() < MIN_GAP_MS) return `That fires more often than every ${MIN_GAP_MS / 60000} minutes, which is not allowed.`;
    }
    return null;
  } catch (e) {
    return `Not a valid cron expression: ${(e as Error).message}`;
  } finally {
    c?.stop();
  }
}

interface Row { job_type: string; cron: string; enabled: number }
// SAFETY: the SELECT lists exactly the columns of Row.
const rowOf = (type: JobId): Row | undefined =>
  db.prepare("SELECT job_type, cron, enabled FROM schedules WHERE job_type = ?").get(type) as unknown as Row | undefined;

function apply(type: JobId) {
  live.get(type)?.stop();
  live.delete(type);
  const row = rowOf(type);
  if (!row || !row.enabled || cronProblem(row.cron)) return;
  live.set(type, new Cron(row.cron, { timezone: TIMEZONE, protect: true }, () => {
    try { startJobs(type, "schedule"); } catch (e) { console.log(`Scheduled ${type} could not start: ${(e as Error).message}`); }
  }));
}

export function listSchedules() {
  return JOB_IDS.map((type) => {
    const row = rowOf(type);
    return { type, cron: row?.cron ?? "", enabled: !!row?.enabled, nextRun: live.get(type)?.nextRun()?.toISOString() ?? null };
  });
}

export function setSchedule(type: JobId, cron: string, enabled: boolean) {
  const problem = cronProblem(cron);
  if (problem) throw new Error(problem);
  db.prepare("INSERT INTO schedules (job_type, cron, enabled) VALUES (?, ?, ?) ON CONFLICT (job_type) DO UPDATE SET cron = excluded.cron, enabled = excluded.enabled")
    .run(type, cron.trim(), enabled ? 1 : 0);
  apply(type);
}

export function startScheduler() {
  for (const t of JOB_IDS) apply(t);
}
