import { auditStatement } from "../audit";
import { sendMail } from "../email/send-mail";
import { type EventEnvelope, emitEvent } from "../events";
import { randomToken, sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { MINUTE, iso, nowIso } from "../lib/time";
import { SERIES, formatNumber, getBusinessProfile, getPrintApproverName, getSealMode, sealApplies, seriesOf } from "./billing-settings";
import { renderInvoicePdf } from "./pdf";
import { type ApprovedBy, formatAmount, formatDate } from "./render";
import { type InvoiceRow, type InvoiceSnapshot, type LineRow, assertPaymentDetailsUnchangedSinceSubmit, buildSnapshot, invoiceJson, loadInvoice, loadLines, todayInZone } from "./repo";
import { getTimeZone } from "../settings-repo";

export interface InvoiceDeliverJob {
  type: "invoice.deliver";
  invoiceId: string;
  /**
   * The raw view-link token, so the email can carry the link. Only its hash is stored; the queue message is
   * internal to the account and gone once delivered. A resend from the app rotates the link instead.
   */
  viewToken: string;
}

/** Path of the public view for a raw token. */
export const viewPath = (token: string) => `/i/${token}`;

/**
 * Whether this invoice's PDF will carry the seal, after checking that `userId` may apply it and that there is
 * a seal to apply. Called when someone sends or submits for approval (design §7: the seal needs "Can apply
 * company seal", and every use is audited).
 */
export async function sealCheck(env: Env, invoice: Pick<InvoiceRow, "apply_seal" | "business_id">, userId: string): Promise<boolean> {
  if (!sealApplies(await getSealMode(env.DB), invoice.apply_seal)) return false;
  const user = await env.DB.prepare("SELECT can_apply_seal FROM users WHERE id = ? AND active = 1").bind(userId).first<{ can_apply_seal: number }>();
  if (user?.can_apply_seal !== 1) throw new AppError(403, "seal_not_allowed", "This invoice carries the company seal, and you don't have permission to apply it. Ask an Admin.");
  if (!(await getBusinessProfile(env.DB, invoice.business_id)).sealKey) throw new AppError(400, "no_seal", "Upload this business profile's company seal under Branding first.");
  return true;
}

/**
 * The refusals Send can make that depend on today's settings rather than on the draft's version: the seal
 * permission and a tax rate edited since an older line was saved. The last approver runs this before their
 * approval is recorded, so a refusal leaves the approval step open instead of approved-but-unsent.
 */
export async function assertReadyToSend(env: Env, invoice: InvoiceRow, sealUserId: string): Promise<void> {
  if (invoice.status === "awaiting_approval") await assertPaymentDetailsUnchangedSinceSubmit(env.DB, invoice);
  await sealCheck(env, invoice, sealUserId);
  await assertPocCreditInStep(env.DB, invoice);
  await buildSnapshot(env, invoice, "send");
}

/**
 * Thrown by sendInvoice when this request numbered and sent the invoice but a step after that commit failed (the
 * audit rows or the reload). The invoice is sent and its delivery is pending: the caller must still queue it, or
 * record that it could not be queued (see deliverCommittedSend), never treat it as a refused Send.
 */
export class SendCommittedError extends Error {
  constructor(
    readonly invoiceId: string,
    readonly viewToken: string,
    postCommitFailure: unknown,
  ) {
    super(`Invoice ${invoiceId} was sent, but a step after sending failed: ${postCommitFailure instanceof Error ? postCommitFailure.message : String(postCommitFailure)}`);
  }
}

/** Shown when a committed send was queued (or marked failed) but the invoice could not be read back for the reply. */
export const SENT_BUT_NOT_SHOWN = "The invoice was sent, but it could not be shown. Reload the page to see it.";

/** The error code for SENT_BUT_NOT_SHOWN; the app reloads the invoice on it (web/src/lib/invoice-send.ts). */
export const SENT_NOT_SHOWN = "sent_not_shown";

/**
 * Runs a step that only builds the reply for an invoice already numbered and sent (a reload, the response JSON).
 * Any failure there is answered as SENT_NOT_SHOWN (503) rather than a generic 500, so the app knows the invoice
 * was sent and reloads it instead of offering Send on a draft that no longer exists. A failure that already says
 * the invoice was sent (SENT_NOT_QUEUED, SENT_NOT_SHOWN) passes through unchanged.
 */
export async function showSentInvoice<T>(invoiceId: string, buildReply: () => Promise<T>): Promise<T> {
  try {
    return await buildReply();
  } catch (failure) {
    if (failure instanceof AppError && (failure.code === SENT_NOT_QUEUED || failure.code === SENT_NOT_SHOWN)) throw failure;
    console.error(JSON.stringify({ level: "error", invoiceId, message: failure instanceof Error ? failure.message : String(failure) }));
    throw new AppError(503, SENT_NOT_SHOWN, SENT_BUT_NOT_SHOWN);
  }
}

/**
 * The error code when an invoice is numbered and sent but neither its email job nor the record that the job is
 * missing could be written. The invoice stays 'pending' with no job until the cron's reconciler marks it failed
 * (src/jobs/invoice-reconciler.ts), which brings up Email again.
 */
export const SENT_NOT_QUEUED = "sent_not_queued";
export const SENT_NOT_QUEUED_MESSAGE = "The invoice was sent, but its email could not be queued. Reload the page later: it will show the email as not delivered, with Email again.";

/**
 * Finishes a send that sendInvoice committed but could not report: queues the email (or records why not).
 *
 * The queueing uses only the id and view token the error carries, and runs before any read of the invoice: the
 * failure that got us here may have been the post-commit reload itself, and a second failing reload must not
 * leave a numbered invoice 'pending' with no job behind it. The reload afterwards is only for the response.
 */
export async function deliverCommittedSend(env: Env, committed: SendCommittedError): Promise<InvoiceRow> {
  console.error(JSON.stringify({ level: "error", message: committed.message }));
  await queueCommittedDelivery(env, committed.invoiceId, committed.viewToken);
  // Delivery is already queued, or marked failed so Email again shows once the page reloads. If the reload fails,
  // the invoice.sent event stays owed (sent_event_owed, set with the numbering) and the cron's reconciler emits it.
  const sent = await showSentInvoice(committed.invoiceId, () => loadInvoice(env.DB, committed.invoiceId));
  await emitSentEvent(env, sent);
  return sent;
}

/**
 * queueDelivery for an invoice this request has just numbered and sent. When even the record of a queue failure
 * can't be written (the database is unreachable too), the request answers SENT_NOT_QUEUED instead of a success:
 * the invoice is 'pending' with no job behind it, which the cron's reconciler repairs once the delivery has been
 * pending longer than any live job could take.
 */
async function queueCommittedDelivery(env: Env, invoiceId: string, viewToken: string): Promise<boolean> {
  try {
    return await queueDelivery(env, invoiceId, viewToken);
  } catch (recordFailure) {
    console.error(JSON.stringify({ level: "error", invoiceId, message: recordFailure instanceof Error ? recordFailure.message : String(recordFailure) }));
    throw new AppError(503, SENT_NOT_QUEUED, SENT_NOT_QUEUED_MESSAGE);
  }
}

export interface SendOptions {
  /** The status the invoice must be in: a draft for a direct send, awaiting_approval for the last approval. */
  from?: "draft" | "awaiting_approval";
  /** Printed when the template shows the approver. */
  approvedBy?: ApprovedBy | null;
  /** Whose permission covers the seal: the person who submitted it for approval, else the sender. */
  sealUserId?: string;
  /**
   * Statements to commit in the same transaction as the send, built from SQL that is true only once this send moved
   * the invoice to sent.
   */
  alsoOnSend?: (sentApplied: string, sentBinds: unknown[]) => D1PreparedStatement[];
}

/**
 * Gives the draft its number from its business profile's series and freezes it, in one D1 batch (design §7):
 *   1. set number, status 'sent' and the snapshot, only if the draft is unchanged (version) AND the profile's
 *      counter still holds the number we read;
 *   2. move that counter on, only if step 1 changed a row.
 * A batch is one transaction, so either both happen or neither: a lost race or a stale edit leaves no gap.
 */
/**
 * SQL over the invoice being sent: true unless it is a credit note whose invoice is no longer sent or paid. Checked
 * in the numbering UPDATE, so of two credit notes for one invoice sent at once, only the first goes out: the second
 * sees the invoice already voided by the first, in the same transaction order.
 */
const CREDITED_INVOICE_STILL_OPEN = `kind != 'credit_note' OR credits_invoice_id IS NULL
  OR EXISTS (SELECT 1 FROM invoices credited WHERE credited.id = invoices.credits_invoice_id AND credited.status IN ('sent', 'paid'))`;

/**
 * The PoC fee lines stay in step with the PoC invoice they take off (migration 0038): an invoice taking a PoC
 * invoice off goes out only while that one is still sent or paid, and a credit note for a PoC invoice goes out
 * only once no live invoice takes it off any more. Otherwise the fee would be both refunded and taken off.
 */
const POC_CREDIT_IN_STEP = `(NOT EXISTS (SELECT 1 FROM invoice_lines cl WHERE cl.invoice_id = invoices.id AND cl.poc_credit_line_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM invoices src WHERE src.id = invoices.poc_credit_invoice_id AND src.status IN ('sent', 'paid')
      AND src.currency = invoices.currency AND src.business_id IS invoices.business_id))
  AND (kind != 'credit_note' OR credits_invoice_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM invoices taker WHERE taker.poc_credit_invoice_id = invoices.credits_invoice_id AND taker.status != 'void'))
  AND (poc_deal_id IS NULL OR EXISTS (SELECT 1 FROM deal_pocs p JOIN deals d ON d.id = p.deal_id
    WHERE p.deal_id = invoices.poc_deal_id AND p.fee_minor = invoices.subtotal_minor AND d.currency = invoices.currency))`;

/**
 * The reason POC_CREDIT_IN_STEP refuses this Send, for a clear message before the guarded write. The last approver
 * runs it too (assertReadyToSend), so a refusal leaves the step open instead of approved and unsent.
 */
async function assertPocCreditInStep(db: D1Database, invoice: InvoiceRow): Promise<void> {
  if (invoice.poc_deal_id) {
    const billsFee = await db
      .prepare(
        `SELECT 1 AS yes FROM deal_pocs p JOIN deals d ON d.id = p.deal_id
          WHERE p.deal_id = ? AND p.fee_minor = ? AND d.currency = ?`,
      )
      .bind(invoice.poc_deal_id, invoice.subtotal_minor, invoice.currency)
      .first();
    if (!billsFee) throw new AppError(409, "poc_fee_changed", "This PoC invoice no longer bills the deal's PoC fee. Set its lines back to the fee, or delete the draft.");
  }
  if (invoice.kind === "credit_note" && invoice.credits_invoice_id) {
    const taker = await db
      .prepare("SELECT number FROM invoices WHERE poc_credit_invoice_id = ? AND status != 'void'")
      .bind(invoice.credits_invoice_id)
      .first<{ number: string | null }>();
    if (taker) {
      const which = taker.number ? `Invoice ${taker.number}` : "A draft invoice for the deal";
      throw new AppError(409, "poc_fee_taken_off", `${which} takes this PoC fee off. Credit or delete it first.`);
    }
  }
  // Lines taking a PoC fee off need their PoC invoice still sent or paid, by this issuer, in this currency.
  const creditLines = await db.prepare("SELECT 1 AS yes FROM invoice_lines WHERE invoice_id = ? AND poc_credit_line_id IS NOT NULL").bind(invoice.id).first();
  if (creditLines) {
    const live = await db
      .prepare("SELECT 1 AS yes FROM invoices WHERE id = ? AND status IN ('sent', 'paid') AND currency = ? AND business_id IS ?")
      .bind(invoice.poc_credit_invoice_id, invoice.currency, invoice.business_id)
      .first();
    if (!live) throw new AppError(409, "poc_credit_changed", "The PoC invoice this takes off was credited, or is from another business or currency. Remove the PoC fee lines first.");
  }
}

async function assertStillCreditable(db: D1Database, creditedId: string): Promise<void> {
  const credited = await db.prepare("SELECT status FROM invoices WHERE id = ?").bind(creditedId).first<{ status: string }>();
  if (credited?.status !== "sent" && credited?.status !== "paid") throw new AppError(409, "already_credited", "The invoice this credits is already void. Delete this credit note.");
}

export async function sendInvoice(env: Env, invoiceId: string, version: number, actorId: string, options: SendOptions = {}): Promise<{ invoice: InvoiceRow; viewToken: string }> {
  const from = options.from ?? "draft";
  for (let attempt = 0; attempt < 3; attempt++) {
    const invoice = await loadInvoice(env.DB, invoiceId);
    if (invoice.status !== from) throw new AppError(409, "not_draft", from === "draft" ? "This invoice has already been sent." : "This invoice isn't waiting for approval.");
    if (invoice.version !== version) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
    // Again here, on this read: an edit can land between the last approver's check and this send.
    if (from === "awaiting_approval") await assertPaymentDetailsUnchangedSinceSubmit(env.DB, invoice);
    const lineCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM invoice_lines WHERE invoice_id = ?").bind(invoiceId).first<{ n: number }>();
    if (!lineCount || lineCount.n === 0) throw new AppError(400, "no_lines", "Add at least one line before sending.");
    const billTo = JSON.parse(invoice.bill_to) as { name: string; email: string };
    if (!billTo.name.trim()) throw new AppError(400, "no_bill_to", "Add who the invoice is for before sending.");
    if (invoice.kind === "invoice" && !billTo.email.trim()) throw new AppError(400, "no_email", "Add the email the invoice goes to before sending.");
    if (invoice.kind === "credit_note" && invoice.credits_invoice_id) await assertStillCreditable(env.DB, invoice.credits_invoice_id);
    await assertPocCreditInStep(env.DB, invoice);

    const sealed = await sealCheck(env, invoice, options.sealUserId ?? actorId);
    const [built, profile, printApprover, lines, timeZone] = await Promise.all([
      buildSnapshot(env, invoice, "send"),
      // The invoice's own entity: its counter gives the number, and its seal file is recorded.
      getBusinessProfile(env.DB, invoice.business_id),
      getPrintApproverName(env.DB),
      // For the frozen invoice.sent event. Read after the invoice, so an edit of the lines since then has moved the
      // version and the numbering UPDATE below (guarded on it) refuses: the event never describes other lines.
      invoice.kind === "invoice" ? loadLines(env.DB, invoiceId) : Promise.resolve(null),
      getTimeZone(env.DB),
    ]);
    // The approver's name is frozen into the snapshot only while "Print approver name on invoice" is on, so
    // turning the switch later never changes an invoice already sent. The seal file in use now is recorded,
    // so later previews show the seal this PDF carries.
    const snapshot: InvoiceSnapshot = { ...built, approvedBy: printApprover ? (options.approvedBy ?? null) : null, sealed, sealKey: sealed ? profile.sealKey : null };
    const series = seriesOf(profile, invoice.kind);
    const counter = series.next;
    const number = formatNumber(series.prefix, counter);
    const counterColumn = SERIES[invoice.kind].counter;
    const viewToken = randomToken();
    const viewTokenHash = await sha256Hex(viewToken);
    const now = nowIso();
    // v3 differs: the issue date is today in the workspace's time zone (Settings › General › Regional), not UTC's,
    // so an invoice sent just after midnight ahead of UTC carries the day it was sent there.
    const today = todayInZone(timeZone);
    const snapshotJson = JSON.stringify(snapshot);
    // The invoice exactly as the UPDATE below leaves it (same values, bound below), for the frozen event.
    const committed: InvoiceRow = {
      ...invoice,
      number,
      status: "sent",
      snapshot: snapshotJson,
      issue_date: today,
      sent_at: now,
      view_token_hash: viewTokenHash,
      delivery_status: "pending",
      delivery_error: "",
      version: version + 1,
      updated_at: now,
    };
    const sentEvent = lines ? JSON.stringify(sentEventEnvelope(committed, lines)) : null;

    // The profile must still be live: a profile deleted since it was read moved this draft to the default
    // (bumping its version), and its counter is never used again.
    const statements = [
      env.DB
        .prepare(
          `UPDATE invoices SET number = ?, business_id = ?, status = 'sent', snapshot = ?, issue_date = ?, sent_at = ?, view_token_hash = ?,
                  delivery_status = 'pending', delivery_error = '', delivery_pending_since = ?, delivery_pending_for = ?, delivery_queued_at = NULL,
                  delivery_claim_id = NULL, delivery_claimed_at = NULL,
                  sent_event_owed = CASE WHEN kind = 'invoice' THEN 1 ELSE 0 END,
                  sent_event_payload = CASE WHEN kind = 'invoice' THEN ? ELSE NULL END,
                  version = version + 1, updated_at = ?, updated_by = ?
            WHERE id = ? AND status = ? AND version = ?
              AND (SELECT ${counterColumn} FROM business_profiles WHERE id = ? AND archived_at IS NULL) = ?
              AND (${CREDITED_INVOICE_STILL_OPEN})
              AND ${POC_CREDIT_IN_STEP}`,
        )
        .bind(number, profile.id, snapshotJson, today, now, viewTokenHash, now, viewTokenHash, sentEvent, now, actorId, invoiceId, from, version, profile.id, counter),
      env.DB.prepare(`UPDATE business_profiles SET ${counterColumn} = ? WHERE id = ? AND ${counterColumn} = ? AND changes() = 1`).bind(counter + 1, profile.id, counter),
    ];
    // A credit note voids the invoice it credits when it is sent, in the same transaction.
    if (invoice.kind === "credit_note" && invoice.credits_invoice_id) {
      statements.push(
        env.DB
          .prepare(
            `UPDATE invoices SET status = 'void', voided_at = ?, version = version + 1, updated_at = ?
              WHERE id = ? AND status IN ('sent', 'paid') AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND number = ?)`,
          )
          .bind(now, now, invoice.credits_invoice_id, invoiceId, number),
      );
    }
    if (options.alsoOnSend) {
      // The view token is this attempt's own: a losing attempt can't match the winner's sent invoice.
      statements.push(
        ...options.alsoOnSend("EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'sent' AND version = ? AND view_token_hash = ?)", [invoiceId, version + 1, viewTokenHash]),
      );
    }
    const results = await env.DB.batch(statements);
    if (results[0]!.meta.changes === 1) {
      // Committed: the invoice is numbered and sent. Anything that fails from here must not look like a refused
      // Send, or a caller would treat this invoice as sent by someone else and never queue its email.
      try {
        await env.DB.batch([
          auditStatement(env.DB, { actorId, action: invoice.kind === "credit_note" ? "credit_note.sent" : "invoice.sent", objectType: "invoice", objectId: invoiceId, detail: { number, total: invoice.total_minor, currency: invoice.currency } }),
          ...(sealed
            ? [auditStatement(env.DB, { actorId: options.sealUserId ?? actorId, action: "invoice.seal_applied", objectType: "invoice", objectId: invoiceId, detail: { number } })]
            : []),
        ]);
        const sent = await loadInvoice(env.DB, invoiceId);
        return { invoice: sent, viewToken };
      } catch (cause) {
        throw new SendCommittedError(invoiceId, viewToken, cause);
      }
    }
    // Someone else took the number in between (or edited the draft): read again and retry with fresh values.
  }
  throw new AppError(409, "busy", "Another invoice was being sent at the same moment. Try again.");
}

/** Shown after "Email not delivered" when the delivery job itself could not be queued. */
export const DELIVERY_NOT_QUEUED = "The email could not be queued";

/**
 * The error code Email again answers when its job could not be queued (web/src/lib/invoice-resend.ts). The
 * delivery is already recorded as failed, so the app reloads the invoice to show that with Email again.
 */
export const EMAIL_NOT_QUEUED = "email_not_queued";

/**
 * Queues the delivery email for an invoice whose delivery_status is already 'pending', and returns whether it was
 * queued. Shared by afterSend (a fresh Send or the last approval), Email again and a new view link.
 *
 * The queued mark (delivery_queued_at) is written first, guarded on this delivery's link, and only then is the job
 * handed to the queue; the reconciler never fails a delivery carrying the mark, however slow or paused the queue.
 * Written after JOBS.send instead, a failed mark would leave an accepted job that the reconciler, not seeing the
 * mark, gives up on (and the job then skips): an accepted email never sent. In this order a failed mark throws
 * before any job exists, leaving the delivery pending with no mark, which the reconciler correctly marks failed
 * once its window passes.
 *
 * The invoice is already numbered and sent when this runs, so a queue failure must not undo or hide that: it is
 * recorded as a failed delivery, which the app shows as "Email not delivered" with Email again, the same state a
 * failed delivery job leaves. Without it the invoice would say "Email queued" forever with no job behind it.
 * If the request dies between the mark and JOBS.send, or the queue refuses and recording that failure fails too,
 * the delivery stays pending with the mark set and nothing in the queue: the reconciler's backstop
 * (DELIVERY_BACKSTOP_AFTER_MS, longer than any queued job can live) marks it failed.
 */
export async function queueDelivery(env: Env, invoiceId: string, viewToken: string): Promise<boolean> {
  const viewTokenHash = await sha256Hex(viewToken);
  // Throws on a D1 failure, before anything is queued (see above).
  const marked = await env.DB.prepare("UPDATE invoices SET delivery_queued_at = ? WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'")
    .bind(nowIso(), invoiceId, viewTokenHash)
    .run();
  // Nothing is pending for this link any more (a newer link or an outcome landed meanwhile): a job would only skip.
  if (marked.meta.changes === 0) return true;
  const job: InvoiceDeliverJob = { type: "invoice.deliver", invoiceId, viewToken };
  try {
    await env.JOBS.send(job);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: job.type, message: error instanceof Error ? error.message : String(error) }));
    // Guarded on 'pending' and on this delivery's view link, so neither an outcome recorded meanwhile nor a newer
    // delivery (a later Email again replaced the link) is overwritten by this older request's failure.
    await env.DB.prepare(
      "UPDATE invoices SET delivery_status = 'failed', delivery_error = ? WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'",
    )
      .bind(DELIVERY_NOT_QUEUED, invoiceId, viewTokenHash)
      .run();
    return false;
  }
  return true;
}

