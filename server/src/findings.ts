import { createHash } from "node:crypto";
import { db } from "./db.ts";
import type { Severity } from "./rules.ts";

/** One problem to record. `subject` identifies what it is about (file id, episode id, a hash of a path...). */
export interface NewFinding {
  subject: number;
  mediaExtId?: number;
  location: string;
  path?: string;
  reason: string;
  /** Overrides the rule's configured severity upward only (e.g. a failed download escalates a medium rule to high). */
  escalateTo?: Severity;
}

const ORDER: Severity[] = ["low", "medium", "high", "critical"];
export const moreSevere = (a: Severity, b: Severity): Severity => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

/** Stable positive integer for things the arrs give no id for, such as a path or a download. */
export function hashId(s: string): number {
  return Number.parseInt(createHash("sha1").update(s).digest("hex").slice(0, 12), 16);
}

/**
 * Upsert one rule's findings and stamp as resolved anything this rule reported before but did not see now.
 * Only call this after the check ran to completion: a check that failed must not resolve anything.
 * With `only` (a series or movie id) or `folder` (a library folder name, for findings that have no title id) just
 * that title is in scope: findings for anything else are never resolved.
 */
export function recordFindings(instanceId: string, ruleId: string, severity: Severity, title: string, now: string, items: NewFinding[], only: number | null = null, folder: string | null = null, unknown: number[] = []) {
  const upsert = db.prepare(`INSERT INTO findings
      (instance_id, check_id, severity, media_ext_id, file_ext_id, title, location, reason, path, first_seen, last_seen, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT (instance_id, check_id, file_ext_id) DO UPDATE SET
        severity = excluded.severity, title = excluded.title, last_seen = excluded.last_seen, resolved_at = NULL,
        reason = excluded.reason, location = excluded.location, path = excluded.path`);
  db.exec("BEGIN");
  try {
    for (const f of items) {
      upsert.run(instanceId, ruleId, f.escalateTo ? moreSevere(severity, f.escalateTo) : severity, f.mediaExtId ?? null,
        f.subject, title, f.location, f.reason, f.path ?? null, now, now);
    }
    // A temporarily unreadable file must not be treated as fixed.
    const preserve = db.prepare("UPDATE findings SET last_seen = ? WHERE instance_id = ? AND check_id = ? AND file_ext_id = ? AND resolved_at IS NULL");
    for (const subject of unknown) preserve.run(now, instanceId, ruleId, String(subject));
    db.prepare("UPDATE findings SET resolved_at = ? WHERE instance_id = ? AND check_id = ? AND resolved_at IS NULL AND last_seen < ? AND (? IS NULL OR media_ext_id = ?) AND (? IS NULL OR location = ?)")
      .run(now, instanceId, ruleId, now, only, only, folder, folder);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** SQL: the finding on alias `a` is not under an ignored title. */
export const NOT_IGNORED = (a: string) =>
  `NOT EXISTS (SELECT 1 FROM ignores ig WHERE ig.instance_id = ${a}.instance_id AND ig.check_id = ${a}.check_id AND ig.location = ${a}.location)`;

/** SQL: the finding on alias `a` should be shown: its rule is on and its title is not ignored. */
export const VISIBLE = (a: string) =>
  `NOT EXISTS (SELECT 1 FROM rule_settings rs WHERE rs.rule_id = ${a}.check_id AND rs.enabled = 0) AND ${NOT_IGNORED(a)}`;
