import { currentApiCall } from "./api/call-context";
import { newId } from "./lib/ids";
import { nowIso } from "./lib/time";

interface AuditEntry {
  actorId: string | null;
  action: string;
  objectType?: string;
  objectId?: string;
  // Never put tokens, passwords or full message bodies in detail.
  detail?: Record<string, unknown>;
}

/**
 * An audit row's detail as stored. A change made through the records API names its key, shown as
 * "Dana Reyes via Accounting sync". Every INSERT INTO audit_log on a path the API reaches goes through this.
 */
export function auditDetailJson(detail: Record<string, unknown> | undefined): string {
  const apiCall = currentApiCall();
  return JSON.stringify(apiCall ? { ...detail, apiKey: apiCall.key } : (detail ?? {}));
}

/** Returns a prepared statement so callers can put the audit row in the same batch as the change. */
export function auditStatement(db: D1Database, entry: AuditEntry): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(newId(), nowIso(), entry.actorId, entry.action, entry.objectType ?? null, entry.objectId ?? null, auditDetailJson(entry.detail));
}

/**
 * As auditStatement, but the row is written only if the statement just before it in the same batch changed
 * exactly one row (SQLite's changes()). The change and its audit row then commit together or not at all.
 */
export function auditStatementAfterChange(db: D1Database, entry: AuditEntry): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1")
    .bind(newId(), nowIso(), entry.actorId, entry.action, entry.objectType ?? null, entry.objectId ?? null, auditDetailJson(entry.detail));
}