/** Shown after "Email not delivered" when the delivery job threw on every retry and reached the dead-letter queue. */
export const DELIVERY_JOB_GAVE_UP = "The email could not be sent";

/**
 * For the dead-letter handler: a delivery job that threw on every retry (D1 unreachable on its first read, say)
 * never recorded an outcome, and its delivery carries the queued mark, so the reconciler would leave it 'pending'
 * until the reconciler's backstop. Marking it failed shows "Email not delivered" with Email again. Guarded on the
 * job's link and on 'pending', so a newer delivery (Email again, a new view link) or an outcome recorded meanwhile
 * is left alone, and on there being no live claim: a duplicate of this job may be mailing right now, and its
 * outcome must not be overwritten. Returns "held" in that case so the handler retries once the claim is stale.
 */
export async function failDeadDeliveryJob(env: Env, job: InvoiceDeliverJob): Promise<"done" | "held"> {
  const jobTokenHash = await sha256Hex(job.viewToken);
  const failed = await env.DB.prepare(
    `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claim_id = NULL, delivery_claimed_at = NULL
      WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending' AND ${DELIVERY_NOT_IN_PROGRESS}`,
  )
    .bind(DELIVERY_JOB_GAVE_UP, job.invoiceId, jobTokenHash, claimStaleCutoff())
    .run();
  if (failed.meta.changes === 1) return "done";
  const held = await env.DB.prepare("SELECT 1 AS held FROM invoices WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'")
    .bind(job.invoiceId, jobTokenHash)
    .first<{ held: number }>();
  return held ? "held" : "done";
}

