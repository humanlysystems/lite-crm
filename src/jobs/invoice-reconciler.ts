import { RETURNED_TO_DRAFT, adoptRolloutRouteRows, sendApprovedInvoice } from "../invoices/approvals";
import type { InvoiceRow } from "../invoices/repo";
import { DELIVERY_JOB_GAVE_UP, DELIVERY_NOT_IN_PROGRESS, DELIVERY_NOT_QUEUED, claimStaleCutoff, emitOwedSentEvent } from "../invoices/send";
import { AppError } from "../lib/errors";
import { DAY, MINUTE, iso } from "../lib/time";

// The cron's invoice reconciler. Send, the last approval and Email again each take several writes and a queue
// call; when two of those fail in a row (D1 or the queue unreachable), the request can't record what it left
// unfinished. Rather than another layer of try/catch per path, every state such a failure can leave is
// recognisable from the rows alone, and this repairs it on the next cron run, so any combination converges:
//
//   1. a delivery still 'pending' that never got a job into the queue (no delivery_queued_at for its link) long
//      after it went pending: marked failed, so the app shows "Email not delivered" with Email again. Never
//      re-sent here: whether to email the customer is a person's call. A delivery whose job was queued is left
//      alone while the queue may still hold that job (a backlog, or a paused queue); past the longest a message
//      can live in the queue, any delivery still pending is marked failed whatever its marks say (the backstop),
//      so a mark with no job behind it can never strand a delivery. Neither touches a delivery whose job holds
//      a live claim (it may be mailing right now);
//   2. an invoice awaiting approval whose every step is approved (the last approval was recorded, the send that
//      should follow it was not): sent as the last approver, or back to draft if Send refuses;
//   3. an invoice.sent webhook event still owed (sent_event_owed) after its request is long finished: emitted.
//
// Before those, two rollout fix-ups adopt what the previous Worker wrote while migration 0020 was already applied
// (it doesn't know the new columns): route rows without route_version, and deliveries it set pending without
// starting their window. Migration 0020 can't do this with triggers: D1 counts trigger writes in a statement's
// meta.changes, and the previous Worker requires exactly 1 from its writes.

/**
 * How long a delivery may stay 'pending' with no queued job recorded before it counts as having none. The window
 * covers a request still between its pending write and its queue call (or the mark after it), which takes
 * seconds. Queued jobs are left to the backstop below: a job may wait in a paused or backlogged queue for as long
 * as the queue keeps it. Should a job turn up after its delivery was failed, it skips a delivery no longer
 * 'pending' (deliverInvoice), so marking it failed can never cause a second email by itself.
 */
export const DELIVERY_STALE_AFTER_MS = 30 * MINUTE;

/**
 * The longest a message can live in the JOBS queue. Cloudflare Queues deletes a message once it is older than the
 * queue's message retention period, without running it again or sending it to the dead-letter queue. The queues
 * are created by scripts/deploy.mjs with `wrangler queues create` and no retention option, so they keep
 * Cloudflare's default: 345600 seconds (4 days), per developers.cloudflare.com/queues/configuration/configure-queues/
 * (configurable up to 14 days; raise this if the queue's retention is ever raised).
 */
export const QUEUE_MESSAGE_RETENTION_MS = 4 * DAY;

/**
 * The backstop: a delivery 'pending' this long after it went pending has no job that can still run, whatever its
 * queued mark says (a request that died between the mark and JOBS.send, a queue refusal whose failure write also
 * failed, a message the queue expired, rows the 0020 backfill marked queued whose job was long gone). The day of
 * margin covers clock skew and a message handed to the queue a little after delivery_pending_since. If the queue's
 * retention is longer than assumed, a still-queued job then finds the delivery failed and skips: the invoice shows
 * Email again, never a second email.
 */
