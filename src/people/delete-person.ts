import { worksDealsSql } from "../auth/roles";
import { newId } from "../lib/ids";

/**
 * Deleting a person (Settings › People › Delete). Whoever has signed in keeps their row, marked deleted and
 * inactive, so their name stays on notes, invoices and the audit log; their live work moves to one recipient.
 * Someone who never signed in is then removed for good when nothing else points at their row.
 */

/** What a person owns that a deletion hands over: the counts the Delete sheet and the recipient's email show. */
export interface Holdings {
  deals: number;
  leads: number;
  contacts: number;
  companies: number;
  tasks: number;
  /** Web forms, API keys and inbound hooks whose new leads go to this person. */
  intake: number;
}

// The live records a deletion moves, one WHERE per kind. Won, lost and archived records, converted leads and done
// tasks are history: they keep the deleted person as owner.
const LIVE: Record<Exclude<keyof Holdings, "intake">, { table: string; where: string }> = {
  deals: { table: "deals", where: "owner_id = ?1 AND outcome = 'open' AND archived_at IS NULL" },
  leads: { table: "leads", where: "owner_id = ?1 AND status != 'converted' AND archived_at IS NULL" },
  contacts: { table: "contacts", where: "owner_id = ?1 AND archived_at IS NULL" },
  companies: { table: "companies", where: "owner_id = ?1 AND archived_at IS NULL" },
  tasks: { table: "activities", where: "owner_id = ?1 AND type = 'task' AND done_at IS NULL AND archived_at IS NULL" },
};
const INTAKE_TABLES = ["forms", "api_keys", "inbound_hooks"] as const;
const INTAKE_WHERE = "default_owner_id = ?1 AND archived_at IS NULL";

// Records whose owner change shows on their timeline, with the audit action their own edits use.
const AUDITED = [
  { kind: "deals", object: "deal" },
  { kind: "leads", object: "lead" },
  { kind: "contacts", object: "contact" },
  { kind: "companies", object: "company" },
] as const;
const VERSIONED = ["deals", "leads", "contacts", "companies"] as const;

export const holdingsTotal = (h: Holdings): number => Object.values(h).reduce((sum, n) => sum + n, 0);

export async function holdingsOf(db: D1Database, userId: string): Promise<Holdings> {
  const recordKinds = Object.keys(LIVE) as (keyof typeof LIVE)[];
  const intakeCount = INTAKE_TABLES.map((t) => `(SELECT COUNT(*) FROM ${t} WHERE ${INTAKE_WHERE})`).join(" + ");
  const columns = recordKinds.map((k) => `(SELECT COUNT(*) FROM ${LIVE[k].table} WHERE ${LIVE[k].where}) AS ${k}`);
  const row = await db.prepare(`SELECT ${[...columns, `${intakeCount} AS intake`].join(", ")}`).bind(userId).first<Holdings>();
  return row!;
}

export interface DeleteStamp {
  userId: string;
  actorId: string;
  at: string;
}

/**
 * The guarded UPDATE that marks the person deleted. It applies only when they aren't deleted already, aren't the
 * Admin doing it, and (when there is one) the recipient is still an active person who works deals. Every later
 * statement in the batch checks this row's stamp (appliedSql), so a refused deletion moves nothing.
 */
export function markDeletedStatement(db: D1Database, s: DeleteStamp, recipientId: string | null): D1PreparedStatement {
  const recipientOk = `(?4 IS NULL OR EXISTS (SELECT 1 FROM users r WHERE r.id = ?4 AND r.id != ?1 AND r.active = 1 AND r.deleted_at IS NULL AND ${worksDealsSql("r")}))`;
  return db
    .prepare(
      `UPDATE users SET active = 0, deleted_at = ?3, updated_at = ?3, updated_by = ?2,
              can_approve_invoices = 0, can_approve_documents = 0, can_apply_seal = 0
        WHERE id = ?1 AND id != ?2 AND deleted_at IS NULL AND ${recipientOk}`,
    )
    .bind(s.userId, s.actorId, s.at, recipientId);
}