/** Queues the email and the webhook event for a freshly sent invoice, and returns the invoice as it now stands. */
export async function afterSend(env: Env, invoice: InvoiceRow, viewToken: string): Promise<InvoiceRow> {
  const queued = await queueCommittedDelivery(env, invoice.id, viewToken);
  await emitSentEvent(env, invoice);
  // After the numbering commit: a failed reload here is SENT_NOT_SHOWN, never a generic error.
  return queued ? invoice : showSentInvoice(invoice.id, () => loadInvoice(env.DB, invoice.id));
}

/** The fixed id of an invoice's invoice.sent event, so a receiver can drop a repeat sent after a partial failure. */
export const sentEventId = (invoiceId: string) => `evt_invoice_sent_${invoiceId}`;

type SentEventEnvelope = EventEnvelope<{ invoice: ReturnType<typeof invoiceJson> }>;

/** The invoice.sent event for an invoice as its Send committed it, stamped with the moment of sending. */
function sentEventEnvelope(committed: InvoiceRow, lines: LineRow[]): SentEventEnvelope {
  return { id: sentEventId(committed.id), type: "invoice.sent", createdAt: committed.sent_at!, data: { invoice: invoiceJson(committed, lines) } };
}

/**
 * Emits the invoice.sent webhook event that Send recorded as owed (sent_event_owed), then marks it emitted.
 * Credit notes owe none. Throws on failure, leaving the event owed for the cron's reconciler.
 *
 * The event is the one Send froze in sent_event_payload, in the same batch as the numbering: the request's own emit
 * and any later retry by the reconciler send the same id, createdAt and data, even if the invoice has since been
 * paid or voided. Rebuilt from the current row instead, a retry would carry different facts under the same event id,
 * and a receiver would see whichever copy arrived first. The frozen copy is cleared together with the owed flag:
 * once emitted it is never needed again, and the webhook delivery rows keep their own copy of the payload.
 *
 * Emit first, mark after: a failure between the two emits it again later (at least once, under the same event
 * id) rather than never. The request that sent the invoice is the only emitter until the reconciler's window
 * has passed, so the normal path emits exactly once.
 */
