import { RETURNED_TO_DRAFT, sendApprovedInvoice } from "../invoices/approvals";
import type { InvoiceRow } from "../invoices/repo";
import { DELIVERY_NOT_QUEUED, emitOwedSentEvent } from "../invoices/send";
import { AppError } from "../lib/errors";
import { MINUTE, iso } from "../lib/time";

// The cron's invoice reconciler. Send, the last approval and Email again each take several writes and a queue
// call; when two of those fail in a row (D1 or the queue unreachable), the request can't record what it left
// unfinished. Rather than another layer of try/catch per path, every state such a failure can leave is
// recognisable from the rows alone, and this repairs it on the next cron run, so any combination converges:
//
//   1. a delivery still 'pending' that never got a job into the queue (no delivery_queued_at for its link) long
//      after it went pending: marked failed, so the app shows "Email not delivered" with Email again. Never
//      re-sent here: whether to email the customer is a person's call. A delivery whose job was queued is left
//      alone however long the queue holds it (a backlog, or a paused queue);
//   2. an invoice awaiting approval whose every step is approved (the last approval was recorded, the send that
//      should follow it was not): sent as the last approver, or back to draft if Send refuses;
//   3. an invoice.sent webhook event still owed (sent_event_owed) after its request is long finished: emitted.

/**
 * How long a delivery may stay 'pending' with no queued job recorded before it counts as having none. The window
 * covers a request still between its pending write and its queue call (or the mark after it), which takes
 * seconds. Queued jobs are never timed out here: time waiting in the queue is unbounded (a paused queue), and
 * the job itself records its outcome. Should a job turn up after its delivery was failed, it skips a delivery no
 * longer 'pending' (deliverInvoice), so marking it failed can never cause a second email by itself.
 */
export const DELIVERY_STALE_AFTER_MS = 30 * MINUTE;

/** How long after its last approval an invoice still awaiting approval counts as stranded. A live request takes seconds. */
export const STRANDED_APPROVAL_AFTER_MS = 15 * MINUTE;

/**
 * How long after Send an owed invoice.sent event is the reconciler's to emit. Until then only the sending request
 * emits it, so the two never race and the normal path emits exactly once.
 */
export const OWED_EVENT_AFTER_MS = 15 * MINUTE;

/** Rows repaired per kind per run, so one run stays well inside the cron's time; the rest wait 15 minutes. */
export const RECONCILE_BATCH = 25;

export interface ReconcileResult {
  deliveriesMarkedFailed: number;
  approvalsSent: number;
  approvalsReturnedToDraft: number;
  approvalsLeftForNextRun: number;
  sentEventsEmitted: number;
}

/**
 * Runs every repair. Each one is independent and isolated: a failure in one is logged and the others still run.
 * Stranded approvals go first, so an invoice they send starts its own (fresh) delivery and event windows.
 */
export async function reconcileInvoices(env: Env, now = new Date()): Promise<ReconcileResult> {
  const result: ReconcileResult = { deliveriesMarkedFailed: 0, approvalsSent: 0, approvalsReturnedToDraft: 0, approvalsLeftForNextRun: 0, sentEventsEmitted: 0 };
  await isolated("strandedApprovals", async () => Object.assign(result, await finishStrandedApprovals(env, now)));
  await isolated("staleDeliveries", async () => {
    result.deliveriesMarkedFailed = await failStaleDeliveries(env.DB, now);
  });
  await isolated("owedSentEvents", async () => {
    result.sentEventsEmitted = await emitOwedSentEvents(env, now);
  });
  return result;
}

async function isolated(repair: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    logRepairFailure(repair, undefined, error);
  }
}

function logRepairFailure(repair: string, invoiceId: string | undefined, error: unknown): void {
  console.error(JSON.stringify({ level: "error", cron: "reconcileInvoices", repair, invoiceId, message: error instanceof Error ? error.message : String(error) }));
}

const cutoff = (now: Date, ageMs: number) => iso(new Date(now.getTime() - ageMs));

/**
 * Repair 1: deliveries 'pending' for longer than DELIVERY_STALE_AFTER_MS whose job was never queued for the
 * current link (delivery_queued_at unset) become failed with the same reason a failed queue call records
 * (DELIVERY_NOT_QUEUED). Guarded on 'pending' and the missing mark again in the UPDATE, so neither an outcome the
 * delivery job records meanwhile nor a job queued meanwhile is overwritten.
 */
