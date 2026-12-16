import { auditStatement, auditStatementAfterChange } from "../audit";
import { AfterCommitError, AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { currentStep } from "../routing/engine";
import type { Role } from "../types";
import { peopleWhoCanSee } from "../crm/visibility";
import { getInvoiceApproval, needsApproval } from "./billing-settings";
import { type InvoiceRow, approvalBasis, loadInvoice } from "./repo";
import { approvalSendId, giveBackApprovalSendStatement } from "../email/send-allowance";
import { SendCommittedError, afterSend, assertReadyToSend, deliverCommittedSend, sealCheck, sendInvoice } from "./send";

// Approval before delivery (design §7), on the routing table shared with documents (design §8).
// The invoice has no number while it waits: the number is taken only when the last step approves.

export interface RouteRow {
  id: string;
  step: number;
  role: "approve" | "sign" | "copy";
  user_id: string | null;
  status: "waiting" | "approved" | "returned" | "signed" | "declined" | "cancelled";
  acted_by: string | null;
  note: string;
  acted_at: string | null;
  created_at: string;
  /**
   * The invoice version this row's route was created for (submitForApproval). Only rows of the invoice's current
   * version count as its route when deciding whether every step is approved; NULL rows (documents, and invoice
   * routes older than migration 0020) never do.
   */
  route_version: number | null;
}

/** Queued to email approvers when a step opens, or the submitter when the invoice comes back. */
export interface ApprovalNotifyJob {
  type: "notify.invoice_approval";
  invoiceId: string;
  event: "requested" | "returned";
  userIds: string[];
  note?: string;
}

export async function loadRoute(db: D1Database, invoiceId: string): Promise<RouteRow[]> {
  const { results } = await db
    .prepare("SELECT id, step, role, user_id, status, acted_by, note, acted_at, created_at, route_version FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? ORDER BY step, created_at")
    .bind(invoiceId)
    .all<RouteRow>();
  return results;
}

// Plan 10: the step rules live in the shared routing engine; re-exported for existing callers.
export { currentStep };

/** Role names as the app shows them; the paper prints the approver's main role ("Approved by Jordan, Accounts, …"). */
export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", sales: "Sales", accounts: "Accounts", viewer: "Viewer" };

export async function mainRoleLabel(db: D1Database, userId: string): Promise<string | undefined> {
  const row = await db.prepare("SELECT role FROM users WHERE id = ?").bind(userId).first<{ role: Role }>();
  return row ? ROLE_LABEL[row.role] : undefined;
}

async function canApprove(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT can_approve_invoices FROM users WHERE id = ? AND active = 1").bind(userId).first<{ can_approve_invoices: number }>();
  return row?.can_approve_invoices === 1;
}

/**
 * Who gets the "please approve" email for a step: the named people who may still approve (the rule chose them, so
 * they may open it), and for an "any" row every approver who can see the invoice's deal (the request names the
 * customer and the amount).
 */
async function stepRecipients(db: D1Database, invoice: InvoiceRow, route: RouteRow[], step: number, exclude: string | null): Promise<string[]> {
  const rows = route.filter((r) => r.step === step && r.status === "waiting");
  const { results } = await db.prepare("SELECT id, role, extra_roles FROM users WHERE can_approve_invoices = 1 AND active = 1").all<{ id: string; role: Role; extra_roles: string | null }>();
  const approvers = results.filter((r) => r.id !== exclude);
  const named = new Set(rows.flatMap((r) => (r.user_id ? [r.user_id] : [])));
  const anyone = rows.some((r) => r.user_id === null) ? await peopleWhoCanSee(db, approvers, "deals", invoice.deal_id) : [];
  return [...new Set([...approvers.filter((r) => named.has(r.id)).map((r) => r.id), ...anyone])];
}

/**
 * The row in the current step this person may act on, or null. Named rows are theirs alone; an "any" row is
 * open to anyone who can approve. The person who submitted never approves their own invoice.
 */
async function actionableRow(db: D1Database, invoice: InvoiceRow, route: RouteRow[], userId: string): Promise<RouteRow | null> {
  if (currentStep(route) === null || invoice.submitted_by === userId) return null;
  return actionableRowIn(invoice, route, userId, await canApprove(db, userId));
}

/**
 * actionableRow over a route and approver flag already read, for lists that check many invoices for one person
 * (the Approvals page reads every route in one query and the person's flag once). Someone who already approved a
 * step of this route, or is named on a later one, takes no "any approver" row: a rule whose steps are open to anyone,
 * or whose named approver left and fell back to "any", still needs a different person per step, in either order. A row naming them stays theirs, since the
 * rule chose that.
 */
export function actionableRowIn(invoice: Pick<InvoiceRow, "submitted_by" | "version">, route: readonly RouteRow[], userId: string, userCanApprove: boolean): RouteRow | null {
  const step = currentStep(route);
  if (step === null || invoice.submitted_by === userId || !userCanApprove) return null;
  const waiting = route.filter((r) => r.step === step && r.status === "waiting");
  const named = waiting.find((r) => r.user_id === userId);
  if (named) return named;
  // Named on a later step of this route: their own approval is coming there, so the "any" row needs someone else.
  const thisRoute = route.filter((r) => r.route_version === invoice.version);
  const alreadyApproved = thisRoute.some((r) => (r.status === "approved" && r.acted_by === userId) || (r.status === "waiting" && r.user_id === userId));
  return alreadyApproved ? null : (waiting.find((r) => r.user_id === null) ?? null);
}

/**
 * True when the invoice's current step waits for this person by name. Such an approver may open the invoice even
 * when "own records only" hides its deal from them: the rule chose them, so they need to see what they approve.
 */
export async function namedApproverOf(db: D1Database, invoice: InvoiceRow, userId: string): Promise<boolean> {
  if (invoice.status !== "awaiting_approval") return false;
  return (await actionableRow(db, invoice, await loadRoute(db, invoice.id), userId))?.user_id === userId;
}

export async function canActOn(db: D1Database, invoice: InvoiceRow, userId: string): Promise<boolean> {
  if (invoice.status !== "awaiting_approval") return false;
  return (await actionableRow(db, invoice, await loadRoute(db, invoice.id), userId)) !== null;
}

/** Every route row of many invoices in one query, keyed by invoice id (each id present, empty if it has none). */
export async function loadRoutes(db: D1Database, invoiceIds: readonly string[]): Promise<Map<string, RouteRow[]>> {
  const byInvoice = new Map<string, RouteRow[]>(invoiceIds.map((id) => [id, []]));
  if (invoiceIds.length === 0) return byInvoice;
  // One JSON array bind instead of one "?" per id: D1 caps bound parameters per statement.
  const { results } = await db
    .prepare(
      `SELECT subject_id, id, step, role, user_id, status, acted_by, note, acted_at, created_at, route_version FROM route_recipients
        WHERE subject_type = 'invoice' AND subject_id IN (SELECT value FROM json_each(?)) ORDER BY subject_id, step, created_at`,
    )
    .bind(JSON.stringify(invoiceIds))
    .all<RouteRow & { subject_id: string }>();
  for (const { subject_id, ...row } of results) byInvoice.get(subject_id)?.push(row);
  return byInvoice;
}

/** Whether Send should go to approval instead of straight out. */
export async function approvalRequired(db: D1Database, invoice: Pick<InvoiceRow, "kind" | "credits_invoice_id" | "currency" | "total_minor">): Promise<boolean> {
  return needsApproval(await getInvoiceApproval(db), await approvalBasis(db, invoice));
}

/**
 * Rollout fix-up for migration 0020: the previous Worker, still serving after the migration, inserts route rows
 * without route_version (it doesn't know the column), in the batch that moved the invoice to awaiting_approval at
 * its new version. Left NULL, that route would never count as approved and the invoice would wait until withdrawn.
 * As the migration's backfill does, the rows of an awaiting invoice's newest route (every row of one route shares
 * its submit batch's created_at) take the invoice's current version: an invoice awaiting approval has not changed
 * version since its newest route was submitted (withdraw, return and send all move it out of awaiting_approval).
 * Rows of older routes stay NULL and never count toward a send. Not a trigger: D1 counts trigger writes in a
 * statement's meta.changes, and the previous Worker requires exactly 1 from its writes.
 *
 * Run by the reconciler for every invoice, and by approveInvoice and sendApprovedInvoice for theirs before they
 * read the route. The current code always sets route_version, so for its rows this changes nothing.
 */
export async function adoptRolloutRouteRows(db: D1Database, invoiceId?: string): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE route_recipients
          SET route_version = (SELECT i.version FROM invoices i WHERE i.id = route_recipients.subject_id)
        WHERE subject_type = 'invoice' AND route_version IS NULL
          AND (?1 IS NULL OR subject_id = ?1)
          AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = route_recipients.subject_id AND i.status = 'awaiting_approval')
          AND created_at = (SELECT MAX(r.created_at) FROM route_recipients r WHERE r.subject_type = 'invoice' AND r.subject_id = route_recipients.subject_id)`,
    )
    .bind(invoiceId ?? null)
    .run();
  return result.meta.changes;
}

/**
 * True when the route created for `version` exists and every one of its approve/sign rows is approved. Rows of
 * any other version (an earlier route, before a Return, Withdraw or refused send) are ignored: their approvals
 * were given for another revision of the invoice.
 */
export function routeApprovedFor(route: readonly RouteRow[], version: number): boolean {
  const acting = route.filter((r) => r.route_version === version && r.role !== "copy");
  return acting.length > 0 && acting.every((r) => r.status === "approved");
}

/**
 * Send, when approval applies: the draft becomes awaiting_approval and gets its route, in one batch guarded by
 * the draft version. The seal permission is checked now, against the person submitting.
 *
 * Every statement of the batch is conditioned on this request's own transition from `version`, so of two
 * concurrent submits only the winner writes anything: the loser cancels nothing (the winner's fresh route
 * included), inserts no rows and answers "stale".
 */
export async function submitForApproval(env: Env, invoiceId: string, version: number, actorId: string): Promise<InvoiceRow> {
  const invoice = await loadInvoice(env.DB, invoiceId);
  if (invoice.status !== "draft") throw new AppError(409, "not_draft", "This invoice has already been sent.");
  if (invoice.version !== version) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
  await sealCheck(env, invoice, actorId);
  const rule = await getInvoiceApproval(env.DB);
  // Named steps lose anyone who no longer can approve; an empty step falls back to "any approver".
  const steps = rule.steps.length ? rule.steps : [[]];
  const now = nowIso();
  const routeVersion = version + 1;
  // changes() = 1: the statement just before (the invoice UPDATE for the first insert, then each previous insert)
  // wrote its row, so these rows exist only when this request's own UPDATE moved the invoice. The EXISTS part
  // additionally pins the version and stamp it wrote.
  const guard = "changes() = 1 AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'awaiting_approval' AND version = ? AND submitted_by = ? AND updated_at = ?)";
  const statements = [
    // Runs before the invoice UPDATE, so it is conditioned on the draft still being at the version read here: a
    // submit that lost the race finds the invoice moved on and leaves the winner's waiting rows alone.
    env.DB
      .prepare(
        `UPDATE route_recipients SET status = 'cancelled' WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting'
            AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft' AND version = ?)`,
      )
      .bind(invoiceId, invoiceId, version),
    env.DB
      .prepare("UPDATE invoices SET status = 'awaiting_approval', submitted_by = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'draft' AND version = ?")
      .bind(actorId, now, actorId, invoiceId, version),
  ];
  // route_version is always set here. adoptRolloutRouteRows fills it only for rows inserted without one (the
  // previous Worker, during the deploy window), so it never touches these rows.
  // A named approver who was deactivated or deleted, lost the right to approve, or is the person submitting (the rule
  // may still name them) becomes "any approver", so the invoice can't wait on someone who will never act. Checked in
  // the INSERT, at the moment the batch commits.
  steps.forEach((people, i) => {
    // A rule saved before steps were de-duplicated may name someone twice in a step; they approve once.
    const users = people.length ? [...new Set(people)] : [null];
    for (const userId of users) {
      statements.push(
        env.DB
          .prepare(
            `INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at, route_version)
             SELECT ?, 'invoice', ?, ?, 'approve', (SELECT id FROM users WHERE id = ? AND active = 1 AND can_approve_invoices = 1 AND id != ?), ?, ? WHERE ${guard}`,
          )
          .bind(newId(), invoiceId, i + 1, userId, actorId, now, routeVersion, invoiceId, routeVersion, actorId, now),
      );
    }
  });
  statements.push(
    env.DB
      .prepare(`INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, ?, 'invoice.submitted', 'invoice', ?, ? WHERE ${guard}`)
      .bind(newId(), now, actorId, invoiceId, JSON.stringify({ total: invoice.total_minor, currency: invoice.currency, steps: steps.length }), invoiceId, routeVersion, actorId, now),
  );
  const results = await env.DB.batch(statements);
  if (results[1]!.meta.changes !== 1) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
  try {
    const route = await loadRoute(env.DB, invoiceId);
    await notify(env, { type: "notify.invoice_approval", invoiceId, event: "requested", userIds: await stepRecipients(env.DB, invoice, route, 1, actorId) });
    return await loadInvoice(env.DB, invoiceId);
  } catch (error) {
    throw new AfterCommitError(error);
  }
}