export async function emitOwedSentEvent(env: Env, invoice: Pick<InvoiceRow, "id">): Promise<void> {
  const owed = await env.DB.prepare("SELECT kind, sent_event_payload FROM invoices WHERE id = ? AND sent_event_owed = 1")
    .bind(invoice.id)
    .first<{ kind: InvoiceRow["kind"]; sent_event_payload: string | null }>();
  // Already emitted (by the reconciler, or an earlier try of this request), or a credit note: nothing is owed.
  if (!owed) return;
  if (owed.kind === "invoice") {
    const frozen = await frozenSentEvent(env, invoice.id, owed.sent_event_payload);
    await emitEvent(env, "invoice.sent", frozen.data, { eventId: frozen.id, createdAt: frozen.createdAt });
  }
  await env.DB.prepare("UPDATE invoices SET sent_event_owed = 0, sent_event_payload = NULL WHERE id = ? AND sent_event_owed = 1").bind(invoice.id).run();
}

/**
 * The event frozen at Send. Every invoice owing its event has one: both columns are written by the same numbering
 * UPDATE, and invoices sent before migration 0020 owe nothing. The rebuild from the current row is a defensive
 * fallback only, so an owed event is never stuck behind a missing copy.
 */
async function frozenSentEvent(env: Env, invoiceId: string, payload: string | null): Promise<SentEventEnvelope> {
  if (payload !== null) return JSON.parse(payload) as SentEventEnvelope;
  const current = await loadInvoice(env.DB, invoiceId);
  return sentEventEnvelope(current, await loadLines(env.DB, invoiceId));
}

