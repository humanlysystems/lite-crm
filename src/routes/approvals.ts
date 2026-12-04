import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import { canActOn } from "../invoices/approvals";
import { type InvoiceRow, invoiceJson } from "../invoices/repo";
import type { AppEnv } from "../types";

// The Approvals list (design §7): what waits for me, then what waits for other approvers (read-only), oldest
// first. Only people with "Can approve invoices" get anything. Plan 10: documents waiting for approval join.
export const approvalRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const user = c.get("user");
  const me = await c.env.DB.prepare("SELECT can_approve_invoices FROM users WHERE id = ?").bind(user.id).first<{ can_approve_invoices: number }>();
  if (me?.can_approve_invoices !== 1) return c.json({ mine: [], others: [] });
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
  return c.json({ mine, others });
});
