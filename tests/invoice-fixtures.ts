import { expect } from "vitest";
import { handleJobs, type Job } from "../src/jobs/queue";
import { json } from "./helpers";

// Shared by the invoice test files: a won deal to invoice, and the shapes the invoice routes return.

export type Err = { error: { code: string; message: string } };
export interface Invoice {
  id: string;
  kind: string;
  number: string | null;
  status: string;
  version: number;
  businessId: string;
  currency: string;
  totalMinor: number;
  subtotalMinor: number;
  taxMinor: number;
  taxes: { name: string; rateBp: number; amountMinor: number }[];
  billTo: { name: string; contactName: string; email: string; address: string; taxIds: { label: string; value: string }[] };
  paymentMethods: { bankAccountIds: string[]; paymentLinkIds: string[] };
  lines: { description: string; quantityMilli: number; unitPriceMinor: number; taxRateIds: string[]; pocCreditLineId?: string | null; discountBp?: number | null; discountMinor?: number | null }[];
  templateId: string;
  dueDate: string;
  issueDate: string;
  notes: string;
  deliveryStatus: string | null;
  credits: { id: string; number: string | null } | null;
  overdue: boolean;
}

export const now = () => new Date().toISOString();

/** A won deal for Globex with a primary contact, owned by the given user. */
export async function wonDeal(env: Env, ownerId: string, amount = 1_000_00) {
  const tag = crypto.randomUUID().slice(0, 8);
  const companyId = `co-${tag}`;
  const contactId = `ct-${tag}`;
  const dealId = `deal-${tag}`;
  const at = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO companies (id, name, address, country, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      companyId,
      `Globex ${tag}`,
      "1 Main St\nSpringfield",
      "US",
      ownerId,
      at,
      at,
    ),
    env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, company_id, owner_id, created_at, updated_at) VALUES (?, 'Hank', 'Scorpio', ?, ?, ?, ?, ?)").bind(
      contactId,
      `hank-${tag}@globex.example`,
      companyId,
      ownerId,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO deals (id, name, company_id, primary_contact_id, owner_id, stage_id, stage_entered_at, amount, currency, outcome, closed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'stage-proposal', ?, ?, 'USD', 'won', ?, ?, ?)`,
    ).bind(dealId, `Rollout ${tag}`, companyId, contactId, ownerId, at, amount, at, at, at),
    env.DB.prepare("INSERT INTO tax_ids (id, owner_type, owner_id, label, value, show_on_invoice, position, created_at, updated_at) VALUES (?, 'company', ?, 'VAT', 'GB123', 1, 1, ?, ?)").bind(
      `tid-${tag}`,
      companyId,
      at,
      at,
    ),
  ]);
  return { dealId, companyId, tag };
}

export async function newInvoice(env: Env, cookie: string, dealId: string) {
  const res = await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices", { dealId });
  expect(res.status).toBe(201);
  return res.body.invoice;
}

export function draftBody(inv: Invoice, patch: Partial<Record<string, unknown>> = {}) {
  return {
    version: inv.version,
    templateId: inv.templateId,
    dueDate: inv.dueDate,
    billTo: inv.billTo,
    paymentMethods: inv.paymentMethods,
    notes: inv.notes,
    lines: inv.lines.map((l) => ({
      description: l.description,
      quantityMilli: l.quantityMilli,
      unitPriceMinor: l.unitPriceMinor,
      taxRateIds: l.taxRateIds,
      pocCreditLineId: l.pocCreditLineId ?? null,
      discountBp: l.discountBp ?? null,
      discountMinor: l.discountMinor ?? null,
    })),
    ...patch,
  };
}

export async function runJobs(env: Env, jobs: Job[]) {
  const pending = jobs.splice(0);
  const messages = pending.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts: 1, ack() {}, retry() {} }));
  await handleJobs({ queue: "lite-crm-jobs", messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
}