/**
 * For request handlers: the invoice is already sent, so a webhook failure is logged and swallowed (design §5).
 * The event stays owed and the cron's reconciler emits it.
 */
async function emitSentEvent(env: Env, invoice: InvoiceRow): Promise<void> {
  try {
    await emitOwedSentEvent(env, invoice);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "invoice.sent", invoiceId: invoice.id, message: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Who gets a copy of the invoice email: the deal owner, then the deal's team, each active and none of them the
 * customer address itself. Owner first, so the History line reads "copy to <owner>, <team>".
 */
export async function dealCopies(db: D1Database, dealId: string | null, customerEmail: string): Promise<{ name: string; email: string }[]> {
  if (!dealId) return [];
  const { results } = await db
    .prepare(
      `SELECT u.name, u.email, 0 AS rank, '' AS added_at FROM deals d JOIN users u ON u.id = d.owner_id WHERE d.id = ?1 AND u.active = 1
       UNION ALL
       SELECT u.name, u.email, 1, t.added_at FROM deal_team t JOIN users u ON u.id = t.user_id WHERE t.deal_id = ?1 AND u.active = 1
       ORDER BY rank, added_at`,
    )
    .bind(dealId)
    .all<{ name: string; email: string }>();
  const customer = customerEmail.trim().toLowerCase();
  const seen = new Set<string>([customer]);
  return results.flatMap((person) => {
    const key = person.email.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ name: person.name || person.email, email: person.email }];
  });
}

