import { EMAILS_PER_DAY, sendWindowStart } from "../crm/emails";
import { AfterCommitError, AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";

// One daily allowance per person for every email they send from the CRM, whatever sends it. Mail that sync logs is
// read, not sent, so it never uses any (migration 0035).

export type SendKind = "record_email" | "document" | "document_reminder" | "invoice";

/**
 * The statement that takes `count` sends (one per email the action sends) from the person's allowance, in a single
 * INSERT that also checks the limit, so requests in parallel can't pass it together. It changes no row when the
 * allowance can't cover all of them. One send is stored as `sendId`; several as `sendId:1`, `sendId:2`, and so on.
 */
export function takeSendStatement(db: D1Database, sendId: string, userId: string, kind: SendKind, count = 1): D1PreparedStatement {
  // One window start for both parts of the count, so a send is either in the window or an older hold, never both.
  const windowStart = sendWindowStart();
  return db
    .prepare(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       INSERT INTO mail_sends (id, user_id, kind, at)
       SELECT CASE WHEN ? = 1 THEN ? ELSE ? || ':' || n END, ?, ?, ? FROM seq
       WHERE (SELECT count(*) FROM mail_sends m WHERE m.user_id = ? AND m.at > ?) + ${OLDER_HOLDS_STILL_WAITING} + ? <= ?`,
    )
    .bind(count, count, sendId, sendId, userId, kind, nowIso(), userId, windowStart, userId, windowStart, count, EMAILS_PER_DAY);
}

/**
 * The person's approval holds dated before the window whose invoice still waits: they count however old they are,
 * so a long approval can't age its email's charge out while other mail uses the room. Read from the waiting
 * invoices by hold id, so a charge never scans the person's older sends. Binds: user id, window start.
 */
const OLDER_HOLDS_STILL_WAITING = `(SELECT count(*) FROM invoices i JOIN mail_sends m
  ON m.id IN ('approval:' || i.id || ':' || i.version, 'approval:' || i.id)
  WHERE i.status = 'awaiting_approval' AND m.user_id = ? AND m.at <= ?)`;

/** Deletes the send(s) one takeSendStatement stored under `sendId`. */
const giveBackStatement = (db: D1Database, sendId: string): D1PreparedStatement =>
  db.prepare("DELETE FROM mail_sends WHERE id = ? OR substr(id, 1, length(?) + 1) = ? || ':'").bind(sendId, sendId, sendId);

export const dailyLimitError = () => new AppError(429, "daily_limit", `You've sent ${EMAILS_PER_DAY} emails in the last 24 hours, the most one person can send. Try again later.`);

/**
 * The send an invoice waiting for approval holds from its submitter's allowance: taken when it is sent for approval
 * (the approval's last step emails the customer, with no one left to refuse), given back when it is withdrawn,
 * returned or refused. One per round, keyed by the version the invoice has while it waits (the route version), so
 * a request racing a newer round can only ever free its own round's hold.
 */
export const approvalSendId = (invoiceId: string, routeVersion: number) => `approval:${invoiceId}:${routeVersion}`;

/** The id used before holds were kept per round; an invoice sent for approval then still holds it. */
const legacyApprovalSendId = (invoiceId: string) => `approval:${invoiceId}`;

/**
 * Dates the hold of the round that waited at `routeVersion` (or its old per-invoice id) at the moment its email is
 * sent, in the batch that sends it: `applied` is SQL true only once that batch moved the invoice to sent. Done in
 * the same transaction, the hold never stops counting between the send and its new date.
 */
export function redateApprovalSendStatement(db: D1Database, invoiceId: string, routeVersion: number, applied: string, appliedBinds: unknown[]): D1PreparedStatement {
  return db
    .prepare(`UPDATE mail_sends SET at = ? WHERE id IN (?, ?) AND ${applied}`)
    .bind(nowIso(), approvalSendId(invoiceId, routeVersion), legacyApprovalSendId(invoiceId), ...appliedBinds);
}

/**
 * Gives back the hold of the round that waited at `routeVersion`, in the batch that ends the round: `applied` is
 * SQL that is true only once that batch's own change to the invoice went in. A hold under the old per-invoice id is
 * given back only while the invoice is a draft, since that id can't say which round it belongs to.
 */
export function giveBackApprovalSendStatement(db: D1Database, invoiceId: string, routeVersion: number, applied: string, appliedBinds: unknown[]): D1PreparedStatement {
  return db
    .prepare(`DELETE FROM mail_sends WHERE (id = ? OR (id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft'))) AND ${applied}`)
    .bind(approvalSendId(invoiceId, routeVersion), legacyApprovalSendId(invoiceId), invoiceId, ...appliedBinds);
}

/**
 * Gives a charge back after its write failed, only when the write surely never committed: a refusal before it
 * (AppError), or a write still unapplied when read again. A failure after the commit, or one that can't be told
 * apart, keeps the charge: the person's own allowance counts too many rather than mail going out uncounted.
 */
export async function giveBackUnlessCommitted(error: unknown, giveBack: () => Promise<void>, stillUnapplied: () => Promise<boolean>): Promise<void> {
  if (error instanceof AfterCommitError) return;
  if (error instanceof AppError || (await stillUnapplied().catch(() => false))) await giveBack();
}

/**
 * Takes `count` sends from the allowance, or answers 429. Returns a function that gives them back when the send
 * fails. A send id already in use (another request holds it) answers 409, and the function never touches that row.
 */
export async function takeSend(db: D1Database, userId: string, kind: SendKind, sendId = newId(), count = 1): Promise<() => Promise<void>> {
  if (count < 1) return async () => {};
  let taken: D1Result;
  try {
    taken = await takeSendStatement(db, sendId, userId, kind, count).run();
  } catch (error) {
    if (String(error).includes("UNIQUE")) throw new AppError(409, "stale", "This changed since you opened it. Reload and try again.");
    throw error;
  }
  if (!taken.meta.changes) throw dailyLimitError();
  return async () => {
    await giveBackStatement(db, sendId).run();
  };
}