async function notify(env: Env, job: ApprovalNotifyJob): Promise<void> {
  if (job.userIds.length === 0) return;
  try {
    await env.JOBS.send(job);
  } catch (error) {
    // The approval itself is saved; only the email is missed, and the Approvals list still shows it.
    console.error(JSON.stringify({ level: "error", job: job.type, message: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Approve the current step. When it was the last one, the invoice is numbered and delivered as the final
 * approver, with the submitter's permission covering the seal.
 */
export async function approveInvoice(env: Env, invoiceId: string, actor: { id: string; name: string; email: string }, note: string): Promise<InvoiceRow> {
  const invoice = await loadInvoice(env.DB, invoiceId);
  if (invoice.status !== "awaiting_approval") throw new AppError(409, "not_waiting", "This invoice isn't waiting for approval.");
  // A route the previous Worker submitted during the 0020 rollout has no route_version yet; the approval write
  // below is guarded on it.
  await adoptRolloutRouteRows(env.DB, invoiceId);
  const route = await loadRoute(env.DB, invoiceId);
  const row = await actionableRow(env.DB, invoice, route, actor.id);
  if (!row) throw new AppError(403, "not_your_step", "This invoice isn't waiting for your approval.");
  // The readiness check runs for every approval in the route's last step, not only the one that looks like it
  // completes the route: two approvers of the same last step can both read the route before either writes, both
  // see the other still waiting, and both record. Checking each of them means a refusal is met before anyone's
  // approval is stored, while the step can still be approved later or returned.
  if (isInLastStep(route, row)) await assertReadyToSend(env, invoice, invoice.submitted_by ?? actor.id);
  const now = nowIso();
  // Guarded on the invoice generation this request read, in the same statement as the write: the row must belong to
  // the route created for that version, and the invoice must still be awaiting approval at it. Without this, a
  // withdraw, edit and resubmit landing between the invoice read above and the route read lets this approval land on
  // the replacement route's row, approving a revision the approver never saw (and the reconciler would later send it).
  const update = await env.DB.prepare(
    `UPDATE route_recipients SET status = 'approved', acted_by = ?, note = ?, acted_at = ?
      WHERE id = ? AND status = 'waiting' AND route_version = ?
        AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'awaiting_approval' AND version = ?)
        -- Two "any approver" approvals sent at once by one person, for two steps, must not both land (see actionableRowIn).
        AND (user_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM route_recipients o WHERE o.subject_type = 'invoice' AND o.subject_id = ?
                                                  AND o.route_version = ? AND ((o.status = 'approved' AND o.acted_by = ?) OR (o.status = 'waiting' AND o.user_id = ?))))`,
  )
    .bind(actor.id, note, now, row.id, invoice.version, invoiceId, invoice.version, invoiceId, invoice.version, actor.id, actor.id)
    .run();
  if (update.meta.changes !== 1) throw await approvalNotRecorded(env.DB, invoiceId, invoice.version);
  await auditStatement(env.DB, { actorId: actor.id, action: "invoice.approved", objectType: "invoice", objectId: invoiceId, detail: { step: row.step } }).run();

  const after = await loadRoute(env.DB, invoiceId);
  const next = currentStep(after);
  if (next !== null) {
    if (next > row.step) await notify(env, { type: "notify.invoice_approval", invoiceId, event: "requested", userIds: await stepRecipients(env.DB, invoice, after, next, invoice.submitted_by) });
    return loadInvoice(env.DB, invoiceId);
  }
  // The version this approver acted on. Approving changes no invoice version, so a different one at send time
  // means the submitter withdrew (and perhaps resubmitted) it meanwhile, and this route decides nothing any more.
  return sendApprovedInvoice(env, invoiceId, invoice.version, actor, now);
}

/**
 * Why an approval write changed nothing: the invoice moved on from the version the approver read (withdrawn,
 * returned, resubmitted or sent meanwhile) answers "stale", the same as any edit made on an outdated page;
 * otherwise someone else took the same "any approver" row a moment earlier, and their approval stands.
 */
async function approvalNotRecorded(db: D1Database, invoiceId: string, readVersion: number): Promise<AppError> {
  const current = await db.prepare("SELECT status, version FROM invoices WHERE id = ?").bind(invoiceId).first<{ status: string; version: number }>();
  if (!current || current.status !== "awaiting_approval" || current.version !== readVersion) {
    return new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
  }
  return new AppError(409, "already_done", "Someone approved this step a moment ago.");
}

/** The person whose approval completed the route, as printed on the invoice ("Approved by …"). */
export interface FinalApprover {
  id: string;
  name: string;
  email: string;
}

/**
 * Numbers and delivers an invoice whose every approval step is done, as the final approver, with the
 * submitter's permission covering the seal. A refused Send returns it to draft (recoverRefusedSend).
 *
 * Called by the last approval, and by the cron's reconciler (src/jobs/invoice-reconciler.ts) for an invoice
 * whose last approval was recorded but whose send never finished, so a request that failed part way through
 * never leaves an invoice that nobody can approve, return or send.
 *
 * `approvedVersion` is the invoice version the completed route was given for, and every write here is guarded on
 * it. If the submitter withdrew, edited and resubmitted the invoice since, its version moved on and it has a new
 * route with its own approvers: this call then sends nothing and changes nothing.
 *
 * Route membership is explicit: each row carries the version it was created for (route_version), and the send
 * goes ahead only when the rows of `approvedVersion` exist and are all approved (routeApprovedFor). Approved rows
 * of an earlier route never stand in for a route that is missing or was cancelled.
 */
export async function sendApprovedInvoice(env: Env, invoiceId: string, approvedVersion: number, approver: FinalApprover, approvedAt: string): Promise<InvoiceRow> {
  // Before the route is read: a route the previous Worker submitted during the 0020 rollout counts only once adopted.
  await adoptRolloutRouteRows(env.DB, invoiceId);
  const [fresh, route, role] = await Promise.all([loadInvoice(env.DB, invoiceId), loadRoute(env.DB, invoiceId), mainRoleLabel(env.DB, approver.id)]);
  // A concurrent last approver already delivered it: this approval is recorded and there is nothing left to do.
  if (fresh.status !== "awaiting_approval") return fresh;
  // Superseded by a newer submission, or a route with someone still to act: never adopt it, its own route decides.
  if (fresh.version !== approvedVersion || currentStep(route) !== null || !routeApprovedFor(route, approvedVersion)) return fresh;
  let sendResult: Awaited<ReturnType<typeof sendInvoice>>;
  try {
    // sendInvoice's numbering UPDATE is conditioned on this same version, so a resubmission that lands between the
    // checks above and the commit still makes it refuse ("stale") instead of sending the newer revision.
    sendResult = await sendInvoice(env, invoiceId, approvedVersion, approver.id, {
      from: "awaiting_approval",
      approvedBy: { name: approver.name || approver.email, at: approvedAt.slice(0, 10), ...(role ? { role } : {}) },
      sealUserId: fresh.submitted_by ?? approver.id,
    });
  } catch (error) {
    // This request committed the send itself: deliver it, never mistake it for another approver's send.
    if (error instanceof SendCommittedError) {
      await redateApprovalHold(env.DB, invoiceId, approvedVersion);
      return deliverCommittedSend(env, error);
    }
    return recoverRefusedSend(env, invoiceId, approvedVersion, approver.id, error);
  }
  await redateApprovalHold(env.DB, invoiceId, approvedVersion);
  // Outside the recovery on purpose: once numbered, a queue failure is a delivery problem on a sent invoice,
  // which afterSend records as "Email not delivered" (with Email again), as on the ordinary Send path.
  return afterSend(env, sendResult.invoice, sendResult.viewToken);
}

/**
 * Dates the hold taken at submit, this email's charge, at the moment the send commits: it counts in the window the
 * email goes out in, however long the approval took. A failure only leaves the earlier date, so it is logged.
 */
async function redateApprovalHold(db: D1Database, invoiceId: string, approvedVersion: number): Promise<void> {
  await db
    .prepare("UPDATE mail_sends SET at = ? WHERE id = ?")
    .bind(nowIso(), approvalSendId(invoiceId, approvedVersion))
    .run()
    .catch((error: unknown) => console.error(JSON.stringify({ level: "error", step: "approval_hold_redate", message: error instanceof Error ? error.message : String(error) })));
}

/** Send's readiness refusals: every 400, plus those that only a new draft and route settle. Never "busy" or "stale". */
const FIXABLE_IN_DRAFT_CODES: ReadonlySet<string> = new Set(["tax_rates_changed", "seal_not_allowed", "payment_details_changed"]);
function isFixableInDraft(error: AppError): boolean {
  return error.status === 400 || FIXABLE_IN_DRAFT_CODES.has(error.code);
}

/** The error code of an approval whose Send was refused and which went back to draft (recoverRefusedSend). */
export const RETURNED_TO_DRAFT = "returned_to_draft";

/** True when the row sits in the highest step that still has someone to act: approving it may finish the route. */
function isInLastStep(route: readonly RouteRow[], row: RouteRow): boolean {
  const waitingSteps = route.filter((r) => r.role !== "copy" && r.status === "waiting").map((r) => r.step);
  return row.step >= Math.max(row.step, ...waitingSteps);
}

/**
 * Every step is approved but Send refused (a readiness refusal the pre-approval check could not see, such as a
 * concurrent last approver racing a tax-rate edit). Left alone, the invoice would sit awaiting approval with
 * nobody able to approve, return or send it.
 *
 * It goes back to draft, the same state a Return leaves it in: the submitter can fix it (for a changed tax
 * rate, save it again so its taxes are worked out afresh) and Send again. Sending again starts a new route,
 * which is deliberate: the approvals were given for amounts that the fix may change. The approved rows stay
 * as history, an audit row records why, and the submitter is told as for a Return.
 *
 * When the invoice already left awaiting_approval, another last approver sent it (a send this request committed
 * never reaches here: approveInvoice delivers it through deliverCommittedSend), so that result stands and its
 * delivery is that request's to queue.
 */
async function recoverRefusedSend(env: Env, invoiceId: string, version: number, actorId: string, error: unknown): Promise<InvoiceRow> {
  const current = await loadInvoice(env.DB, invoiceId);
  if (current.status !== "awaiting_approval") {
    if (current.status === "sent") return current;
    throw error;
  }
  // Resubmitted since the route was approved (Send refused it as "stale"): the new submission and its route are
  // not this approval's to settle, and returning it to draft would cancel approvals nobody has given yet.
  if (current.version !== version) return current;
  // Only refusals the submitter must fix in draft (missing details, a changed rate, a seal they may not use).
  // Anything else (a database hiccup, "busy" numbering contention) may succeed on a retry, so the approvals stand:
  // the invoice stays awaiting approval with a complete route, which the cron's reconciler sends again, and the
  // error goes back to the caller as it was.
  if (!(error instanceof AppError) || !isFixableInDraft(error)) throw error;
  const reason = error;
  const now = nowIso();
  // One batch, so the return to draft and its audit row commit together or not at all: a failure between two
  // separate writes could otherwise leave a draft with no record of why, behind a generic error.
  const [update] = await env.DB.batch([
    env.DB
      .prepare("UPDATE invoices SET status = 'draft', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'awaiting_approval' AND version = ?")
      .bind(now, actorId, invoiceId, version),
    auditStatementAfterChange(env.DB, { actorId, action: "invoice.send_refused", objectType: "invoice", objectId: invoiceId, detail: { code: reason.code } }),
    giveBackApprovalSendStatement(env.DB, invoiceId, version, "EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft' AND version = ? AND updated_at = ? AND updated_by = ?)", [
      invoiceId,
      version + 1,
      now,
      actorId,
    ]),
  ]);
  // Lost to a withdrawal or resubmission between the read above and this write: nothing went back to draft here.
  if (update!.meta.changes !== 1) return loadInvoice(env.DB, invoiceId);
  if (current.submitted_by) await notify(env, { type: "notify.invoice_approval", invoiceId, event: "returned", userIds: [current.submitted_by], note: reason.message });
  // One code for every refusal (the reason's own code is in the audit row): the app reloads the invoice on it,
  // since its status and version changed under the open page (web/src/screens/invoices/InvoicePage.tsx).
  throw new AppError(409, RETURNED_TO_DRAFT, `Approved, but it could not be sent: ${reason.message} It is back in draft so it can be fixed and sent again.`);
}

/** Return with a comment: back to draft for the submitter to edit. Sending again starts the route over. */
export async function returnInvoice(env: Env, invoiceId: string, actorId: string, note: string): Promise<InvoiceRow> {
  const invoice = await loadInvoice(env.DB, invoiceId);
  if (invoice.status !== "awaiting_approval") throw new AppError(409, "not_waiting", "This invoice isn't waiting for approval.");
  // The writes below are guarded on route_version, which a route submitted during the 0020 rollout lacks.
  await adoptRolloutRouteRows(env.DB, invoiceId);
  const row = await actionableRow(env.DB, invoice, await loadRoute(env.DB, invoiceId), actorId);
  if (!row) throw new AppError(403, "not_your_step", "This invoice isn't waiting for your approval.");
  const now = nowIso();
  // Tied to the version this approver read: a withdraw, edit and resubmit landing meanwhile made a new revision with
  // its own route, which this Return must neither send back to draft nor cancel. The route rows change only if the
  // invoice update did (it stamped this version, updated_at and updated_by), and only the route of that version.
  const returned = "EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft' AND version = ? AND updated_at = ? AND updated_by = ?)";
  const [update] = await env.DB.batch([
    env.DB.prepare("UPDATE invoices SET status = 'draft', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'awaiting_approval' AND version = ?").bind(
      now,
      actorId,
      invoiceId,
      invoice.version,
    ),
    env.DB.prepare(`UPDATE route_recipients SET status = 'returned', acted_by = ?, note = ?, acted_at = ? WHERE id = ? AND status = 'waiting' AND route_version = ? AND ${returned}`).bind(
      actorId,
      note,
      now,
      row.id,
      invoice.version,
      invoiceId,
      invoice.version + 1,
      now,
      actorId,
    ),
    env.DB.prepare(`UPDATE route_recipients SET status = 'cancelled' WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting' AND route_version = ? AND ${returned}`).bind(
      invoiceId,
      invoice.version,
      invoiceId,
      invoice.version + 1,
      now,
      actorId,
    ),
    giveBackApprovalSendStatement(env.DB, invoiceId, invoice.version, returned, [invoiceId, invoice.version + 1, now, actorId]),
  ]);
  if (update!.meta.changes !== 1) throw await approvalNotRecorded(env.DB, invoiceId, invoice.version);
  await auditStatement(env.DB, { actorId, action: "invoice.returned", objectType: "invoice", objectId: invoiceId, detail: { step: row.step } }).run();
  if (invoice.submitted_by) await notify(env, { type: "notify.invoice_approval", invoiceId, event: "returned", userIds: [invoice.submitted_by], note });
  return loadInvoice(env.DB, invoiceId);
}

/**
 * Withdraw (the mock's toolbar button while waiting): the person who sent it for approval takes it back to a
 * draft before anyone has finished approving it. The open route rows are cancelled, so approvers no longer see
 * it; sending again starts a fresh route. Nobody else may withdraw someone's invoice.
 */
export async function withdrawInvoice(env: Env, invoiceId: string, actorId: string): Promise<InvoiceRow> {
  const invoice = await loadInvoice(env.DB, invoiceId);
  if (invoice.status !== "awaiting_approval") throw new AppError(409, "not_waiting", "This invoice isn't waiting for approval.");
  if (invoice.submitted_by !== actorId) throw new AppError(403, "not_sender", "Only the person who sent it for approval can withdraw it.");
  const now = nowIso();
  // The route rows change only if the invoice update did: it stamped this exact updated_at and updated_by.
  const guard = "EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft' AND updated_at = ? AND updated_by = ?)";
  const [update] = await env.DB.batch([
    env.DB
      // Tied to the round read above, so the hold given back below is that round's.
      .prepare("UPDATE invoices SET status = 'draft', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'awaiting_approval' AND submitted_by = ? AND version = ?")
      .bind(now, actorId, invoiceId, actorId, invoice.version),
    env.DB
      .prepare(`UPDATE route_recipients SET status = 'cancelled' WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting' AND ${guard}`)
      .bind(invoiceId, invoiceId, now, actorId),
    giveBackApprovalSendStatement(env.DB, invoiceId, invoice.version, guard, [invoiceId, now, actorId]),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "not_waiting", "This invoice isn't waiting for approval.");
  await auditStatement(env.DB, { actorId, action: "invoice.withdrawn", objectType: "invoice", objectId: invoiceId }).run();
  return loadInvoice(env.DB, invoiceId);
}