export async function failStaleDeliveries(db: D1Database, now: Date): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?
        WHERE delivery_status = 'pending' AND delivery_queued_at IS NULL
          AND id IN (SELECT id FROM invoices WHERE delivery_status = 'pending' AND delivery_queued_at IS NULL AND delivery_pending_since <= ?
                      ORDER BY delivery_pending_since LIMIT ?)`,
    )
    .bind(DELIVERY_NOT_QUEUED, cutoff(now, DELIVERY_STALE_AFTER_MS), RECONCILE_BATCH)
    .run();
  return result.meta.changes;
}

interface StrandedApproval {
  id: string;
  /** The invoice version the completed route was approved at; the send is guarded on it (sendApprovedInvoice). */
  version: number;
  approver_id: string;
  approver_name: string;
  approver_email: string;
  approved_at: string;
}

/**
 * Invoices awaiting approval whose current route (the rows created for the invoice's current version) exists and
 * is wholly approved, with nothing waiting anywhere, and whose last approval is older than
 * STRANDED_APPROVAL_AFTER_MS. Rows of an earlier route (before a Return, Withdraw or refused send) carry another
 * route_version and are never counted: an old approval must not send a later revision.
 */
async function findStrandedApprovals(db: D1Database, now: Date): Promise<StrandedApproval[]> {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.version, last.acted_by AS approver_id, u.name AS approver_name, u.email AS approver_email, last.acted_at AS approved_at
         FROM invoices i
         JOIN route_recipients last ON last.id = (
                SELECT r.id FROM route_recipients r
                 WHERE r.subject_type = 'invoice' AND r.subject_id = i.id AND r.route_version = i.version
                   AND r.role = 'approve' AND r.status = 'approved'
                 ORDER BY r.acted_at DESC LIMIT 1)
         JOIN users u ON u.id = last.acted_by
        WHERE i.status = 'awaiting_approval'
          AND NOT EXISTS (SELECT 1 FROM route_recipients w
                           WHERE w.subject_type = 'invoice' AND w.subject_id = i.id AND w.role != 'copy'
                             AND (w.status = 'waiting' OR (w.route_version = i.version AND w.status != 'approved')))
          AND last.acted_at <= ?
        ORDER BY last.acted_at LIMIT ?`,
    )
    .bind(cutoff(now, STRANDED_APPROVAL_AFTER_MS), RECONCILE_BATCH)
    .all<StrandedApproval>();
  return results;
}

/**
 * Repair 2: retries the send of each stranded approval once per run, through the same path as the last approval
 * (sendApprovedInvoice), as the person whose approval completed the route. A readiness refusal returns it to
 * draft with its invoice.send_refused audit row in one batch and tells the submitter, as the live path does
 * (that path answers RETURNED_TO_DRAFT). Any other failure leaves it for the next run.
 */
export async function finishStrandedApprovals(
  env: Env,
  now: Date,
): Promise<Pick<ReconcileResult, "approvalsSent" | "approvalsReturnedToDraft" | "approvalsLeftForNextRun">> {
  const outcome = { approvalsSent: 0, approvalsReturnedToDraft: 0, approvalsLeftForNextRun: 0 };
  for (const stranded of await findStrandedApprovals(env.DB, now)) {
    const approver = { id: stranded.approver_id, name: stranded.approver_name, email: stranded.approver_email };
    try {
      // Carries the selected version: a withdrawal, edit and resubmission after this selection makes the send a
      // no-op, and sendApprovedInvoice re-checks that every step of the current route is approved.
      const after = await sendApprovedInvoice(env, stranded.id, stranded.version, approver, stranded.approved_at);
      // Not sent: still stranded (tried again next run), or superseded since it was selected (then nothing
      // changed and the next run no longer selects it).
      if (after.status === "awaiting_approval" || after.status === "draft") outcome.approvalsLeftForNextRun++;
      else outcome.approvalsSent++;
    } catch (error) {
      if (error instanceof AppError && error.code === RETURNED_TO_DRAFT) {
        outcome.approvalsReturnedToDraft++;
      } else {
        // Includes a send committed here whose delivery then answered an error: its own repairs (1 and 3) finish it.
        outcome.approvalsLeftForNextRun++;
        logRepairFailure("strandedApprovals", stranded.id, error);
      }
    }
  }
  return outcome;
}

/** Repair 3: emits every invoice.sent event still owed OWED_EVENT_AFTER_MS after its Send, oldest first. */
export async function emitOwedSentEvents(env: Env, now: Date): Promise<number> {
  const { results } = await env.DB.prepare("SELECT * FROM invoices WHERE sent_event_owed = 1 AND sent_at <= ? ORDER BY sent_at LIMIT ?")
    .bind(cutoff(now, OWED_EVENT_AFTER_MS), RECONCILE_BATCH)
    .all<InvoiceRow>();
  let emitted = 0;
  for (const invoice of results) {
    try {
      await emitOwedSentEvent(env, invoice);
      emitted++;
    } catch (error) {
      logRepairFailure("owedSentEvents", invoice.id, error);
    }
  }
  return emitted;
}
