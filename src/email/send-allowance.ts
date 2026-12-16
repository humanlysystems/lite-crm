import { EMAILS_PER_DAY, sendWindowStart } from "../crm/emails";
import { AppError } from "../lib/errors";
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
export const takeSendStatement = (db: D1Database, sendId: string, userId: string, kind: SendKind, count = 1): D1PreparedStatement =>
  db
    .prepare(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       INSERT INTO mail_sends (id, user_id, kind, at)
       SELECT CASE WHEN ? = 1 THEN ? ELSE ? || ':' || n END, ?, ?, ? FROM seq
       WHERE (SELECT count(*) FROM mail_sends WHERE user_id = ? AND at > ?) + ? <= ?`,
    )
    .bind(count, count, sendId, sendId, userId, kind, nowIso(), userId, sendWindowStart(), count, EMAILS_PER_DAY);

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
 * Gives back the hold of the round that waited at `routeVersion`. A hold under the old per-invoice id is given back
 * only while the invoice is a draft, since that id can't say which round it belongs to.
 */
export async function giveBackApprovalSend(db: D1Database, invoiceId: string, routeVersion: number): Promise<void> {
  await db
    .prepare("DELETE FROM mail_sends WHERE id = ? OR (id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft'))")
    .bind(approvalSendId(invoiceId, routeVersion), legacyApprovalSendId(invoiceId), invoiceId)
    .run();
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
