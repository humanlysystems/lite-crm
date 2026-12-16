import { afterEach, describe, expect, it } from "vitest";
import { EMAILS_PER_DAY } from "../src/crm/emails";
import { json, sessionAs } from "./helpers";
import { giveBackUnlessCommitted } from "../src/email/send-allowance";
import { AfterCommitError, AppError } from "../src/lib/errors";
import { type Err, type Invoice, newInvoice, wonDeal } from "./invoice-fixtures";

// An invoice sent for approval holds one of its submitter's sends: the last approval emails the customer.

afterEach(async () => {
  const { env } = await sessionAs("viewer");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
});

async function sendsOf(env: Env, userId: string) {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM mail_sends WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;
}

async function fillAllowance(env: Env, userId: string, count: number) {
  const at = new Date().toISOString();
  await env.DB.batch(Array.from({ length: count }, (_, i) => env.DB.prepare("INSERT INTO mail_sends (id, user_id, kind, at) VALUES (?, ?, 'record_email', ?)").bind(`fill-${userId}-${i}`, userId, at)));
}

describe("send allowance", () => {
  it("holds a send while an invoice waits for approval, and gives it back on withdraw", async () => {
    const { env, cookie, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?)").bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [] }), new Date().toISOString()).run();

    await fillAllowance(env, user.id, EMAILS_PER_DAY);
    const full = await newInvoice(env, cookie, (await wonDeal(env, owner.user.id)).dealId);
    const refused = await json<Err>(env, cookie, "POST", `/api/invoices/${full.id}/send`, { version: full.version });
    expect(refused.status).toBe(429);
    expect((await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${full.id}`)).body.invoice.status).toBe("draft");

    await env.DB.prepare("DELETE FROM mail_sends WHERE id = ?").bind(`fill-${user.id}-0`).run();
    const submitted = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${full.id}/send`, { version: full.version });
    expect(submitted.body.invoice.status).toBe("awaiting_approval");
    expect(await sendsOf(env, user.id)).toBe(EMAILS_PER_DAY);

    expect((await json(env, cookie, "POST", `/api/invoices/${full.id}/withdraw`)).status).toBe(200);
    expect(await sendsOf(env, user.id)).toBe(EMAILS_PER_DAY - 1);
  });

  it("leaves the hold alone when Send is repeated on an invoice already waiting for approval", async () => {
    const { env, cookie, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?)").bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [] }), new Date().toISOString()).run();
    const invoice = await newInvoice(env, cookie, (await wonDeal(env, owner.user.id)).dealId);
    const submitted = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    expect(submitted.body.invoice.status).toBe("awaiting_approval");

    const again = await json<Err>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: submitted.body.invoice.version });
    expect(again.status).toBe(409);
    const hold = await env.DB.prepare("SELECT user_id FROM mail_sends WHERE id = ?").bind(`approval:${invoice.id}:${submitted.body.invoice.version}`).first<{ user_id: string }>();
    expect(hold?.user_id).toBe(user.id);
  });

  it("holds one send per round: a withdraw frees its own round, and a second Send of the same draft takes nothing", async () => {
    const { env, cookie, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?)").bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [] }), new Date().toISOString()).run();
    const invoice = await newInvoice(env, cookie, (await wonDeal(env, owner.user.id)).dealId);
    const first = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    // The same draft sent again (an older tab): refused before it takes or frees anything.
    expect((await json<Err>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version })).status).toBe(409);
    const holds = async () => (await env.DB.prepare("SELECT id FROM mail_sends WHERE id LIKE ?").bind(`approval:${invoice.id}%`).all<{ id: string }>()).results.map((r) => r.id);
    expect(await holds()).toEqual([`approval:${invoice.id}:${first.body.invoice.version}`]);

    const back = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/withdraw`);
    expect(await holds()).toEqual([]);
    const again = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: back.body.invoice.version });
    expect(await holds()).toEqual([`approval:${invoice.id}:${again.body.invoice.version}`]);
    expect(await sendsOf(env, user.id)).toBeGreaterThan(0);
  });
});

describe("giving a charge back after a failed write", () => {
  const outcome = async (error: unknown, stillUnapplied: () => Promise<boolean>) => {
    let given = false;
    await giveBackUnlessCommitted(error, async () => void (given = true), stillUnapplied);
    return given;
  };

  it("keeps it when the write committed, or when that can't be told", async () => {
    expect(await outcome(new AfterCommitError(new Error("reload failed")), async () => true)).toBe(false);
    expect(await outcome(new Error("batch lost"), async () => false)).toBe(false);
    expect(await outcome(new Error("batch lost"), () => Promise.reject(new Error("read failed")))).toBe(false);
  });

  it("gives it back when the write was refused or is still unapplied", async () => {
    expect(await outcome(new AppError(409, "stale", "Changed"), async () => false)).toBe(true);
    expect(await outcome(new Error("batch lost"), async () => true)).toBe(true);
  });
});