/**
 * How long a delivery claim protects its holder. A queue consumer invocation is stopped after at most 15 minutes of
 * wall-clock time (Cloudflare Queues limits), and the claim is taken inside that invocation, before the PDF is
 * rendered and the email handed to the provider; a claim older than this belongs to a consumer that can no longer
 * be running, so another try of the job (or a new view link, Email again, the reconciler) may take it over.
 */
export const CLAIM_STALE_AFTER_MS = 20 * MINUTE;

/** When a job finds a live claim held by another consumer, it comes back once that claim must have gone stale. */
export const CLAIM_HELD_RETRY_SECONDS = CLAIM_STALE_AFTER_MS / 1000 + 60;

/** The claimed_at at or before which a delivery claim is stale. */
export const claimStaleCutoff = (now = new Date()): string => iso(new Date(now.getTime() - CLAIM_STALE_AFTER_MS));

/** What a delivery job tells the queue: done (ack), or come back later because another consumer holds the claim. */
export type DeliveryOutcome = { kind: "done" } | { kind: "retry"; delaySeconds: number };
const DELIVERY_DONE: DeliveryOutcome = { kind: "done" };

/**
 * The delivery email: total, due date and the view link. A failure is recorded on the invoice so the app
 * shows "Email not delivered" with a retry; the number and status never change.
 * The PDF, rendered from the same HTML, is attached; if it can't be made, the email isn't sent and the
 * reason is shown, so the customer never gets an invoice email without the invoice.
 *
 * Exclusive: the job first claims the delivery with a fresh random id (claimDelivery), and only the one consumer
 * whose claim landed renders, mails and records the outcome. Queues deliver at least once, so two consumers can
 * carry the same job; every write after the claim is guarded on this claim's id, so a duplicate can neither mail
 * nor overwrite (or release) the holder's claim.
 */
