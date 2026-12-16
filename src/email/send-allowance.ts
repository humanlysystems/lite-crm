import { EMAILS_PER_DAY, sendWindowStart } from "../crm/emails";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";

// One daily allowance per person for every email they send from the CRM, whatever sends it. Mail that sync logs is
// read, not sent, so it never uses any (migration 0035).

export type SendKind = "record_email" | "document" | "document_reminder" | "invoice";

/**
 * The statement that takes one send from the person's allowance, in a single INSERT that also checks the limit, so
 * requests in parallel can't pass it together. It changes no row when the allowance is used up.
 */
export const takeSendStatement = (db: D1Database, sendId: string, userId: string, kind: SendKind): D1PreparedStatement =>
  db
    .prepare("INSERT INTO mail_sends (id, user_id, kind, at) SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM mail_sends WHERE user_id = ? AND at > ?) < ?")
    .bind(sendId, userId, kind, nowIso(), userId, sendWindowStart(), EMAILS_PER_DAY);

export const dailyLimitError = () => new AppError(429, "daily_limit", `You've sent ${EMAILS_PER_DAY} emails in the last 24 hours, the most one person can send. Try again later.`);

/**
 * The send an invoice waiting for approval holds from its submitter's allowance: taken when it is sent for approval
 * (the approval's last step emails the customer, with no one left to refuse), given back when it is withdrawn or
 * returned. One per invoice, since it waits for one approval at a time.
 */
export const approvalSendId = (invoiceId: string) => `approval:${invoiceId}`;

export async function giveBackApprovalSend(db: D1Database, invoiceId: string): Promise<void> {
  await db.prepare("DELETE FROM mail_sends WHERE id = ?").bind(approvalSendId(invoiceId)).run();
}

/** Takes one send from the allowance, or answers 429. Returns a function that gives it back when the send fails. */
export async function takeSend(db: D1Database, userId: string, kind: SendKind, sendId = newId()): Promise<() => Promise<void>> {
  const taken = await takeSendStatement(db, sendId, userId, kind).run();
  if (!taken.meta.changes) throw dailyLimitError();
  return async () => {
    await db.prepare("DELETE FROM mail_sends WHERE id = ?").bind(sendId).run();
  };
}
