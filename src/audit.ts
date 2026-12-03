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

/** Returns a prepared statement so callers can put the audit row in the same batch as the change. */
export function auditStatement(db: D1Database, entry: AuditEntry): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(newId(), nowIso(), entry.actorId, entry.action, entry.objectType ?? null, entry.objectId ?? null, JSON.stringify(entry.detail ?? {}));
}
