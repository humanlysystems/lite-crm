import type { Context } from "hono";
import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import { ownerScope, visibleSqlWithParam } from "../crm/visibility";
import { actionableApprovalIn } from "../documents/flow";
import { type DocRouteSummaryRow, type DocumentRow, documentJson, loadDocRouteSummaries } from "../documents/repo";
import { ROLE_LABEL, type RouteRow, actionableRowIn, loadRoutes } from "../invoices/approvals";
import { type InvoiceRow, type BillTo, invoiceJson } from "../invoices/repo";
import { openRows } from "../routing/engine";
import type { AppEnv, Role } from "../types";

// The Approvals list (design §7, §8; mock v-approvals): what waits for me, what waits for other approvers
// (read-only, "Team"), and what was approved or returned in the last 30 days ("Done"). Invoices for people
// with "Can approve invoices"; documents for "Can approve documents". The browser merges and sorts.
// "Sales see only own records" applies to Team and Done through the record each item belongs to (an invoice's
// deal, a document's lead, contact or deal), as on every other list. What waits for me by name is shown regardless:
// the route names me, so I need to see it to act, and its page opens for me (namedApproverOf). An "any approver"
// step on a record I can't see is someone else's to take, so it isn't listed for me.

/** How far back "Done" reaches, as the mock's empty row says. */
const DONE_DAYS = 30;
const LIST_LIMIT = 200;

interface Approver {
  id: string;
  roleLabel: string;
  canApproveInvoices: boolean;
  canApproveDocuments: boolean;
  /** The owner every Team and Done item's record must have, or null for no limit (see ownerScope). */
  scope: string | null;
}

export const approvalRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const db = c.env.DB;
  const approver = await loadApprover(c);
  const [invoices, documents, done] = await Promise.all([
    approver.canApproveInvoices ? waitingInvoices(db, approver) : { mine: [], others: [] },
    approver.canApproveDocuments ? waitingDocuments(db, approver) : { mine: [], others: [] },
    doneItems(db, approver),
  ]);
  return c.json({ ...invoices, documents, done });
});

/** The signed-in person's approval flags, read once for the whole list rather than once per item. */
async function loadApprover(c: Context<AppEnv>): Promise<Approver> {
  const [me, scope] = await Promise.all([
    c.env.DB.prepare("SELECT role, can_approve_invoices, can_approve_documents FROM users WHERE id = ? AND active = 1")
      .bind(c.get("user").id)
      .first<{ role: Role; can_approve_invoices: number; can_approve_documents: number }>(),
    ownerScope(c),
  ]);
  return {
    id: c.get("user").id,
    roleLabel: me ? ROLE_LABEL[me.role] : "",
    canApproveInvoices: me?.can_approve_invoices === 1,
    canApproveDocuments: me?.can_approve_documents === 1,
    scope,
  };
}

/** The open rows of a step, as stepLabel needs them. Documents' rows carry a name; invoices' don't. */
interface OpenStepRow {
  step: number;
  user_id: string | null;
  name?: string;
}

/** "Name or email" for every user named on an open row of the Team list, in one query. */
async function namesOfWaitingUsers(db: D1Database, rows: readonly OpenStepRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.user_id).filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const { results } = await db
    .prepare("SELECT id, name, email FROM users WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<{ id: string; name: string; email: string }>();
  return new Map(results.map((u) => [u.id, u.name || u.email]));
}

/** Names of the people a step waits for: "Jordan Lee", or "any approver" for an open row. */
function waitingForNames(rows: readonly OpenStepRow[], names: ReadonlyMap<string, string>): string {
  if (rows.some((r) => r.user_id === null && !r.name)) return "any approver";
  const ids = [...new Set(rows.map((r) => r.user_id).filter((id): id is string => id !== null))];
  if (ids.length === 0) return rows.map((r) => r.name).filter(Boolean).join(", ") || "any approver";
  return ids.map((id) => names.get(id)).filter(Boolean).join(", ") || "any approver";
}

/**
 * The Step column: for me, "Accounts approval, step 1 of 2" (my role names the step, as in the mock's "Accounts
 * approval"); for the team, "Waiting for Jordan Lee".
 */
function stepLabel(approver: Approver, open: readonly OpenStepRow[], lastStep: number, mine: boolean, names: ReadonlyMap<string, string>): string {
  if (!mine) return `Waiting for ${waitingForNames(open, names)}`;
  const step = open[0]?.step ?? 1;
  return `${approver.roleLabel} approval${lastStep > 1 ? `, step ${step} of ${lastStep}` : ""}`;
}

/** One waiting item before its step label is worded: the label of a Team item needs every name read first. */
interface PendingItem<Row> {
  row: Row;
  isMine: boolean;
  open: OpenStepRow[];
  lastStep: number;
}