export async function deliverInvoice(env: Env, job: InvoiceDeliverJob): Promise<DeliveryOutcome> {
  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(job.invoiceId).first<InvoiceRow>();
  if (!invoice || !invoice.number) return DELIVERY_DONE;
  // Only a delivery still waiting is sent. Once the cron's reconciler has given up on a job (marked 'failed' so
  // Email again shows), a late copy of that job must not email the customer as well: a person decides. A repeat
  // of a job that already delivered ('sent') is dropped the same way.
  if (invoice.delivery_status !== "pending") return DELIVERY_DONE;
  // Only the job carrying the current view link is this delivery's. Email again (and a new view link) replaces the
  // link, so an older job arriving late would email a dead link and, by marking the delivery sent, make the
  // current job skip. The invoice's link hash is the delivery's generation: a job for another one does nothing.
  const jobTokenHash = await sha256Hex(job.viewToken);
  if (invoice.view_token_hash !== jobTokenHash) return DELIVERY_DONE;

  // Claimed before the PDF is rendered, so a duplicate consumer never gets as far as recording a PDF failure over
  // the holder's delivery. From here a new view link or Email again is refused (delivery_in_progress) until this
  // job records its outcome or the claim goes stale.
  const claimId = randomToken();
  const claim = await claimDelivery(env.DB, invoice.id, jobTokenHash, claimId);
  if (claim === "held") return { kind: "retry", delaySeconds: CLAIM_HELD_RETRY_SECONDS };
  if (claim === "gone") return DELIVERY_DONE;
  // Every outcome below lands only while this claim is still the delivery's and its link is still the current one.
  // Turning the link off (DELETE /view-link) keeps the claim, so no other job can mail until this one exits, but
  // clears the link: this job then sees it before mailing and stops, and a revoked link's email is never recorded
  // as sent. The claim is released when this job exits, whatever happened (releaseOwnClaim).
  const ourClaim = "id = ? AND delivery_claim_id = ? AND view_token_hash = ? AND delivery_status = 'pending'";
  const releaseClaim = "delivery_claim_id = NULL, delivery_claimed_at = NULL";
  const releaseOwnClaim = () =>
    env.DB.prepare(`UPDATE invoices SET ${releaseClaim} WHERE id = ? AND delivery_claim_id = ?`).bind(invoice.id, claimId);

  const billTo = JSON.parse(invoice.bill_to) as { name: string; contactName: string; email: string };
  // Who it's from comes from the frozen snapshot, like the invoice itself: a rename after Send changes neither.
  const snapshot = invoice.snapshot ? (JSON.parse(invoice.snapshot) as InvoiceSnapshot) : null;
  const from = snapshot?.seller.name || env.APP_NAME;
  const replyTo = snapshot?.seller.email ?? "";
  const link = `${env.APP_ORIGIN}${viewPath(job.viewToken)}`;
  const what = invoice.kind === "credit_note" ? "Credit note" : "Invoice";
  const total = `${invoice.currency} ${formatAmount(invoice.total_minor, invoice.currency)}`;
  const lines = [
    billTo.contactName ? `Hello ${billTo.contactName},` : "Hello,",
    "",
    invoice.kind === "credit_note"
      ? `${from} has issued credit note ${invoice.number} for ${total}.`
      : `${from} has sent you invoice ${invoice.number} for ${total}, due ${formatDate(invoice.due_date)}.`,
    "",
    `View it online: ${link}`,
    "",
    replyTo ? `Questions? Reply to ${replyTo}.` : "",
  ].filter((l, i, all) => l !== "" || all[i - 1] !== "");
  const recordFailure = (error: unknown) =>
    recordDeliveryFailed(env, job, error, `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, ${releaseClaim} WHERE ${ourClaim}`, invoice.id, claimId, jobTokenHash).then(() =>
      releaseOwnClaim().run(),
    );
  if (!billTo.email.trim()) {
    // A credit note may have no address: make its PDF for download and leave it un-emailed.
    try {
      if (!invoice.pdf_key) await renderInvoicePdf(env, invoice);
      await env.DB.batch([
        env.DB.prepare(`UPDATE invoices SET delivery_status = NULL, delivery_error = '', ${releaseClaim} WHERE ${ourClaim}`).bind(invoice.id, claimId, jobTokenHash),
        releaseOwnClaim(),
      ]);
    } catch (error) {
      await recordFailure(error);
    }
    return DELIVERY_DONE;
  }
  let pdf: ArrayBuffer | undefined;
  let copies: { name: string; email: string }[];
  try {
    // The PDF is made once, on the first delivery; a retry reuses the stored file (design §9).
    pdf = invoice.pdf_key ? await (await env.FILES.get(invoice.pdf_key))?.arrayBuffer() : await renderInvoicePdf(env, invoice);
    copies = await dealCopies(env.DB, invoice.deal_id, billTo.email);
  } catch (error) {
    await recordFailure(error);
    return DELIVERY_DONE;
  }
  // Last look before the email leaves: the link may have been turned off while the PDF was made. Then nothing is
  // mailed, and the claim is let go so a new link's job can deliver.
  const stillOurs = await env.DB.prepare(`SELECT 1 AS ours FROM invoices WHERE ${ourClaim}`).bind(invoice.id, claimId, jobTokenHash).first<{ ours: number }>();
  if (!stillOurs) {
    await releaseOwnClaim().run();
    return DELIVERY_DONE;
  }
  try {
    await sendMail(env, {
      from: { email: env.MAIL_FROM, name: from },
      to: billTo.email,
      // The deal owner and team get a copy (the "Copies" box). Bcc keeps colleagues' addresses off the customer's copy.
      ...(copies.length ? { bcc: copies.map((person) => person.email) } : {}),
      ...(replyTo ? { replyTo } : {}),
      subject: `${what} ${invoice.number} from ${from}`,
      text: lines.join("\n"),
      ...(pdf ? { attachments: [{ disposition: "attachment" as const, filename: `${invoice.number}.pdf`, type: "application/pdf", content: pdf }] } : {}),
    });
    // A worker that dies right here (after the provider took the email, before this write) leaves the claim held.
    // The queue's retry of this job waits until the claim is stale (CLAIM_HELD_RETRY_SECONDS), then claims and mails
    // again: at least once, never silently lost.
    await env.DB.batch([
      env.DB.prepare(`UPDATE invoices SET delivery_status = 'sent', delivery_error = '', ${releaseClaim} WHERE ${ourClaim}`).bind(invoice.id, claimId, jobTokenHash),
      releaseOwnClaim(),
      // For the invoice's History ("Emailed to … with PDF, copy to …"). Names only, never addresses. Written even
      // when the guard above matched nothing (the link was revoked mid-send): this email did go out.
      auditStatement(env.DB, { actorId: null, action: "invoice.emailed", objectType: "invoice", objectId: invoice.id, detail: { to: billTo.contactName || billTo.name, copyTo: copies.length ? copies.map((person) => person.name).join(", ") : null } }),
    ]);
  } catch (error) {
    await recordFailure(error);
  }
  return DELIVERY_DONE;
}

