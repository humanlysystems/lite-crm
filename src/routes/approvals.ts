import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import { actionableApproval } from "../documents/flow";
import { type DocumentRow, documentJson, loadDocRoute } from "../documents/repo";
import { canActOn } from "../invoices/approvals";
import { openRows } from "../routing/engine";
import { type InvoiceRow, invoiceJson } from "../invoices/repo";
import type { AppEnv } from "../types";

// The Approvals list (design §7, §8): what waits for me, then what waits for other approvers (read-only),
// oldest first. Invoices for people with "Can approve invoices"; documents for "Can approve documents".
export const approvalRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const user = c.get("user");
  const me = await c.env.DB.prepare("SELECT can_approve_invoices, can_approve_documents FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ can_approve_invoices: number; can_approve_documents: number }>();
  const documents = me?.can_approve_documents === 1 ? await waitingDocuments(c.env.DB, user.id) : { mine: [], others: [] };
  if (me?.can_approve_invoices !== 1) return c.json({ mine: [], others: [], documents });
  const { results } = await c.env.DB.prepare(
    `SELECT i.*, d.name AS deal_name, u.name AS submitter_name, u.email AS submitter_email
       FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id LEFT JOIN users u ON u.id = i.submitted_by
      WHERE i.status = 'awaiting_approval' ORDER BY i.updated_at LIMIT 200`,
  ).all<InvoiceRow & { deal_name: string | null; submitter_name: string | null; submitter_email: string | null }>();
  const mine = [];
  const others = [];
  for (const row of results) {
    const item = {
      ...invoiceJson(row, null, { dealName: row.deal_name }),
      submittedBy: row.submitter_name || row.submitter_email || null,
      waitingSince: row.updated_at,
    };
    if (await canActOn(c.env.DB, row, user.id)) mine.push(item);
    else others.push(item);
  }
  return c.json({ mine, others, documents });
});

/** Documents whose open step has an approve row. Mine: the ones I may act on now (never my own sends). */
async function waitingDocuments(db: D1Database, userId: string) {
  const { results } = await db
    .prepare(
      `SELECT d.*, u.name AS sender_name, u.email AS sender_email FROM documents d LEFT JOIN users u ON u.id = d.sender_id
        WHERE d.status IN ('sent', 'partially_signed') AND EXISTS (
              SELECT 1 FROM route_recipients r WHERE r.subject_type = 'document' AND r.subject_id = d.id AND r.role = 'approve' AND r.status = 'waiting')
        ORDER BY d.sent_at LIMIT 200`,
    )
    .all<DocumentRow & { sender_name: string | null; sender_email: string | null }>();
  const mine = [];
  const others = [];
  for (const row of results) {
    const open = openRows(await loadDocRoute(db, row.id));
    if (!open.some((r) => r.role === "approve")) continue; // an approve row in a later step: not waiting yet
    const item = { ...documentJson(row), submittedBy: row.sender_name || row.sender_email || null, waitingSince: row.sent_at };
    if (await actionableApproval(db, row, userId)) mine.push(item);
    else others.push(item);
  }
  return { mine, others };
}