/** Splits worded items into mine and the team's, after one name lookup for all of them. */
async function splitMineAndOthers<Row, Item>(db: D1Database, approver: Approver, pending: PendingItem<Row>[], toItem: (row: Row, stepLabel: string) => Item) {
  const names = await namesOfWaitingUsers(db, pending.filter((p) => !p.isMine).flatMap((p) => p.open));
  const mine: Item[] = [];
  const others: Item[] = [];
  for (const p of pending) {
    const item = toItem(p.row, stepLabel(approver, p.open, p.lastStep, p.isMine, names));
    (p.isMine ? mine : others).push(item);
  }
  return { mine, others };
}

type WaitingInvoiceRow = InvoiceRow & { deal_name: string | null; deal_visible: number | null; submitter_name: string | null; submitter_email: string | null };

/** Invoices waiting for approval, split into the ones I may act on now and the rest. */
async function waitingInvoices(db: D1Database, approver: Approver) {
  // The scope is applied before LIMIT, so records the person can't see never crowd out ones they can. An
  // invoice with no deal has no owner, so a limited person never sees it, as on the Invoices list.
  const scoped = approver.scope
    ? {
        sql: ` AND (${visibleSqlWithParam("deals", "d", "?2")} OR (COALESCE(i.submitted_by, '') != ?1 AND ${waitingApproveRowFor("invoice", "i.id")}))`,
        binds: [approver.id, approver.scope],
      }
    : { sql: "", binds: [] };
  const { results } = await db
    .prepare(
      `SELECT i.*, d.name AS deal_name, ${approver.scope ? visibleSqlWithParam("deals", "d", "?2") : "1"} AS deal_visible, u.name AS submitter_name, u.email AS submitter_email
         FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id LEFT JOIN users u ON u.id = i.submitted_by
        WHERE i.status = 'awaiting_approval'${scoped.sql} ORDER BY i.updated_at LIMIT ${LIST_LIMIT}`,
    )
    .bind(...scoped.binds)
    .all<WaitingInvoiceRow>();
  const routes = await loadRoutes(db, results.map((r) => r.id));
  const pending: PendingItem<WaitingInvoiceRow>[] = [];
  for (const row of results) {
    const fullRoute = routes.get(row.id) ?? [];
    const actionable = actionableRowIn(row, fullRoute, approver.id, approver.canApproveInvoices);
    const isMine = actionable !== null;
    // The SQL let through my named current-step rows; code adds the checks it leaves out (not my own submission).
    // Outside my scope only a row naming me counts: an "any approver" row there isn't mine to see.
    if (row.deal_visible !== 1 && actionable?.user_id !== approver.id) continue;
    const route = fullRoute.filter((r: RouteRow) => r.status !== "cancelled");
    const latestRound = route.reduce((max, r) => (r.created_at > max ? r.created_at : max), "");
    const round = route.filter((r) => r.created_at === latestRound);
    pending.push({ row, isMine, open: openRows(round), lastStep: Math.max(1, ...round.map((r) => r.step)) });
  }
  return splitMineAndOthers(db, approver, pending, (row, label) => ({
    ...invoiceJson(row, null, { dealName: row.deal_name }),
    submittedBy: row.submitter_name || row.submitter_email || null,
    waitingSince: row.updated_at,
    stepLabel: label,
  }));
}

type WaitingDocumentRow = DocumentRow & { sender_name: string | null; sender_email: string | null; subject_name: string | null; subject_visible: number | null };

/** Documents whose open step has an approve row. Mine: the ones I may act on now (never my own sends). */
async function waitingDocuments(db: D1Database, approver: Approver) {
  // As for invoices: the scope is applied before LIMIT, keeping anything I may be asked to approve.
  const scoped = approver.scope
    ? {
        sql: ` AND (${subjectVisibleSql("?2")} OR (COALESCE(d.sender_id, '') != ?1 AND ${waitingApproveRowFor("document", "d.id")}))`,
        binds: [approver.id, approver.scope],
      }
    : { sql: "", binds: [] };
  const { results } = await db
    .prepare(
      `SELECT d.*, u.name AS sender_name, u.email AS sender_email, ${SUBJECT_NAME_SQL} AS subject_name, ${approver.scope ? subjectVisibleSql("?2") : "1"} AS subject_visible
         FROM documents d LEFT JOIN users u ON u.id = d.sender_id
        WHERE d.status IN ('sent', 'partially_signed') AND ${approvalIsOpen("document", "d.id")}${scoped.sql}
        ORDER BY d.sent_at LIMIT ${LIST_LIMIT}`,
    )
    .bind(...scoped.binds)
    .all<WaitingDocumentRow>();
  const routes = await loadDocRouteSummaries(db, results.map((r) => r.id));
  const pending: PendingItem<WaitingDocumentRow>[] = [];
  for (const row of results) {
    const route = routes.get(row.id) ?? [];
    const open = openRows(route);
    // The SQL already kept only documents whose open step is an approval; this guards a route changed in between.
    if (!open.some((r) => r.role === "approve")) continue;
    const actionable = actionableApprovalIn(row, route, approver.id, approver.canApproveDocuments);
    const isMine = actionable !== null;
    if (row.subject_visible !== 1 && actionable?.user_id !== approver.id) continue;
    const acting = route.filter((r: DocRouteSummaryRow) => r.role !== "copy");
    pending.push({ row, isMine, open: open.filter((r) => r.role === "approve"), lastStep: Math.max(1, ...acting.map((r) => r.step)) });
  }
  return splitMineAndOthers(db, approver, pending, (row, label) => ({
    ...documentJson(row, { subjectName: row.subject_name ?? undefined }),
    submittedBy: row.sender_name || row.sender_email || null,
    waitingSince: row.sent_at,
    stepLabel: label,
  }));
}

