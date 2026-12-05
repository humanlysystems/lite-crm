import { auditStatement } from "../audit";
import { sendMail } from "../email/send-mail";
import { emitEvent } from "../events";
import { randomToken, sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/time";
import { COUNTER_KEYS, formatNumber, getBusinessProfile, getCounter, getInvoiceSettings, getPrintApproverName, getSealMode, sealApplies } from "./billing-settings";
import { renderInvoicePdf } from "./pdf";
import { type ApprovedBy, formatAmount, formatDate } from "./render";
import { type InvoiceRow, type InvoiceSnapshot, buildSnapshot, invoiceJson, loadInvoice, loadLines, todayIso } from "./repo";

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
export async function sealCheck(env: Env, invoice: Pick<InvoiceRow, "apply_seal">, userId: string): Promise<boolean> {
  if (!sealApplies(await getSealMode(env.DB), invoice.apply_seal)) return false;
  const user = await env.DB.prepare("SELECT can_apply_seal FROM users WHERE id = ? AND active = 1").bind(userId).first<{ can_apply_seal: number }>();
  if (user?.can_apply_seal !== 1) throw new AppError(403, "seal_not_allowed", "This invoice carries the company seal, and you don't have permission to apply it. Ask an Admin.");
  if (!(await getBusinessProfile(env.DB)).sealKey) throw new AppError(400, "no_seal", "Upload the company seal under Business details first.");
  return true;
}

/**
 * The refusals Send can make that depend on today's settings rather than on the draft's version: the seal
 * permission and a tax rate edited since an older line was saved. The last approver runs this before their
 * approval is recorded, so a refusal leaves the approval step open instead of approved-but-unsent.
 */
export async function assertReadyToSend(env: Env, invoice: InvoiceRow, sealUserId: string): Promise<void> {
  await sealCheck(env, invoice, sealUserId);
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
}

/**
 * Gives the draft its number and freezes it, in one D1 batch (design §7):
 *   1. make sure the counter row exists;
 *   2. set number, status 'sent' and the snapshot, only if the draft is unchanged (version) AND the counter
 *      still holds the number we read;
 *   3. move the counter on, only if step 2 changed a row.
 * A batch is one transaction, so either both happen or neither: a lost race or a stale edit leaves no gap.
 */
export async function sendInvoice(env: Env, invoiceId: string, version: number, actorId: string, options: SendOptions = {}): Promise<{ invoice: InvoiceRow; viewToken: string }> {
  const from = options.from ?? "draft";
  for (let attempt = 0; attempt < 3; attempt++) {
    const invoice = await loadInvoice(env.DB, invoiceId);
    if (invoice.status !== from) throw new AppError(409, "not_draft", from === "draft" ? "This invoice has already been sent." : "This invoice isn't waiting for approval.");
    if (invoice.version !== version) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
    const lineCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM invoice_lines WHERE invoice_id = ?").bind(invoiceId).first<{ n: number }>();
    if (!lineCount || lineCount.n === 0) throw new AppError(400, "no_lines", "Add at least one line before sending.");
    const billTo = JSON.parse(invoice.bill_to) as { name: string; email: string };
    if (!billTo.name.trim()) throw new AppError(400, "no_bill_to", "Add who the invoice is for before sending.");
    if (invoice.kind === "invoice" && !billTo.email.trim()) throw new AppError(400, "no_email", "Add the email the invoice goes to before sending.");

    const sealed = await sealCheck(env, invoice, options.sealUserId ?? actorId);
    const [settings, counter, built, profile, printApprover] = await Promise.all([
      getInvoiceSettings(env.DB),
      getCounter(env.DB, invoice.kind),
      buildSnapshot(env, invoice, "send"),
      getBusinessProfile(env.DB),
      getPrintApproverName(env.DB),
    ]);
    // The approver's name is frozen into the snapshot only while "Print approver name on invoice" is on, so
    // turning the switch later never changes an invoice already sent. The seal file in use now is recorded,
    // so later previews show the seal this PDF carries.
    const snapshot: InvoiceSnapshot = { ...built, approvedBy: printApprover ? (options.approvedBy ?? null) : null, sealed, sealKey: sealed ? profile.sealKey : null };
    const number = formatNumber(invoice.kind === "credit_note" ? settings.creditPrefix : settings.prefix, counter);
    const counterKey = COUNTER_KEYS[invoice.kind];
    const viewToken = randomToken();
    const now = nowIso();
    const today = todayIso();

    const statements = [
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO NOTHING").bind(counterKey, now),
      env.DB
        .prepare(
          `UPDATE invoices SET number = ?, status = 'sent', snapshot = ?, issue_date = ?, sent_at = ?, view_token_hash = ?,
                  delivery_status = 'pending', delivery_error = '', delivery_pending_since = ?, delivery_queued_at = NULL, delivery_claimed_at = NULL,
                  sent_event_owed = CASE WHEN kind = 'invoice' THEN 1 ELSE 0 END,
                  version = version + 1, updated_at = ?, updated_by = ?
            WHERE id = ? AND status = ? AND version = ?
              AND (SELECT value FROM settings WHERE key = ?) = ?`,
        )
        .bind(number, JSON.stringify(snapshot), today, now, await sha256Hex(viewToken), now, now, actorId, invoiceId, from, version, counterKey, String(counter)),
      env.DB.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ? AND changes() = 1").bind(String(counter + 1), now, counterKey, String(counter)),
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
    const results = await env.DB.batch(statements);
    if (results[1]!.meta.changes === 1) {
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
 * Known gap: if the queue refuses and recording that failure fails too, the delivery stays pending with the mark
 * set and nothing in the queue. It takes both the queue and D1 failing within one request.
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
 * forever. Marking it failed shows "Email not delivered" with Email again. Guarded on the job's link and on
 * 'pending', so a newer delivery (Email again, a new view link) or an outcome recorded meanwhile is left alone.
 */
export async function failDeadDeliveryJob(env: Env, job: InvoiceDeliverJob): Promise<void> {
  await env.DB.prepare(
    "UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claimed_at = NULL WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'",
  )
    .bind(DELIVERY_JOB_GAVE_UP, job.invoiceId, await sha256Hex(job.viewToken))
    .run();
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

/**
 * Emits the invoice.sent webhook event that Send recorded as owed (sent_event_owed), then marks it emitted.
 * Credit notes owe none. Throws on failure, leaving the event owed for the cron's reconciler.
 *
 * Emit first, mark after: a failure between the two emits it again later (at least once, under the same event
 * id) rather than never. The request that sent the invoice is the only emitter until the reconciler's window
 * has passed, so the normal path emits exactly once.
 */
export async function emitOwedSentEvent(env: Env, invoice: InvoiceRow): Promise<void> {
  if (invoice.kind === "invoice") {
    await emitEvent(env, "invoice.sent", { invoice: invoiceJson(invoice, await loadLines(env.DB, invoice.id)) }, { eventId: sentEventId(invoice.id) });
  }
  await env.DB.prepare("UPDATE invoices SET sent_event_owed = 0 WHERE id = ? AND sent_event_owed = 1").bind(invoice.id).run();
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

/** The deal owner who gets a copy of the invoice email: an active person, and not the customer address itself. */
export async function dealOwnerCopy(db: D1Database, dealId: string | null, customerEmail: string): Promise<{ name: string; email: string } | null> {
  if (!dealId) return null;
  const owner = await db
    .prepare("SELECT u.name, u.email FROM deals d JOIN users u ON u.id = d.owner_id WHERE d.id = ? AND u.active = 1")
    .bind(dealId)
    .first<{ name: string; email: string }>();
  if (!owner || owner.email.toLowerCase() === customerEmail.trim().toLowerCase()) return null;
  return { name: owner.name || owner.email, email: owner.email };
}

/**
 * The delivery email: total, due date and the view link. A failure is recorded on the invoice so the app
 * shows "Email not delivered" with a retry; the number and status never change.
 * The PDF, rendered from the same HTML, is attached; if it can't be made, the email isn't sent and the
 * reason is shown, so the customer never gets an invoice email without the invoice.
 */
export async function deliverInvoice(env: Env, job: InvoiceDeliverJob): Promise<void> {
  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(job.invoiceId).first<InvoiceRow>();
  if (!invoice || !invoice.number) return;
  // Only a delivery still waiting is sent. Once the cron's reconciler has given up on a job that never ran (marked
  // 'failed' so Email again shows), a late copy of that job must not email the customer as well: a person
  // decides. A repeat of a job that already delivered ('sent') is dropped the same way.
  if (invoice.delivery_status !== "pending") return;
  // Only the job carrying the current view link is this delivery's. Email again (and a new view link) replaces the
  // link, so an older job arriving late would email a dead link and, by marking the delivery sent, make the
  // current job skip. The invoice's link hash is the delivery's generation: a job for another one does nothing.
  const jobTokenHash = await sha256Hex(job.viewToken);
  if (invoice.view_token_hash !== jobTokenHash) return;
  // Every outcome below is written only while this job's delivery is still the current, pending one.
  const thisDelivery = "id = ? AND view_token_hash = ? AND delivery_status = 'pending'";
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
  if (!billTo.email.trim()) {
    // A credit note may have no address: make its PDF for download and leave it un-emailed.
    try {
      if (!invoice.pdf_key) await renderInvoicePdf(env, invoice);
      await env.DB.prepare(`UPDATE invoices SET delivery_status = NULL, delivery_error = '' WHERE ${thisDelivery}`).bind(invoice.id, jobTokenHash).run();
    } catch (error) {
      await env.DB.prepare(`UPDATE invoices SET delivery_status = 'failed', delivery_error = ? WHERE ${thisDelivery}`)
        .bind(error instanceof Error ? error.message.slice(0, 300) : "unknown error", invoice.id, jobTokenHash)
        .run();
    }
    return;
  }
  let pdf: ArrayBuffer | undefined;
  let copy: { name: string; email: string } | null;
  try {
    // The PDF is made once, on the first delivery; a retry reuses the stored file (design §9).
    pdf = invoice.pdf_key ? await (await env.FILES.get(invoice.pdf_key))?.arrayBuffer() : await renderInvoicePdf(env, invoice);
    copy = await dealOwnerCopy(env.DB, invoice.deal_id, billTo.email);
  } catch (error) {
    // Nothing was mailed, so the delivery need not be claimed for this: the link guard alone keeps a newer one safe.
    // Clears a claim left by an earlier try of this same job that crashed after claiming.
    await recordDeliveryFailed(env, job, error, `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claimed_at = NULL WHERE ${thisDelivery}`, invoice.id, jobTokenHash);
    return;
  }
  // The link was read long before here, and rendering the PDF can take a while: a new view link made meanwhile
  // must not leave this job mailing the revoked link (and the replacement job mailing again). Claiming re-checks
  // the link in the same statement that marks the email as on its way, and from then on a new view link or
  // Email again is refused (delivery_in_progress) until this job records its outcome.
  if (!(await claimDelivery(env.DB, invoice.id, jobTokenHash))) return;
  // Outcomes after the claim need it still held. Only a revoked link (DELETE /view-link) releases it meanwhile, and
  // then the delivery is left pending for the reconciler, so the revoked link's email is not reported as sent.
  const claimedDelivery = `${thisDelivery} AND delivery_claimed_at IS NOT NULL`;
  try {
    await sendMail(env, {
      from: { email: env.MAIL_FROM, name: from },
      to: billTo.email,
      // The deal owner gets a copy (the mock's "Copies" box). Bcc keeps a colleague's address off the customer's copy.
      ...(copy ? { bcc: copy.email } : {}),
      ...(replyTo ? { replyTo } : {}),
      subject: `${what} ${invoice.number} from ${from}`,
      text: lines.join("\n"),
      ...(pdf ? { attachments: [{ disposition: "attachment" as const, filename: `${invoice.number}.pdf`, type: "application/pdf", content: pdf }] } : {}),
    });
    // A worker that dies right here (after the provider took the email, before this write) leaves the claim held
    // and the job is retried by the queue, which claims again and mails again: at least once, never silently lost.
    await env.DB.batch([
      env.DB.prepare(`UPDATE invoices SET delivery_status = 'sent', delivery_error = '', delivery_claimed_at = NULL WHERE ${claimedDelivery}`).bind(invoice.id, jobTokenHash),
      // For the invoice's History ("Emailed to … with PDF, copy to …"). Names only, never addresses. Written even
      // when the guard above matched nothing (the link was revoked mid-send): this email did go out.
      auditStatement(env.DB, { actorId: null, action: "invoice.emailed", objectType: "invoice", objectId: invoice.id, detail: { to: billTo.contactName || billTo.name, copyTo: copy?.name ?? null } }),
    ]);
  } catch (error) {
    await recordDeliveryFailed(env, job, error, `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claimed_at = NULL WHERE ${claimedDelivery}`, invoice.id, jobTokenHash);
  }
}

/**
 * Marks this job's delivery as on its way to the mail provider, if it is still the current, pending one, and says
 * whether it is. An already-held claim with the same link is taken again: that is the queue retrying this same
 * job after a crash, which must be able to finish.
 */
async function claimDelivery(db: D1Database, invoiceId: string, jobTokenHash: string): Promise<boolean> {
  const claimed = await db
    .prepare("UPDATE invoices SET delivery_claimed_at = ? WHERE id = ? AND view_token_hash = ? AND delivery_status = 'pending'")
    .bind(nowIso(), invoiceId, jobTokenHash)
    .run();
  return claimed.meta.changes === 1;
}

/** Logs a delivery failure without the address (the message is the provider's reason) and records it with `sql`. */
async function recordDeliveryFailed(env: Env, job: InvoiceDeliverJob, error: unknown, sql: string, invoiceId: string, jobTokenHash: string): Promise<void> {
  const reason = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
  console.error(JSON.stringify({ level: "error", job: job.type, message: reason }));
  await env.DB.prepare(sql).bind(reason, invoiceId, jobTokenHash).run();
}

/**
 * A delivery whose email may be on its way right now (claimed by its job), as an SQL condition on invoices. Changing
 * the link then would leave the customer with an email carrying a dead link, and a replacement job would mail
 * them twice, so a new view link and Email again wait until the job records its outcome. IS NOT keeps a NULL
 * delivery_status from making the whole condition NULL.
 */
export const DELIVERY_NOT_IN_PROGRESS = "(delivery_claimed_at IS NULL OR delivery_status IS NOT 'pending')";

/** The answer to a new view link or Email again while DELIVERY_NOT_IN_PROGRESS does not hold. */
export const deliveryInProgress = () => new AppError(409, "delivery_in_progress", "The email is being sent. Try again in a moment.");
