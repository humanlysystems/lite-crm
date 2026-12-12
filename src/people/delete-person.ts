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
  /** Open tasks the recipient takes: those on records nobody else active owns. */
  tasks: number;
  /** Web forms, API keys and inbound hooks whose new leads go to this person. */
  intake: number;
}

// The person an open task goes to before the recipient: the active owner (not the deleted person) of the record it
// is on. A task on a colleague's deal goes to that colleague, who can open the deal; with "Sales see only own
// records" on, the recipient might not be able to. Runs inside a statement on `activities`, ?1 = the deleted person.
const TASK_RECORD_OWNER = `(SELECT u.id FROM users u WHERE u.active = 1 AND u.id != ?1 AND u.id = COALESCE(
    (SELECT owner_id FROM deals WHERE id = activities.deal_id), (SELECT owner_id FROM leads WHERE id = activities.lead_id),
    (SELECT owner_id FROM contacts WHERE id = activities.contact_id), (SELECT owner_id FROM companies WHERE id = activities.company_id)))`;
const OPEN_TASKS = "owner_id = ?1 AND type = 'task' AND done_at IS NULL AND archived_at IS NULL";

// The live records a deletion moves, one WHERE per kind (?1 = the deleted person). Won, lost and archived records,
// converted leads and done tasks are history: they keep the deleted person as owner.
const LIVE: Record<Exclude<keyof Holdings, "intake">, { table: string; where: string }> = {
  deals: { table: "deals", where: "owner_id = ?1 AND outcome = 'open' AND archived_at IS NULL" },
  leads: { table: "leads", where: "owner_id = ?1 AND status != 'converted' AND archived_at IS NULL" },
  contacts: { table: "contacts", where: "owner_id = ?1 AND archived_at IS NULL" },
  companies: { table: "companies", where: "owner_id = ?1 AND archived_at IS NULL" },
  tasks: { table: "activities", where: `${OPEN_TASKS} AND ${TASK_RECORD_OWNER} IS NULL` },
};
const INTAKE_TABLES = ["forms", "api_keys", "inbound_hooks"] as const;
const INTAKE_WHERE = "default_owner_id = ?1 AND archived_at IS NULL";

// Records whose owner change shows on their timeline, with the audit action their own edits use. Each also carries
// a version, bumped on the move so an edit someone had open against the old owner conflicts instead of overwriting.
const AUDITED = [
  { kind: "deals", object: "deal" },
  { kind: "leads", object: "lead" },
  { kind: "contacts", object: "contact" },
  { kind: "companies", object: "company" },
] as const;

export const holdingsTotal = (h: Holdings): number => Object.values(h).reduce((sum, n) => sum + n, 0);

const holdingQueries = () => [
  ...(Object.keys(LIVE) as (keyof typeof LIVE)[]).map((k) => ({ name: k, sql: `SELECT COUNT(*) FROM ${LIVE[k].table} WHERE ${LIVE[k].where}` })),
  { name: "intake", sql: INTAKE_TABLES.map((t) => `(SELECT COUNT(*) FROM ${t} WHERE ${INTAKE_WHERE})`).join(" + ") },
];

export async function holdingsOf(db: D1Database, userId: string): Promise<Holdings> {
  const columns = holdingQueries().map((q) => `(${q.name === "intake" ? `SELECT ${q.sql}` : q.sql}) AS ${q.name}`);
  return (await db.prepare(`SELECT ${columns.join(", ")}`).bind(userId).first<Holdings>())!;
}

export interface DeleteStamp {
  userId: string;
  actorId: string;
  at: string;
}

/**
 * The guarded UPDATE that marks the person deleted. It applies only when they aren't deleted already, the Admin
 * doing it is still an active Admin (two Admins deleting each other at once can't both win and leave none), and
 * either the recipient is still an active person who works deals, or, with no recipient, the person owns nothing
 * live at this moment (a lead assigned to them after the Delete sheet counted would otherwise be stranded). Every
 * later statement in the batch checks this row's stamp (appliedSql), so a refused deletion changes nothing.
 */
export function markDeletedStatement(db: D1Database, s: DeleteStamp, recipientId: string | null): D1PreparedStatement {
  const actorIsAdmin = "EXISTS (SELECT 1 FROM users a WHERE a.id = ?2 AND a.role = 'admin' AND a.active = 1 AND a.deleted_at IS NULL)";
  const ownsNothing = holdingQueries()
    .map((q) => (q.name === "intake" ? `(${q.sql}) = 0` : `NOT EXISTS (${q.sql.replace("SELECT COUNT(*)", "SELECT 1")})`))
    .join(" AND ");
  const recipientOk = `EXISTS (SELECT 1 FROM users r WHERE r.id = ?4 AND r.id != ?1 AND r.active = 1 AND r.deleted_at IS NULL AND ${worksDealsSql("r")})`;
  return db
    .prepare(
      `UPDATE users SET active = 0, deleted_at = ?3, updated_at = ?3, updated_by = ?2,
              can_approve_invoices = 0, can_approve_documents = 0, can_apply_seal = 0
        WHERE id = ?1 AND id != ?2 AND deleted_at IS NULL AND ${actorIsAdmin}
          AND (CASE WHEN ?4 IS NULL THEN ${ownsNothing} ELSE ${recipientOk} END)`,
    )
    .bind(s.userId, s.actorId, s.at, recipientId);
}

// Same write-stamp idea as the user PATCH (src/routes/users.ts): D1 has no IF inside a batch.
const appliedSql = (first: number) => `EXISTS (SELECT 1 FROM users WHERE id = ?${first} AND deleted_at = ?${first + 1} AND updated_by = ?${first + 2})`;

