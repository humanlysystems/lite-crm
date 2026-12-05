import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import { actionableApproval } from "../documents/flow";
import { type DocRouteRow, type DocumentRow, documentJson, loadDocRoute } from "../documents/repo";
import { ROLE_LABEL, type RouteRow, canActOn, loadRoute } from "../invoices/approvals";
import { type InvoiceRow, type BillTo, invoiceJson } from "../invoices/repo";
import { openRows } from "../routing/engine";
import type { AppEnv, Role } from "../types";

// The Approvals list (design §7, §8; mock v-approvals): what waits for me, what waits for other approvers
// (read-only, "Team"), and what was approved or returned in the last 30 days ("Done"). Invoices for people
// with "Can approve invoices"; documents for "Can approve documents". The browser merges and sorts.

/** How far back "Done" reaches, as the mock's empty row says. */
const DONE_DAYS = 30;
const LIST_LIMIT = 200;

interface Approver {
  id: string;
  roleLabel: string;
  canApproveInvoices: boolean;
  canApproveDocuments: boolean;
}

export const approvalRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const db = c.env.DB;
  const me = await db.prepare("SELECT role, can_approve_invoices, can_approve_documents FROM users WHERE id = ?")
    .bind(c.get("user").id)
    .first<{ role: Role; can_approve_invoices: number; can_approve_documents: number }>();
  const approver: Approver = {
    id: c.get("user").id,
    roleLabel: me ? ROLE_LABEL[me.role] : "",
    canApproveInvoices: me?.can_approve_invoices === 1,
    canApproveDocuments: me?.can_approve_documents === 1,
  };
  const [invoices, documents, done] = await Promise.all([
    approver.canApproveInvoices ? waitingInvoices(db, approver) : { mine: [], others: [] },
    approver.canApproveDocuments ? waitingDocuments(db, approver) : { mine: [], others: [] },
    doneItems(db, approver),
  ]);
  return c.json({ ...invoices, documents, done });
});

