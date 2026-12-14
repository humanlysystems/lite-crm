import { auditDetailJson } from "../audit";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";

export type RecordTable = "leads" | "contacts" | "companies" | "deals";

/** Column values for an UPDATE. Keys are column names chosen by our own code, never by request input. */
export type ColumnValues = Record<string, string | number | null>;

export interface VersionedUpdate {
  table: RecordTable;
  id: string;
  expectedVersion: number;
  set: ColumnValues;
  actorId: string;
  audit: { action: string; objectType: string; detail: Record<string, unknown> };
  /** Extra condition the row must meet, e.g. "status != 'converted'". Written by our code only. */
  extraWhere?: string;
  /**
   * Rows that belong to this write (stage history, closures, PoC changes). Each must apply only when the
   * update did: build it with `ifWritten(table, id, writeId)` in its WHERE clause.
   */
  followUps?: (writeId: string, at: string) => D1PreparedStatement[];
}

/** A WHERE condition (our own SQL) plus its binds, appended to INSERT … SELECT … WHERE statements. */
export interface Guard {
  sql: string;
  binds: (string | number | null)[];
}

/** SQL fragment + binds that hold only when the record carries this write's id. */
export function ifWritten(table: RecordTable, id: string, writeId: string): Guard {
  return { sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND last_write_id = ?)`, binds: [id, writeId] };
}

/** An audit row that is written only when the guard holds, for audit entries other than the main one. */
export function guardedAuditStatement(
  db: D1Database,
  guard: Guard,
  entry: { actorId: string; action: string; objectType: string; objectId: string; detail: Record<string, unknown> },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
    )
    .bind(newId(), nowIso(), entry.actorId, entry.action, entry.objectType, entry.objectId, auditDetailJson(entry.detail), ...guard.binds);
}

const COLUMN = /^[a-z_]+$/;

/**
 * The write every editable CRM record goes through (design §3): bump `version`, stamp a fresh
 * `last_write_id`, and only then let the audit row in. The audit INSERT checks the write id, so a stale
 * write (zero rows updated) leaves no audit entry, in the same atomic batch.
 * Returns the new version. Throws 404 when the row is gone, 409 `stale` when someone else saved first.
 */
export async function versionedUpdate(db: D1Database, update: VersionedUpdate): Promise<number> {
  const writeId = newId();
  const at = nowIso();
  const columns = Object.keys(update.set);
  for (const c of columns) if (!COLUMN.test(c)) throw new Error(`bad column name ${c}`);

  const assignments = [...columns.map((c) => `${c} = ?`), "version = version + 1", "last_write_id = ?", "updated_at = ?", "updated_by = ?"];
  const where = `id = ? AND version = ?${update.extraWhere ? ` AND (${update.extraWhere})` : ""}`;
  const updateStatement = db
    .prepare(`UPDATE ${update.table} SET ${assignments.join(", ")} WHERE ${where}`)
    .bind(...columns.map((c) => update.set[c]!), writeId, at, update.actorId, update.id, update.expectedVersion);

  const auditStatement = db
    .prepare(
      `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ${update.table} WHERE id = ? AND last_write_id = ?)`,
    )
    .bind(newId(), at, update.actorId, update.audit.action, update.audit.objectType, update.id, auditDetailJson(update.audit.detail), update.id, writeId);

  const followUps = update.followUps?.(writeId, at) ?? [];
  const [result] = await runMappingUniqueErrors(db, [updateStatement, ...followUps, auditStatement]);
  if (result!.meta.changes === 0) {
    const exists = await db.prepare(`SELECT 1 AS yes FROM ${update.table} WHERE id = ?`).bind(update.id).first();
    if (!exists) throw new AppError(404, "not_found", "Not found.");
    throw staleError();
  }
  return update.expectedVersion + 1;
}

export const staleError = () =>
  new AppError(409, "stale", "Someone else changed this record while you were editing. Reload to see their changes.");

const UNIQUE_MESSAGES: Record<string, AppError> = {
  "contacts.email": new AppError(409, "email_taken", "A contact with this email already exists."),
  "companies.domain": new AppError(409, "domain_taken", "A company with this domain already exists."),
  "deals.source_lead_id": new AppError(409, "already_converted", "This lead has already been converted."),
};

/** Runs a batch and turns our partial-unique-index violations into 409s with a message people understand. */
export async function runMappingUniqueErrors(db: D1Database, statements: D1PreparedStatement[]): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const [column, appError] of Object.entries(UNIQUE_MESSAGES)) {
      if (message.includes("UNIQUE constraint failed") && message.includes(column)) throw appError;
    }
    throw error;
  }
}

/** The columns whose value differs, for the audit detail and to skip no-op writes. */
export function changedFields(before: ColumnValues, after: ColumnValues): ColumnValues {
  const changed: ColumnValues = {};
  for (const [key, value] of Object.entries(after)) if (before[key] !== value) changed[key] = value;
  return changed;
}

/**
 * Audit detail for an edit: which fields changed, plus owner and status moves in full so the timeline can
 * say "Owner changed from Sam to Alex". Field values stay out: the audit log is not a copy of the record. Custom fields
 * are named by withCustomFieldNames (src/crm/custom-fields.ts), not as the one custom_values column.
 */
export function changeDetail(previousOwnerId: string | null, changed: ColumnValues, previousStatus?: string): Record<string, unknown> {
  const detail: Record<string, unknown> = { fields: Object.keys(changed).filter((k) => k !== "owner_id" && k !== "status" && k !== "custom_values") };
  if ("owner_id" in changed) detail.owner = { from: previousOwnerId, to: changed.owner_id };
  if ("status" in changed) detail.status = { from: previousStatus, to: changed.status };
  return detail;
}