/**
 * Claims this job's delivery under `claimId`, if it is still the current, pending one and no other consumer holds a
 * live claim. "claimed": this consumer is the only one that may mail. "held": another consumer's claim is live (a
 * duplicate delivery of the job, or this job's own earlier try that crashed after claiming): come back once it is
 * stale. "gone": nothing to do (an outcome or a newer link landed meanwhile).
 */
async function claimDelivery(db: D1Database, invoiceId: string, jobTokenHash: string, claimId: string): Promise<"claimed" | "held" | "gone"> {
  const now = new Date();
  const claimed = await db
    .prepare(
      `UPDATE invoices SET delivery_claim_id = ?, delivery_claimed_at = ?
        WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'
          AND (delivery_claim_id IS NULL OR delivery_claimed_at <= ?)`,
    )
    .bind(claimId, iso(now), invoiceId, jobTokenHash, claimStaleCutoff(now))
    .run();
  if (claimed.meta.changes === 1) return "claimed";
  const held = await db
    .prepare("SELECT 1 AS held FROM invoices WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending' AND delivery_claim_id IS NOT NULL")
    .bind(invoiceId, jobTokenHash)
    .first<{ held: number }>();
  return held ? "held" : "gone";
}

/** Logs a delivery failure without the address (the message is the provider's reason) and records it with `sql`. */
async function recordDeliveryFailed(
  env: Env,
  job: InvoiceDeliverJob,
  error: unknown,
  sql: string,
  invoiceId: string,
  claimId: string,
  jobTokenHash: string,
): Promise<void> {
  const reason = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
  console.error(JSON.stringify({ level: "error", job: job.type, message: reason }));
  await env.DB.prepare(sql).bind(reason, invoiceId, claimId, jobTokenHash).run();
}

/**
 * A delivery whose email is not on its way right now, as an SQL condition on invoices with one parameter: bind
 * claimStaleCutoff(). While a job holds a live claim, changing the link would leave the customer with an email
 * carrying a dead link, and a replacement job would mail them twice, so a new view link and Email again wait until
 * the job records its outcome. A stale claim (its consumer can no longer be running) does not block them; they
 * clear it. IS NOT keeps a NULL delivery_status from making the whole condition NULL.
 */
export const DELIVERY_NOT_IN_PROGRESS = "(delivery_claim_id IS NULL OR delivery_status IS NOT 'pending' OR delivery_claimed_at <= ?)";

/** The answer to a new view link or Email again while DELIVERY_NOT_IN_PROGRESS does not hold. */
export const deliveryInProgress = () => new AppError(409, "delivery_in_progress", "The email is being sent. Try again in a moment.");