/** Names of the people a step waits for: "Nadia Saleh", or "any approver" for an open row. */
async function waitingForNames(db: D1Database, rows: { user_id: string | null; name?: string }[]): Promise<string> {
  if (rows.some((r) => r.user_id === null && !r.name)) return "any approver";
  const ids = rows.map((r) => r.user_id).filter((id): id is string => id !== null);
  if (ids.length === 0) return rows.map((r) => r.name).filter(Boolean).join(", ") || "any approver";
  const { results } = await db.prepare(`SELECT name, email FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).all<{ name: string; email: string }>();
  return results.map((u) => u.name || u.email).join(", ");
}

/**
 * The Step column: for me, "Accounts approval, step 1 of 2" (my role names the step, as in the mock's "Accounts
 * approval"); for the team, "Waiting for Nadia Saleh".
 */
async function stepLabel(db: D1Database, approver: Approver, open: { step: number; user_id: string | null; name?: string }[], lastStep: number, mine: boolean): Promise<string> {
  if (!mine) return `Waiting for ${await waitingForNames(db, open)}`;
  const step = open[0]?.step ?? 1;
  return `${approver.roleLabel} approval${lastStep > 1 ? `, step ${step} of ${lastStep}` : ""}`;
}

/** Invoices waiting for approval, split into the ones I may act on now and the rest. */
async function waitingInvoices(db: D1Database, approver: Approver) {
  const { results } = await db
    .prepare(
      `SELECT i.*, d.name AS deal_name, u.name AS submitter_name, u.email AS submitter_email
         FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id LEFT JOIN users u ON u.id = i.submitted_by
        WHERE i.status = 'awaiting_approval' ORDER BY i.updated_at LIMIT ${LIST_LIMIT}`,
    )
    .all<InvoiceRow & { deal_name: string | null; submitter_name: string | null; submitter_email: string | null }>();
  const mine = [];
  const others = [];
  for (const row of results) {
    const route = (await loadRoute(db, row.id)).filter((r: RouteRow) => r.status !== "cancelled");
    const latestRound = route.reduce((max, r) => (r.created_at > max ? r.created_at : max), "");
    const round = route.filter((r) => r.created_at === latestRound);
    const isMine = await canActOn(db, row, approver.id);
    const item = {
      ...invoiceJson(row, null, { dealName: row.deal_name }),
      submittedBy: row.submitter_name || row.submitter_email || null,
      waitingSince: row.updated_at,
      stepLabel: await stepLabel(db, approver, openRows(round), Math.max(1, ...round.map((r) => r.step)), isMine),
    };
    if (isMine) mine.push(item);
    else others.push(item);
  }
  return { mine, others };
}

/** Documents whose open step has an approve row. Mine: the ones I may act on now (never my own sends). */
async function waitingDocuments(db: D1Database, approver: Approver) {
  const { results } = await db
    .prepare(
      `SELECT d.*, u.name AS sender_name, u.email AS sender_email, ${SUBJECT_NAME_SQL} AS subject_name
         FROM documents d LEFT JOIN users u ON u.id = d.sender_id
        WHERE d.status IN ('sent', 'partially_signed') AND EXISTS (
              SELECT 1 FROM route_recipients r WHERE r.subject_type = 'document' AND r.subject_id = d.id AND r.role = 'approve' AND r.status = 'waiting')
        ORDER BY d.sent_at LIMIT ${LIST_LIMIT}`,
    )
    .all<DocumentRow & { sender_name: string | null; sender_email: string | null; subject_name: string | null }>();
  const mine = [];
  const others = [];
  for (const row of results) {
    const route = await loadDocRoute(db, row.id);
    const open = openRows(route);
    if (!open.some((r) => r.role === "approve")) continue; // an approve row in a later step: not waiting yet
    const isMine = (await actionableApproval(db, row, approver.id)) !== null;
    const acting = route.filter((r: DocRouteRow) => r.role !== "copy");
    const item = {
      ...documentJson(row, { subjectName: row.subject_name ?? undefined }),
      submittedBy: row.sender_name || row.sender_email || null,
      waitingSince: row.sent_at,
      stepLabel: await stepLabel(db, approver, open.filter((r) => r.role === "approve"), Math.max(1, ...acting.map((r) => r.step)), isMine),
    };
    if (isMine) mine.push(item);
    else others.push(item);
  }
  return { mine, others };
}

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
 * "Done": approval steps approved or returned in the last 30 days, by anyone, on the kinds I can approve, oldest
 * first like the other tabs. One row per step taken, so a two-step invoice shows both approvals.
 */
async function doneItems(db: D1Database, approver: Approver): Promise<DoneItem[]> {
  const since = new Date(Date.now() - DONE_DAYS * 86_400_000).toISOString();
  const [invoices, documents] = await Promise.all([
    approver.canApproveInvoices ? doneInvoices(db, since) : [],
    approver.canApproveDocuments ? doneDocuments(db, since) : [],
  ]);
  return [...invoices, ...documents].sort((a, b) => a.actedAt.localeCompare(b.actedAt));
}

async function doneInvoices(db: D1Database, since: string): Promise<DoneItem[]> {
  const { results } = await db
    .prepare(
      `SELECT r.status AS outcome, r.acted_at, actor.name AS actor_name, actor.email AS actor_email,
              i.id, i.kind, i.bill_to, i.total_minor, i.currency, d.name AS deal_name, sender.name AS sender_name, sender.email AS sender_email
         FROM route_recipients r JOIN invoices i ON i.id = r.subject_id
         LEFT JOIN deals d ON d.id = i.deal_id LEFT JOIN users actor ON actor.id = r.acted_by LEFT JOIN users sender ON sender.id = i.submitted_by
        WHERE r.subject_type = 'invoice' AND r.role = 'approve' AND r.status IN ('approved', 'returned') AND r.acted_at >= ?
        ORDER BY r.acted_at LIMIT ${LIST_LIMIT}`,
    )
    .bind(since)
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
  return results.map((r) => ({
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

async function doneDocuments(db: D1Database, since: string): Promise<DoneItem[]> {
  const { results } = await db
    .prepare(
      `SELECT r.status AS outcome, r.acted_at, actor.name AS actor_name, actor.email AS actor_email,
              d.id, d.title, ${SUBJECT_NAME_SQL} AS subject_name, sender.name AS sender_name, sender.email AS sender_email
         FROM route_recipients r JOIN documents d ON d.id = r.subject_id
         LEFT JOIN users actor ON actor.id = r.acted_by LEFT JOIN users sender ON sender.id = d.sender_id
        WHERE r.subject_type = 'document' AND r.role = 'approve' AND r.status IN ('approved', 'returned') AND r.acted_at >= ?
        ORDER BY r.acted_at LIMIT ${LIST_LIMIT}`,
    )
    .bind(since)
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
  return results.map((r) => ({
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