/**
 * Connections an Admin makes that keep working without a session: outgoing webhooks, API keys and inbound hook
 * secrets. When their maker stops being an Admin (deleted, deactivated or moved to another role) they are
 * archived, so the secrets that person saw can no longer send leads in or pull events out. Another Admin makes new ones.
 */
export const ADMIN_MADE_CONNECTIONS = ["webhooks", "api_keys", "inbound_hooks"] as const;

/**
 * Signs them out, removes their passkeys and unused sign-in links, archives the webhooks, API keys and inbound hooks
 * they made, and takes them off every deal and lead team. Approvals waiting on them by name go to any approver
 * instead, so an invoice or document isn't stuck on someone gone.
 */
export function cutAccessStatements(db: D1Database, s: DeleteStamp): D1PreparedStatement[] {
  const guarded = (sql: string) => db.prepare(`${sql} AND ${appliedSql(1)}`).bind(s.userId, s.at, s.actorId);
  return [
    guarded("UPDATE sessions SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL"),
    guarded("DELETE FROM passkeys WHERE user_id = ?1"),
    guarded("DELETE FROM login_tokens WHERE user_id = ?1 AND used_at IS NULL"),
    guarded("DELETE FROM deal_team WHERE user_id = ?1"),
    guarded("DELETE FROM lead_team WHERE user_id = ?1"),
    guarded("UPDATE route_recipients SET user_id = NULL WHERE user_id = ?1 AND role = 'approve' AND status = 'waiting'"),
    ...ADMIN_MADE_CONNECTIONS.map((table) => guarded(`UPDATE ${table} SET archived_at = ?2 WHERE created_by = ?1 AND archived_at IS NULL`)),
  ];
}

/**
 * Takes the person out of the invoice approval steps. A compare-and-set on the stored JSON: if the rule changed
 * since it was read, this writes nothing and the rule keeps the name (as it would for a deactivated approver).
 */
export function approvalStepsStatement(db: D1Database, s: DeleteStamp, key: string, before: string, after: string): D1PreparedStatement {
  return db.prepare(`UPDATE settings SET value = ?4, updated_at = ?2 WHERE key = ?5 AND value = ?6 AND ${appliedSql(1)}`).bind(s.userId, s.at, s.actorId, after, key, before);
}

/**
 * Moves every live record, open task and intake default from the deleted person to the recipient (null when they
 * own nothing: the guard in markDeletedStatement then makes every statement here a no-op). Owner changes on deals,
 * leads, contacts and companies are audited first, while owner_id still names the old owner, so each record's
 * timeline reads "Owner changed from … when … was deleted".
 */
export function transferStatements(db: D1Database, s: DeleteStamp, recipientId: string | null): D1PreparedStatement[] {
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
  // The recipient may already be on the team of a deal or lead they now own; an owner is never a team row.
  const leaveOwnTeams = [
    db.prepare(`DELETE FROM deal_team WHERE user_id = ?2 AND deal_id IN (SELECT id FROM deals WHERE ${LIVE.deals.where}) AND ${appliedSql(3)}`),
    db.prepare(`DELETE FROM lead_team WHERE user_id = ?2 AND lead_id IN (SELECT id FROM leads WHERE ${LIVE.leads.where}) AND ${appliedSql(3)}`),
  ].map((statement) => statement.bind(s.userId, recipientId, s.userId, s.at, s.actorId));
  const moves = AUDITED.map(({ kind }) =>
    db
      .prepare(`UPDATE ${LIVE[kind].table} SET owner_id = ?2, updated_at = ?3, updated_by = ?4, version = version + 1 WHERE ${LIVE[kind].where} AND ${guard}`)
      .bind(s.userId, recipientId, s.at, s.actorId, s.userId, s.at, s.actorId),
  );
  // A task left on the deleted person's own history (a won deal they keep) goes to the recipient, who joins that
  // deal's team so they can open it; with "Sales see only own records" on they otherwise couldn't.
  const joinHistoryDeals = db
    .prepare(
      `INSERT OR IGNORE INTO deal_team (deal_id, user_id, added_by, added_at)
       SELECT DISTINCT deal_id, ?2, ?4, ?3 FROM activities
        WHERE ${OPEN_TASKS} AND ?2 IS NOT NULL AND deal_id IS NOT NULL AND ${TASK_RECORD_OWNER} IS NULL
          AND (SELECT owner_id FROM deals WHERE id = activities.deal_id) = ?1 AND ${guard}`,
    )
    .bind(s.userId, recipientId, s.at, s.actorId, s.userId, s.at, s.actorId);
  // After the record moves, so a task on a record that just moved follows it to the recipient.
  const tasks = db
    .prepare(`UPDATE activities SET owner_id = COALESCE(${TASK_RECORD_OWNER}, ?2), updated_at = ?3, updated_by = ?4 WHERE ${OPEN_TASKS} AND ${guard}`)
    .bind(s.userId, recipientId, s.at, s.actorId, s.userId, s.at, s.actorId);
  const intake = INTAKE_TABLES.map((t) =>
    db.prepare(`UPDATE ${t} SET default_owner_id = ?2 WHERE ${INTAKE_WHERE} AND ${appliedSql(3)}`).bind(s.userId, recipientId, s.userId, s.at, s.actorId),
  );
  return [...audits, ...leaveOwnTeams, ...moves, joinHistoryDeals, tasks, ...intake];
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