// Same write-stamp idea as the user PATCH (src/routes/users.ts): D1 has no IF inside a batch.
const appliedSql = (first: number) => `EXISTS (SELECT 1 FROM users WHERE id = ?${first} AND deleted_at = ?${first + 1} AND updated_by = ?${first + 2})`;

/** Signs them out, removes their passkeys and unused sign-in links, and takes them off every deal team. */
export function cutAccessStatements(db: D1Database, s: DeleteStamp): D1PreparedStatement[] {
  const guarded = (sql: string) => db.prepare(`${sql} AND ${appliedSql(1)}`).bind(s.userId, s.at, s.actorId);
  return [
    guarded("UPDATE sessions SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL"),
    guarded("DELETE FROM passkeys WHERE user_id = ?1"),
    guarded("DELETE FROM login_tokens WHERE user_id = ?1 AND used_at IS NULL"),
    guarded("DELETE FROM deal_team WHERE user_id = ?1"),
  ];
}

/**
 * Moves every live record, open task and intake default from the deleted person to the recipient. Owner changes on
 * deals, leads, contacts and companies are audited first (while owner_id still names the old owner), so each
 * record's timeline reads "Owner changed from … when … was deleted". Moved records get a new version, so an edit
 * someone had open against the old owner conflicts instead of overwriting.
 */
export function transferStatements(db: D1Database, s: DeleteStamp, recipientId: string): D1PreparedStatement[] {
  // One audit id per moved record: this request's ULID time part plus 16 random hex digits. Hex digits are all in
  // the ULID alphabet, so the id sorts by time like every other; a ULID per row can't be made in one INSERT … SELECT.
  const auditTimePart = newId().slice(0, 10);
  const detail = JSON.stringify({ fields: [], owner: { from: s.userId, to: recipientId }, via: "person_deleted" });
  const guard = appliedSql(5);
  const audits = AUDITED.map(({ kind, object }) =>
    db
      .prepare(
        `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
         SELECT ?2 || hex(randomblob(8)), ?3, ?4, '${object}.updated', '${object}', id, ?8 FROM ${LIVE[kind].table}
          WHERE ${LIVE[kind].where} AND ${guard}`,
      )
      .bind(s.userId, auditTimePart, s.at, s.actorId, s.userId, s.at, s.actorId, detail),
  );
  // The recipient may already be on the team of a deal they now own; an owner is never a team row.
  const leaveOwnTeams = db
    .prepare(`DELETE FROM deal_team WHERE user_id = ?2 AND deal_id IN (SELECT id FROM deals WHERE ${LIVE.deals.where}) AND ${appliedSql(3)}`)
    .bind(s.userId, recipientId, s.userId, s.at, s.actorId);
  const moves = VERSIONED.map((kind) =>
    db
      .prepare(`UPDATE ${LIVE[kind].table} SET owner_id = ?2, updated_at = ?3, updated_by = ?4, version = version + 1 WHERE ${LIVE[kind].where} AND ${guard}`)
      .bind(s.userId, recipientId, s.at, s.actorId, s.userId, s.at, s.actorId),
  );
  // Activities carry no version: a task is edited whole, never against a stale copy of its owner.
  const tasks = db
    .prepare(`UPDATE activities SET owner_id = ?2, updated_at = ?3, updated_by = ?4 WHERE ${LIVE.tasks.where} AND ${guard}`)
    .bind(s.userId, recipientId, s.at, s.actorId, s.userId, s.at, s.actorId);
  const intake = INTAKE_TABLES.map((t) =>
    db.prepare(`UPDATE ${t} SET default_owner_id = ?2 WHERE ${INTAKE_WHERE} AND ${appliedSql(3)}`).bind(s.userId, recipientId, s.userId, s.at, s.actorId),
  );
  return [...audits, leaveOwnTeams, ...moves, tasks, ...intake];
}

/**
 * Removes the row of someone who never signed in. Fails with a foreign-key error when anything still points at
 * it (an invoice they were named on, a record created in their name); the caller then keeps the deleted row.
 */
export function eraseStatements(db: D1Database, userId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM login_tokens WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM users WHERE id = ? AND first_signed_in_at IS NULL AND deleted_at IS NOT NULL").bind(userId),
  ];
}