/**
 * SQL: the item's current step (see currentStepSql) has a waiting approve row naming the approver (`?1`). This is
 * the scope exception: actionableRowIn / actionableApprovalIn's step-and-person test for a named row (the sender
 * and approver-flag checks stay in code), applied before LIMIT: a looser "any waiting approve row" also matched items where the
 * approver sits on a later step, and enough of those, older than everything else, filled the LIMIT and were then
 * dropped in code, hiding newer items that really were waiting for this person.
 */
function waitingApproveRowFor(subjectType: "invoice" | "document", idColumn: string): string {
  return `EXISTS (SELECT 1 FROM route_recipients mine WHERE mine.subject_type = '${subjectType}' AND mine.subject_id = ${idColumn}
      AND mine.role = 'approve' AND mine.status = 'waiting' AND mine.user_id = ?1
      AND mine.step = ${currentStepSql(subjectType, idColumn)})`;
}

/**
 * SQL: the item has a waiting approve row in its current step, so its open step is an approval rather than a
 * signature. Applied before LIMIT for the same reason as waitingApproveRowFor.
 */
function approvalIsOpen(subjectType: "invoice" | "document", idColumn: string): string {
  return `EXISTS (SELECT 1 FROM route_recipients open_approve WHERE open_approve.subject_type = '${subjectType}' AND open_approve.subject_id = ${idColumn}
      AND open_approve.role = 'approve' AND open_approve.status = 'waiting' AND open_approve.step = ${currentStepSql(subjectType, idColumn)})`;
}

/**
 * SQL: the item's current step, as routing/engine.ts currentStep works it out: the lowest step with a waiting
 * approve or sign row (copy rows never act). NULL when nobody is left, which matches no step.
 */
function currentStepSql(subjectType: "invoice" | "document", idColumn: string): string {
  return `(SELECT MIN(cur.step) FROM route_recipients cur WHERE cur.subject_type = '${subjectType}' AND cur.subject_id = ${idColumn}
      AND cur.role != 'copy' AND cur.status = 'waiting')`;
}

/** The owner of the record a document is about (documents.subject_type: lead, contact or deal). */
/**
 * SQL: 1 when the person bound at `param` may see the document's record (a deal's team counts, as on the record
 * page), 0 otherwise. Missing records and unassigned ones stay hidden from a limited rep.
 */
const subjectVisibleSql = (param: `?${number}`) => `CASE d.subject_type
    WHEN 'deal' THEN EXISTS (SELECT 1 FROM deals sx WHERE sx.id = d.subject_id AND ${visibleSqlWithParam("deals", "sx", param)})
    WHEN 'contact' THEN EXISTS (SELECT 1 FROM contacts sx WHERE sx.id = d.subject_id AND ${visibleSqlWithParam("contacts", "sx", param)})
    WHEN 'lead' THEN EXISTS (SELECT 1 FROM leads sx WHERE sx.id = d.subject_id AND ${visibleSqlWithParam("leads", "sx", param)})
    ELSE 0
  END`;

/** The customer a document is about, for the mock's sub line ("Document: PoC SOW" / "Northwind Bank PJSC"). */
const SUBJECT_NAME_SQL = `CASE d.subject_type
    WHEN 'deal' THEN (SELECT COALESCE(co.name, dl.name) FROM deals dl LEFT JOIN companies co ON co.id = dl.company_id WHERE dl.id = d.subject_id)
    WHEN 'company' THEN (SELECT name FROM companies WHERE id = d.subject_id)
    WHEN 'contact' THEN (SELECT TRIM(first_name || ' ' || last_name) FROM contacts WHERE id = d.subject_id)
  END`;

