import type { MiddlewareHandler } from "hono";
import { AppError } from "../lib/errors";
import { iso } from "../lib/time";
import type { AppEnv } from "../types";
import { STALE_AFTER_MS } from "./create";

export const RESTORING_CODE = "restoring";

export interface RunningRestore {
  startedAt: string;
  byName: string;
  backupCreatedAt: string;
}

/**
 * The restore that has the CRM read-only now, if any. One that crashed before its data went back stops counting
 * after STALE_AFTER_MS. Once its data is back ('restored') it counts until people erased since the backup are erased
 * again, however long that takes: lifting the pause earlier would show and change their restored records.
 */
export async function runningRestore(db: D1Database, now = new Date()): Promise<RunningRestore | null> {
  return db
    .prepare(
      `SELECT r.started_at AS startedAt, coalesce(u.name, '') AS byName, coalesce(b.created_at, '') AS backupCreatedAt
       FROM backup_restores r LEFT JOIN users u ON u.id = r.started_by LEFT JOIN backups b ON b.id = r.backup_id
       WHERE (r.status = 'running' AND r.started_at > ?) OR r.status = 'restored' ORDER BY r.started_at DESC LIMIT 1`,
    )
    .bind(iso(new Date(now.getTime() - STALE_AFTER_MS)))
    .first<RunningRestore>();
}

/** Signing in and out stay open, so nobody is locked out by a restore. */
const OPEN_DURING_RESTORE = ["/api/auth/"];

/** What stays readable while a restore erases people again: signing in, who is signed in, and the restore line. */
const READABLE_WHILE_ERASING = ["/api/auth/", "/api/me", "/api/backups/status", "/api/public-config", "/api/health"];

/**
 * True while a restore has put its data back but not yet erased again the people erased since the backup. Their
 * records are back in the tables until then, so nothing that reads records is answered.
 */
async function erasingAgain(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS yes FROM backup_restores WHERE status = 'restored' LIMIT 1").first()) !== null;
}

/**
 * While a restore runs the CRM is read-only (mock backups, frame 4): every change through the app, the records API,
 * signing pages, invoice payment and Stripe events is refused with one message. Reads go on, except in the last
 * moments while people erased since the backup are erased again (erasingAgain). Lead intake (web forms
 * at /f, POST /v1/leads, email) is let through: what it makes during a restore is kept (src/backups/restore.ts).
 */
export const pauseWritesDuringRestore: MiddlewareHandler<AppEnv> = async (c, next) => {
  const method = c.req.method;
  const path = c.req.path;
  const isRead = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const isLeadIntake = method === "POST" && path === "/v1/leads";
  if (isRead) {
    if (!READABLE_WHILE_ERASING.some((prefix) => path.startsWith(prefix)) && (await erasingAgain(c.env.DB))) {
      throw new AppError(503, RESTORING_CODE, "A backup is being restored. The CRM opens again when it finishes, usually in about a minute.");
    }
    return next();
  }
  if (isLeadIntake || OPEN_DURING_RESTORE.some((prefix) => path.startsWith(prefix))) return next();
  if (await runningRestore(c.env.DB)) {
    throw new AppError(503, RESTORING_CODE, "A backup is being restored. Changes are paused until it finishes, usually in about a minute.");
  }
  return next();
};
