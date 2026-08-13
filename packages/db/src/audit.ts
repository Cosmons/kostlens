import { auditLog } from "./schema.js";
import type { Db } from "./client.js";
import type { AuditAction } from "@kostlens/shared";

/**
 * The list itself lives in @kostlens/shared, because the screen that turns
 * these into sentences is in the browser bundle and cannot import this package.
 * Re-exported here so the two writing sides keep importing it from where they
 * always did.
 */
export type { AuditAction };

export interface AuditEntry {
  organizationId: string;
  /** Absent on organization actions, which belong to no project. */
  projectId?: string | null;
  actorUserId?: string | null;
  /**
   * Empty when the author is unknown, with no invented sentinel.
   *
   * Today every human action arrives here with an author: the team ones that
   * no hook hands it to read the session off the request (see
   * callerFromRequest in @kostlens/auth). The field still accepts empty
   * because that read can fail (a call outside an HTTP request, a script for
   * instance), and in that case the row still establishes WHAT and WHEN, which
   * is half the investigation. What it must not do is let the screen fake an
   * attribution that does not exist: it writes "Someone", not a guessed name.
   */
  actorEmail: string;
  action: AuditAction;
  /** Readable name of the target, stored now because it may stop existing. */
  target?: string;
  details?: Record<string, unknown>;
}

/**
 * Writes one row of the log, and NEVER brings down the action it records.
 *
 * The choice is uncomfortable and worth explaining. If the write failed
 * together with the action, a database hiccup would stop someone from revoking
 * a leaked key: the log would become a second way for the product to break, at
 * the moment it most needs to work. So the action goes through and the failure
 * goes to the server log, loudly, for the OPERATOR to see.
 *
 * What holds this choice up is the audience: this record exists to answer "who
 * touched this?" inside the company. It is not evidence for an external audit
 * and carries no regulatory requirement. The day it does, the trade-off
 * changes and this becomes a transaction alongside the action.
 */
export async function recordAudit(db: Db, entry: AuditEntry): Promise<void> {
  try {
    await db.insert(auditLog).values({
      organizationId: entry.organizationId,
      projectId: entry.projectId ?? null,
      actorUserId: entry.actorUserId ?? null,
      actorEmail: entry.actorEmail,
      action: entry.action,
      target: entry.target ?? "",
      details: entry.details ?? null,
    });
  } catch (err) {
    console.error("[audit] failed to write", entry.action, entry.target, err);
  }
}