export interface DoneItem {
  kind: "invoice" | "document";
  id: string;
  title: string;
  sub: string;
  sentBy: string | null;
  amountMinor: number | null;
  currency: string | null;
  outcome: "approved" | "returned";
  actedBy: string | null;
  actedAt: string;
}

/**
 * "Done": approval steps approved or returned in the last 30 days, by anyone, on the kinds I can approve and on
 * records I can see, oldest first like the other tabs. One row per step taken, so a two-step invoice shows both.
 * Each kind reads its newest LIST_LIMIT steps (index route_recipients_acted, migration 0015), so a busy month
 * keeps the latest ones rather than the oldest, then turns them back to oldest first.
 */
async function doneItems(db: D1Database, approver: Approver): Promise<DoneItem[]> {
  const since = new Date(Date.now() - DONE_DAYS * 86_400_000).toISOString();
  const [invoices, documents] = await Promise.all([
    approver.canApproveInvoices ? doneInvoices(db, since, approver.scope) : [],
    approver.canApproveDocuments ? doneDocuments(db, since, approver.scope) : [],
  ]);
  return [...invoices, ...documents].sort((a, b) => a.actedAt.localeCompare(b.actedAt));
}

async function doneInvoices(db: D1Database, since: string, scope: string | null): Promise<DoneItem[]> {
  const { results } = await db
    .prepare(
      `SELECT r.status AS outcome, r.acted_at, actor.name AS actor_name, actor.email AS actor_email,
              i.id, i.kind, i.bill_to, i.total_minor, i.currency, d.name AS deal_name, sender.name AS sender_name, sender.email AS sender_email
         FROM route_recipients r JOIN invoices i ON i.id = r.subject_id
         LEFT JOIN deals d ON d.id = i.deal_id LEFT JOIN users actor ON actor.id = r.acted_by LEFT JOIN users sender ON sender.id = i.submitted_by
        WHERE r.subject_type = 'invoice' AND r.role = 'approve' AND r.status IN ('approved', 'returned') AND r.acted_at >= ?1${scope ? ` AND ${visibleSqlWithParam("deals", "d", "?2")}` : ""}
        ORDER BY r.acted_at DESC LIMIT ${LIST_LIMIT}`,
    )
    .bind(since, ...(scope ? [scope] : []))
    .all<{
      outcome: "approved" | "returned";
      acted_at: string;
      actor_name: string | null;
      actor_email: string | null;
      id: string;
      kind: "invoice" | "credit_note";
      bill_to: string;
      total_minor: number;
      currency: string;
      deal_name: string | null;
      sender_name: string | null;
      sender_email: string | null;
    }>();
  return results.reverse().map((r) => ({
    kind: "invoice",
    id: r.id,
    title: (JSON.parse(r.bill_to) as BillTo).name || (r.kind === "credit_note" ? "Credit note" : "Invoice"),
    sub: r.deal_name ?? "",
    sentBy: r.sender_name || r.sender_email || null,
    amountMinor: r.total_minor,
    currency: r.currency,
    outcome: r.outcome,
    actedBy: r.actor_name || r.actor_email || null,
    actedAt: r.acted_at,
  }));
}

async function doneDocuments(db: D1Database, since: string, scope: string | null): Promise<DoneItem[]> {
  const { results } = await db
    .prepare(
      `SELECT r.status AS outcome, r.acted_at, actor.name AS actor_name, actor.email AS actor_email,
              d.id, d.title, ${SUBJECT_NAME_SQL} AS subject_name, sender.name AS sender_name, sender.email AS sender_email
         FROM route_recipients r JOIN documents d ON d.id = r.subject_id
         LEFT JOIN users actor ON actor.id = r.acted_by LEFT JOIN users sender ON sender.id = d.sender_id
        WHERE r.subject_type = 'document' AND r.role = 'approve' AND r.status IN ('approved', 'returned') AND r.acted_at >= ?1${scope ? ` AND ${subjectVisibleSql("?2")}` : ""}
        ORDER BY r.acted_at DESC LIMIT ${LIST_LIMIT}`,
    )
    .bind(since, ...(scope ? [scope] : []))
    .all<{
      outcome: "approved" | "returned";
      acted_at: string;
      actor_name: string | null;
      actor_email: string | null;
      id: string;
      title: string;
      subject_name: string | null;
      sender_name: string | null;
      sender_email: string | null;
    }>();
  return results.reverse().map((r) => ({
    kind: "document",
    id: r.id,
    title: r.title,
    sub: r.subject_name ?? "",
    sentBy: r.sender_name || r.sender_email || null,
    amountMinor: null,
    currency: null,
    outcome: r.outcome,
    actedBy: r.actor_name || r.actor_email || null,
    actedAt: r.acted_at,
  }));
}