export const DELIVERY_BACKSTOP_AFTER_MS = QUEUE_MESSAGE_RETENTION_MS + DAY;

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
  rolloutRoutesAdopted: number;
  rolloutDeliveriesAdopted: number;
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
  const result: ReconcileResult = {
    rolloutRoutesAdopted: 0,
    rolloutDeliveriesAdopted: 0,
    deliveriesMarkedFailed: 0,
    approvalsSent: 0,
    approvalsReturnedToDraft: 0,
    approvalsLeftForNextRun: 0,
    sentEventsEmitted: 0,
  };
  // First, so the repairs below see the adopted rows: a stranded approval is found only by its route_version, and
  // a delivery the previous Worker set pending has no window for the stale-delivery repairs to measure.
  await isolated("rolloutRoutes", async () => {
    result.rolloutRoutesAdopted = await adoptRolloutRouteRows(env.DB);
  });
  await isolated("rolloutDeliveries", async () => {
    result.rolloutDeliveriesAdopted = await adoptRolloutDeliveries(env.DB, now);
  });
  await isolated("strandedApprovals", async () => Object.assign(result, await finishStrandedApprovals(env, now)));
  await isolated("staleDeliveries", async () => {
    result.deliveriesMarkedFailed = await failStaleDeliveries(env.DB, now);
  });
  await isolated("expiredDeliveries", async () => {
    result.deliveriesMarkedFailed += await failExpiredDeliveries(env.DB, now);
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
 * Rollout fix-up: a delivery 'pending' for a link other than the one its window was started for
 * (delivery_pending_for) was set pending by the previous Worker during the rollout, by Send, Email again or a new
 * view link, none of which wrote delivery_pending_since, delivery_pending_for or the queued mark. Its Send and Email
 * again queued the job in the same request, so, as migration 0020's backfill does, the window and the queued mark
 * start now; the backstop still fails one whose job never arrived or carries an older link (that Worker's new view
 * link queued no replacement job), so Email again shows. Any claim belongs to a job carrying an earlier link (every
 * claim and outcome write is guarded on the link), so it is cleared. A revoked link (view_token_hash NULL) is left
 * alone: no job can deliver it, and the reconciler must still be able to fail it so Email again shows.
 *
 * The current code always writes delivery_pending_for with the link in the same statement, so its rows never match.
 */
export async function adoptRolloutDeliveries(db: D1Database, now: Date): Promise<number> {
  const at = iso(now);
  const result = await db
    .prepare(
      `UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = ?, delivery_pending_for = view_token_hash,
              delivery_claim_id = NULL, delivery_claimed_at = NULL
        WHERE delivery_status = 'pending' AND view_token_hash IS NOT NULL AND delivery_pending_for IS NOT view_token_hash
          AND ${DELIVERY_NOT_IN_PROGRESS}`,
    )
    // A live claim is a current job mailing this very link right now (claims are taken only for the current link):
    // it is left to finish and record its outcome, never cut off here.
    .bind(at, at, claimStaleCutoff(now))
    .run();
  // A rollout delivery whose link was then turned off has no window at all (the previous Worker never wrote one),
  // and no job can deliver it: its window starts now, unqueued, so the 30-minute repair fails it and Email again shows.
  const revoked = await db
    .prepare(
      `UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = NULL
        WHERE delivery_status = 'pending' AND view_token_hash IS NULL AND delivery_pending_since IS NULL`,
    )
    .bind(at)
    .run();
  return result.meta.changes + revoked.meta.changes;
}

/**
 * Repair 1a: deliveries 'pending' for longer than DELIVERY_STALE_AFTER_MS whose job was never queued for the
 * current link (delivery_queued_at unset) become failed with the same reason a failed queue call records
 * (DELIVERY_NOT_QUEUED). Guarded on 'pending', the missing mark and no live claim again in the UPDATE, so neither
 * an outcome the delivery job records meanwhile, a job queued meanwhile, nor a job mailing right now is overwritten.
 */
export async function failStaleDeliveries(db: D1Database, now: Date): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claim_id = NULL, delivery_claimed_at = NULL
        WHERE delivery_status = 'pending' AND delivery_queued_at IS NULL AND ${DELIVERY_NOT_IN_PROGRESS}
          AND id IN (SELECT id FROM invoices WHERE delivery_status = 'pending' AND delivery_queued_at IS NULL AND delivery_pending_since <= ?
                      ORDER BY delivery_pending_since LIMIT ?)`,
    )
    .bind(DELIVERY_NOT_QUEUED, claimStaleCutoff(now), cutoff(now, DELIVERY_STALE_AFTER_MS), RECONCILE_BATCH)
    .run();
  return result.meta.changes;
}

/**
 * Repair 1b, the backstop: any delivery still 'pending' longer than DELIVERY_BACKSTOP_AFTER_MS, queued mark or
 * not, becomes failed with the reason a job that gave up records (DELIVERY_JOB_GAVE_UP), so Email again shows.
 * Never while a job holds a live claim (it may be mailing right now; its own outcome write follows). A stale claim
 * is cleared with it. The candidates exclude live claims too, so a claimed row can't use up a run's batch.
 */
export async function failExpiredDeliveries(db: D1Database, now: Date): Promise<number> {
  const claimCutoff = claimStaleCutoff(now);
  const result = await db
    .prepare(
      `UPDATE invoices SET delivery_status = 'failed', delivery_error = ?, delivery_claim_id = NULL, delivery_claimed_at = NULL
        WHERE delivery_status = 'pending' AND ${DELIVERY_NOT_IN_PROGRESS}
          AND id IN (SELECT id FROM invoices WHERE delivery_status = 'pending' AND delivery_pending_since <= ? AND ${DELIVERY_NOT_IN_PROGRESS}
                      ORDER BY delivery_pending_since LIMIT ?)`,
    )
    .bind(DELIVERY_JOB_GAVE_UP, claimCutoff, cutoff(now, DELIVERY_BACKSTOP_AFTER_MS), claimCutoff, RECONCILE_BATCH)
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
