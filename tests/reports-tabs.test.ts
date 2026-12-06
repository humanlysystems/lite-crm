import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dealAttention, usualStageDays } from "../src/crm/deal-attention";
import { json, seedUser, sessionAs, signIn } from "./helpers";

const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const dayIn = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
const id = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

/** Storage is shared across the file: every test starts from no live deals, leads, tasks, invoices or documents. */
beforeEach(async () => {
  const { env } = await sessionAs("admin");
  const old = "2000-01-01T00:00:00.000Z";
  await env.DB.batch([
    env.DB.prepare("UPDATE deals SET archived_at = ? WHERE archived_at IS NULL").bind(old),
    env.DB.prepare("UPDATE leads SET archived_at = ? WHERE archived_at IS NULL").bind(old),
    env.DB.prepare("UPDATE activities SET archived_at = ? WHERE archived_at IS NULL").bind(old),
    env.DB.prepare("UPDATE invoices SET voided_at = ? WHERE voided_at IS NULL").bind(old),
    env.DB.prepare("DELETE FROM doc_events"),
    env.DB.prepare("UPDATE documents SET sent_at = NULL, status = 'draft'"),
  ]);
});
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
});

async function deal(env: Env, cookie: string, name: string, amount: number, patch: Record<string, string | number | null> = {}) {
  const created = (await json<{ deal: { id: string } }>(env, cookie, "POST", "/api/deals", { name, amount })).body.deal;
  const columns = Object.keys(patch);
  if (columns.length) await env.DB.prepare(`UPDATE deals SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).bind(...Object.values(patch), created.id).run();
  return created.id;
}

/** A lead; with `dealId`, that deal is the one converting it made (deals.source_lead_id, as convert writes it). */
async function lead(env: Env, fields: { site?: string; form?: string; status?: string; owner?: string | null; createdDaysAgo?: number; dealId?: string; name?: string }) {
  const at = ago(fields.createdDaysAgo ?? 1);
  const leadId = id("lead");
  await env.DB.prepare("INSERT INTO leads (id, name, status, owner_id, source_site, source_form, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(leadId, fields.name ?? "Lead", fields.status ?? "new", fields.owner ?? null, fields.site ?? "", fields.form ?? "", at, at)
    .run();
  if (fields.dealId) await env.DB.prepare("UPDATE deals SET source_lead_id = ? WHERE id = ?").bind(leadId, fields.dealId).run();
  return leadId;
}

/**
 * An activity on the given deal or lead, or on an archived lead that no lead count sees. Stored as the API stores
 * it: a task has an owner; other types only record who logged them (created_by).
 */
async function activity(env: Env, fields: { type: string; owner: string; createdDaysAgo?: number; dueAt?: string | null; doneAt?: string | null; dealId?: string; leadId?: string }) {
  const at = ago(fields.createdDaysAgo ?? 1);
  const leadId = fields.leadId ?? (fields.dealId ? null : id("lead"));
  if (leadId && !fields.leadId) await env.DB.prepare("INSERT INTO leads (id, name, created_at, updated_at, archived_at) VALUES (?, 'Holder', ?, ?, ?)").bind(leadId, at, at, at).run();
  await env.DB.prepare(
    "INSERT INTO activities (id, type, subject, due_at, done_at, owner_id, created_by, deal_id, lead_id, created_at, updated_at) VALUES (?, ?, 'Call back', ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id("act"), fields.type, fields.dueAt ?? null, fields.doneAt ?? null, fields.type === "task" ? fields.owner : null, fields.owner, fields.dealId ?? null, leadId, at, at)
    .run();
}

async function invoice(env: Env, fields: { total: number; dueDate: string; sentDaysAgo: number; paidDaysAgo?: number; dealId?: string; number: string }) {
  const sent = ago(fields.sentDaysAgo);
  await env.DB.prepare(
    `INSERT INTO invoices (id, number, status, template_id, deal_id, currency, issue_date, due_date, total_minor, sent_at, paid_at, created_at, updated_at)
     VALUES (?, ?, ?, (SELECT id FROM invoice_templates LIMIT 1), ?, 'USD', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id("inv"), fields.number, fields.paidDaysAgo === undefined ? "sent" : "paid", fields.dealId ?? null, sent.slice(0, 10), fields.dueDate, fields.total, sent, fields.paidDaysAgo === undefined ? null : ago(fields.paidDaysAgo), sent, sent)
    .run();
}

describe("deal attention rule", () => {
  const base = { stage_id: "s1", stage_entered_at: ago(2), next_step: "Send the quote", expected_close: null, next_task_subject: null, next_task_due: null };
  const usual = new Map([["s1", 10]]);

  it("puts an overdue task first, then a missing next step or a long stay, then a passed close date", () => {
    expect(dealAttention({ ...base, next_task_subject: "Call", next_task_due: ago(1), expected_close: dayIn(-5) }, usual)).toBe("task_overdue");
    expect(dealAttention({ ...base, next_step: "  " }, usual)).toBe("stalled");
    expect(dealAttention({ ...base, stage_entered_at: ago(11) }, usual)).toBe("stalled");
    expect(dealAttention({ ...base, expected_close: dayIn(-1) }, usual)).toBe("close_passed");
    expect(dealAttention(base, usual)).toBeNull();
  });

  it("has no usual length for a stage without enough history", () => {
    expect(dealAttention({ ...base, stage_entered_at: ago(400) }, new Map())).toBeNull();
  });

  it("ends a stage's last stay at the close, and uses only the deals the reader can see", async () => {
    const admin = await sessionAs("admin");
    const { env } = admin;
    const rep = await seedUser(env, { role: "sales" });
    for (let i = 0; i < 3; i++) {
      const dealId = await deal(env, admin.cookie, `Closed ${i}`, 10_00, { owner_id: admin.user.id, outcome: "won", closed_at: ago(6) });
      await env.DB.batch([
        env.DB.prepare("DELETE FROM deal_stage_history WHERE deal_id = ?").bind(dealId),
        env.DB.prepare("INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, at) VALUES (?, ?, NULL, 'stage-negotiation', ?)").bind(id("h"), dealId, ago(10)),
        env.DB.prepare("INSERT INTO deal_closures (write_id, deal_id, outcome, amount, currency, closed_at) VALUES (?, ?, 'won', 1000, 'USD', ?)").bind(id("c"), dealId, ago(6)),
      ]);
    }
    expect((await usualStageDays(env.DB, null)).get("stage-negotiation")).toBe(4);
    expect((await usualStageDays(env.DB, rep.id)).get("stage-negotiation")).toBeUndefined();
  });

  it("counts the stay after a deal is reopened, in the stage it held", async () => {
    const { env, cookie } = await sessionAs("admin");
    for (let i = 0; i < 3; i++) {
      const dealId = await deal(env, cookie, `Reopened ${i}`, 10_00, { outcome: "won", closed_at: ago(10) });
      await env.DB.batch([
        env.DB.prepare("DELETE FROM deal_stage_history WHERE deal_id = ?").bind(dealId),
        env.DB.prepare("INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, at) VALUES (?, ?, NULL, 'stage-proposal', ?)").bind(id("h"), dealId, ago(40)),
        env.DB.prepare("INSERT INTO deal_closures (write_id, deal_id, outcome, amount, currency, closed_at, reopened_at) VALUES (?, ?, 'won', 1000, 'USD', ?, ?)").bind(id("c"), dealId, ago(38), ago(30)),
        env.DB.prepare("INSERT INTO deal_closures (write_id, deal_id, outcome, amount, currency, closed_at) VALUES (?, ?, 'won', 1000, 'USD', ?)").bind(id("c"), dealId, ago(10)),
      ]);
    }
    // Stays of 2 days before the first close and 20 days after reopening: median of [2, 2, 2, 20, 20, 20].
    expect((await usualStageDays(env.DB, null)).get("stage-proposal")).toBe(11);
  });

  it("is on each card of the board", async () => {
    const { env, cookie } = await sessionAs("admin");
    const quiet = await deal(env, cookie, "Quiet", 100_00, { next_step: "" });
    const busy = await deal(env, cookie, "Busy", 100_00, { next_step: "Demo" });
    const board = await json<{ deals: { id: string; attention: string | null }[] }>(env, cookie, "GET", "/api/deals/board");
    expect(board.body.deals.find((d) => d.id === quiet)?.attention).toBe("stalled");
    expect(board.body.deals.find((d) => d.id === busy)?.attention).toBeNull();
  });
});

describe("Reports › Overview", () => {
  it("counts leads, open pipeline, won, overdue invoices and what needs attention", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await lead(env, { createdDaysAgo: 3 });
    await lead(env, { createdDaysAgo: 5, owner: user.id });
    await lead(env, { createdDaysAgo: 40 });
    await deal(env, cookie, "Open A", 500_00, { created_at: ago(60) });
    await deal(env, cookie, "Open B", 300_00, { created_at: ago(10) });
    await deal(env, cookie, "Euro", 900_00, { currency: "EUR" });
    await deal(env, cookie, "Won", 700_00, { outcome: "won", closed_at: ago(2), created_at: ago(20) });
    await deal(env, cookie, "Lost", 100_00, { outcome: "lost", closed_at: ago(4), created_at: ago(20) });
    await invoice(env, { number: "T-1", total: 250_00, dueDate: dayIn(-12), sentDaysAgo: 40 });
    await invoice(env, { number: "T-2", total: 80_00, dueDate: dayIn(5), sentDaysAgo: 2 });
    await activity(env, { type: "task", owner: user.id, dueAt: ago(3) });
    await activity(env, { type: "call", owner: user.id });

    type Overview = {
      newLeads: { count: number; change: number | null };
      openPipeline: { amount: number; count: number; otherCurrencyCount: number; change: number | null };
      won: { amount: number; count: number };
      overdueInvoices: { amount: number; count: number };
      winRate: { won: number; lost: number };
      attention: { overdueTasks: { count: number }; invoices: { overdue: number; oldest: { number: string } | null }; unownedLeads: { count: number } };
      activity: { monthly: { call: number }[] };
    };
    const r = (await json<Overview>(env, cookie, "GET", "/api/reports/overview?period=30&currency=USD")).body;
    expect(r.newLeads).toMatchObject({ count: 2, change: 1 });
    expect(r.openPipeline).toMatchObject({ amount: 800_00, count: 2, otherCurrencyCount: 1 });
    // Open B didn't exist 30 days ago: 500 then, 800 now.
    expect(r.openPipeline.change).toBeCloseTo(0.6);
    expect(r.won).toEqual(expect.objectContaining({ amount: 700_00, count: 1 }));
    expect(r.overdueInvoices).toMatchObject({ amount: 250_00, count: 1 });
    expect(r.winRate).toEqual({ won: 1, lost: 1 });
    expect(r.attention.overdueTasks.count).toBe(1);
    expect(r.attention.invoices).toMatchObject({ overdue: 1, oldest: { number: "T-1" } });
    expect(r.attention.unownedLeads.count).toBe(2);
    expect(r.activity.monthly.at(-1)?.call).toBe(1);
  });

  it("shows a limited Sales rep only their own records", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    await deal(admin.env, admin.cookie, "Admin's", 500_00, { owner_id: admin.user.id });
    await deal(admin.env, admin.cookie, "Rep's", 200_00, { owner_id: rep.id });
    await lead(admin.env, { owner: null, site: "Website" });
    // The rep's own overdue task, on a lead that has since moved to the admin.
    const moved = await lead(admin.env, { owner: admin.user.id, name: "Moved away" });
    await activity(admin.env, { type: "task", owner: rep.id, dueAt: ago(2), leadId: moved });
    type Overview = { openPipeline: { amount: number }; attention: { overdueTasks: { count: number; oldest: { record: string | null } | null }; unownedLeads: { count: number; oldestSource: string | null } } };
    const r = (await json<Overview>(admin.env, repCookie, "GET", "/api/reports/overview")).body;
    expect(r.openPipeline.amount).toBe(200_00);
    expect(r.attention.unownedLeads).toMatchObject({ count: 0, oldestSource: null });
    expect(r.attention.overdueTasks.count).toBe(1);
    expect(r.attention.overdueTasks.oldest?.record).toBeNull();
  });
});

describe("Reports › Pipeline", () => {
  it("gives stage value with its change, biggest deals, expected closes, lost reasons and attention", async () => {
    const { env, cookie } = await sessionAs("admin");
    const moved = await deal(env, cookie, "Moved", 400_00, { created_at: ago(60), expected_close: dayIn(-3), next_step: "Call" });
    await env.DB.batch([
      env.DB.prepare("DELETE FROM deal_stage_history WHERE deal_id = ?").bind(moved),
      env.DB.prepare("INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, at) VALUES (?, ?, NULL, 'stage-discovery', ?)").bind(id("h"), moved, ago(60)),
      env.DB.prepare("INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, at) VALUES (?, ?, 'stage-discovery', 'stage-demo', ?)").bind(id("h"), moved, ago(10)),
      env.DB.prepare("UPDATE deals SET stage_id = 'stage-demo', stage_entered_at = ? WHERE id = ?").bind(ago(10), moved),
    ]);
    await deal(env, cookie, "Small", 50_00, { next_step: "" });
    for (const reason of ["lost-price", "lost-price", "lost-budget", "lost-timing", "lost-poc", "lost-decision"])
      await deal(env, cookie, "Gone", 10_00, { outcome: "lost", closed_at: ago(5), close_reason_id: reason });

    type Pipeline = {
      stages: { id: string; amount: number; change: number | null }[];
      biggest: { name: string; progress: number }[];
      closes: { key: string; byStage: number[] }[];
      lostReasons: { total: number; reasons: { label: string; count: number }[] };
      attention: { open: number; stalled: number; closePassed: number; onTrack: number };
    };
    const r = (await json<Pipeline>(env, cookie, "GET", "/api/reports/pipeline?period=30")).body;
    expect(r.stages.find((s) => s.id === "stage-demo")).toMatchObject({ amount: 400_00, change: 400_00 });
    expect(r.stages.find((s) => s.id === "stage-discovery")).toMatchObject({ amount: 50_00, change: -350_00 });
    expect(r.biggest.map((d) => d.name)).toEqual(["Moved", "Small"]);
    expect(r.biggest[0]!.progress).toBeCloseTo(2 / 5);
    expect(r.closes[0]).toMatchObject({ key: "past" });
    expect(r.closes[0]!.byStage[1]).toBe(400_00);
    expect(r.closes.at(-1)).toMatchObject({ key: "none", byStage: [50_00, 0, 0, 0, 0] });
    expect(r.lostReasons).toEqual({ total: 6, reasons: [{ label: "Price", count: 2 }, expect.objectContaining({ count: 1 }), expect.objectContaining({ count: 1 }), { label: "Other", count: 2 }] });
    expect(r.attention).toEqual({ open: 2, taskOverdue: 0, stalled: 1, closePassed: 1, onTrack: 0 });
  });
});

describe("Reports › Pipeline, biggest deals and reopened deals", () => {
  it("sends the biggest deals of every stage, so a stage filter is never empty", async () => {
    const { env, cookie } = await sessionAs("admin");
    for (let i = 0; i < 8; i++) await deal(env, cookie, `Big ${i}`, 1_000_00 + i, { next_step: "Call" });
    await deal(env, cookie, "Small demo", 5_00, { stage_id: "stage-demo", next_step: "Call" });
    const r = (await json<{ biggest: { name: string; stageId: string }[] }>(env, cookie, "GET", "/api/reports/pipeline")).body;
    expect(r.biggest.filter((d) => d.stageId === "stage-discovery")).toHaveLength(7);
    expect(r.biggest.at(-1)).toMatchObject({ name: "Small demo", stageId: "stage-demo" });
  });

  it("leaves a deal out of the period's start while it was closed, even after reopening", async () => {
    const { env, cookie } = await sessionAs("admin");
    const dealId = await deal(env, cookie, "Back again", 300_00, { created_at: ago(60), next_step: "Call" });
    await env.DB.prepare("INSERT INTO deal_closures (write_id, deal_id, outcome, amount, currency, closed_at, reopened_at) VALUES (?, ?, 'won', 30000, 'USD', ?, ?)")
      .bind(id("c"), dealId, ago(40), ago(5))
      .run();
    const r = (await json<{ stages: { id: string; change: number | null }[] }>(env, cookie, "GET", "/api/reports/pipeline?period=30")).body;
    expect(r.stages.find((s) => s.id === "stage-discovery")?.change).toBe(300_00);
    const o = (await json<{ openPipeline: { change: number | null } }>(env, cookie, "GET", "/api/reports/overview?period=30&currency=USD")).body;
    // Closed 30 days ago, so nothing was open then: no ratio to show.
    expect(o.openPipeline.change).toBeNull();
  });
});

describe("Reports › Sales", () => {
  it("covers the same days as the other tabs", async () => {
    const { env, cookie } = await sessionAs("admin");
    const startOfPeriod = Date.parse(new Date().toISOString().slice(0, 10)) - 29 * DAY_MS;
    await deal(env, cookie, "Just before", 10_00, { outcome: "won", closed_at: new Date(startOfPeriod - 60_000).toISOString(), created_at: ago(40) });
    await deal(env, cookie, "Inside", 10_00, { outcome: "won", closed_at: new Date(startOfPeriod + 60_000).toISOString(), created_at: ago(40) });
    const sales = (await json<{ summary: { won: number } }>(env, cookie, "GET", "/api/reports?period=30")).body;
    const overview = (await json<{ won: { count: number } }>(env, cookie, "GET", "/api/reports/overview?period=30")).body;
    expect(sales.summary.won).toBe(1);
    expect(overview.won.count).toBe(1);
  });
});

describe("Reports › Lead flow", () => {
  it("follows leads from source to outcome and rates each source", async () => {
    const { env, cookie } = await sessionAs("admin");
    const made = await deal(env, cookie, "From lead", 10_00);
    await lead(env, { site: "Website", form: "Get a quote", status: "converted", dealId: made });
    await lead(env, { site: "Website", form: "Get a quote" });
    await lead(env, { site: "Email", form: "sales@", status: "disqualified" });
    await lead(env, { status: "converted" });
    await lead(env, { createdDaysAgo: 29 });
    type Flow = { total: number; outcomes: Record<string, number>; sources: { label: string; count: number }[]; rates: { label: string; leads: number; deals: number }[]; perDay: { unit: string; buckets: { leads: number; deals: number }[] } };
    const r = (await json<Flow>(env, cookie, "GET", "/api/reports/leads?period=30")).body;
    expect(r.total).toBe(5);
    expect(r.outcomes).toEqual({ deal: 1, open: 2, converted: 1, disqualified: 1 });
    expect(r.sources[0]).toMatchObject({ label: "Website", count: 2 });
    expect(r.rates[0]).toEqual({ label: "Website · Get a quote", leads: 2, deals: 1 });
    expect(r.rates.map((x) => x.label)).toContain("Added by hand");
    expect(r.perDay.unit).toBe("day");
    expect(r.perDay.buckets).toHaveLength(30);
    expect(r.perDay.buckets.reduce((n, b) => n + b.leads, 0)).toBe(5);
  });
});

describe("Reports › Team", () => {
  it("counts each person's work, tasks on time and wins", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await activity(env, { type: "call", owner: user.id });
    await activity(env, { type: "email", owner: user.id });
    await activity(env, { type: "task", owner: user.id, dueAt: ago(1), doneAt: ago(2) });
    await activity(env, { type: "task", owner: user.id, dueAt: ago(3), doneAt: ago(1) });
    await deal(env, cookie, "Won", 10_00, { outcome: "won", closed_at: ago(1), owner_id: user.id });
    type Team = { people: { id: string; calls: number; emails: number; tasksDone: number; tasksOnTime: number | null; won: number }[] };
    const r = (await json<Team>(env, cookie, "GET", "/api/reports/team?period=30")).body;
    expect(r.people.find((p) => p.id === user.id)).toMatchObject({ calls: 1, emails: 1, tasksDone: 2, tasksOnTime: 0.5, won: 1 });
  });

  it("lists meetings and tasks in a week with the record each opens, and refuses long ranges", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const dealId = await deal(env, cookie, "Calendar deal", 10_00);
    await activity(env, { type: "meeting", owner: user.id, dueAt: `${dayIn(1)}T09:00:00.000Z`, dealId });
    const from = `${dayIn(-2)}T00:00:00.000Z`;
    const to = `${dayIn(5)}T00:00:00.000Z`;
    type Cal = { entries: { type: string; owner: { id: string } | null; record: { type: string; id: string; name: string } | null }[] };
    const r = await json<Cal>(env, cookie, "GET", `/api/reports/team/calendar?from=${from}&to=${to}`);
    expect(r.body.entries).toEqual([expect.objectContaining({ type: "meeting", owner: expect.objectContaining({ id: user.id }), record: { type: "deal", id: dealId, name: "Calendar deal" } })]);
    expect((await json(env, cookie, "GET", `/api/reports/team/calendar?from=${dayIn(-60)}T00:00:00.000Z&to=${to}`)).status).toBe(400);
    expect((await json(env, cookie, "GET", `/api/reports/team/calendar?from=${dayIn(-2)}&to=${dayIn(5)}`)).status).toBe(400);
  });

  it("never shows a limited rep the name of a record they can no longer see", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    const moved = await lead(admin.env, { owner: admin.user.id, name: "Moved away" });
    await activity(admin.env, { type: "task", owner: rep.id, dueAt: `${dayIn(1)}T09:00:00.000Z`, leadId: moved });
    type Cal = { entries: { record: unknown }[] };
    const r = await json<Cal>(admin.env, repCookie, "GET", `/api/reports/team/calendar?from=${dayIn(-1)}T00:00:00.000Z&to=${dayIn(3)}T00:00:00.000Z`);
    expect(r.body.entries).toEqual([expect.objectContaining({ record: null })]);
  });
});

describe("Reports › Billing", () => {
  it("tracks the unpaid balance, invoiced and paid per month, and money by days late", async () => {
    const { env, cookie } = await sessionAs("admin");
    await invoice(env, { number: "B-1", total: 100_00, dueDate: dayIn(-45), sentDaysAgo: 75 });
    await invoice(env, { number: "B-2", total: 40_00, dueDate: dayIn(10), sentDaysAgo: 5 });
    await invoice(env, { number: "B-3", total: 60_00, dueDate: dayIn(-20), sentDaysAgo: 50, paidDaysAgo: 3 });
    type Billing = {
      balance: { todayIndex: number; unpaid: number[]; overdue: number[] };
      markers: { oldestOverdue: { number: string } | null; nextDue: { number: string } | null };
      monthly: { invoiced: number; paid: number }[];
      aging: { notDue: number; late: { key: string; amount: number }[] };
    };
    const r = (await json<Billing>(env, cookie, "GET", "/api/reports/billing?currency=USD")).body;
    const t = r.balance.todayIndex;
    expect(r.balance.unpaid[t]).toBe(140_00);
    expect(r.balance.overdue[t]).toBe(100_00);
    // Four days ago B-3 was unpaid and overdue too.
    expect(r.balance.unpaid[t - 4]).toBe(200_00);
    // B-2 is assumed paid on its due day: from then on only the overdue money is left in the projection.
    expect(r.balance.unpaid[t + 9]).toBe(140_00);
    expect(r.balance.unpaid[t + 10]).toBe(100_00);
    expect(r.markers).toMatchObject({ oldestOverdue: { number: "B-1" }, nextDue: { number: "B-2" } });
    expect(r.monthly.reduce((n, m) => n + m.paid, 0)).toBe(60_00);
    expect(r.aging.notDue).toBe(40_00);
    expect(r.aging.late.find((b) => b.key === "31-60")?.amount).toBe(100_00);
  });
});

describe("Reports › Documents", () => {
  it("counts signing events per day and lists the latest documents a person can see", async () => {
    const admin = await sessionAs("admin");
    const { env } = admin;
    const rep = await seedUser(env, { role: "sales" });
    const repCookie = await signIn(env, admin.sent, rep.email);
    await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    const leadId = id("lead");
    const docId = id("doc");
    const sent = ago(3);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO leads (id, name, owner_id, created_at, updated_at) VALUES (?, 'Pine Street', ?, ?, ?)").bind(leadId, admin.user.id, sent, sent),
      env.DB.prepare(
        "INSERT INTO documents (id, subject_type, subject_id, title, status, body_markdown, sent_at, completed_at, created_at, updated_at) VALUES (?, 'lead', ?, 'NDA', 'completed', 'Text', ?, ?, ?, ?)",
      ).bind(docId, leadId, sent, ago(1), sent, sent),
      env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, status, created_at) VALUES (?, 'document', ?, 1, 'sign', 'signed', ?)").bind(id("r"), docId, sent),
      // A signer of an earlier round, before the document was returned and sent again: not counted.
      env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, status, created_at) VALUES (?, 'document', ?, 1, 'sign', 'signed', ?)").bind(id("r"), docId, ago(9)),
      env.DB.prepare("INSERT INTO doc_events (id, document_id, kind, at) VALUES (?, ?, 'sent', ?)").bind(id("e"), docId, sent),
      env.DB.prepare("INSERT INTO doc_events (id, document_id, kind, at) VALUES (?, ?, 'signed', ?)").bind(id("e"), docId, ago(1)),
    ]);
    type Docs = { perDay: { sent: number; signed: number }[]; summary: { sent: number; signed: number; medianDaysToSign: number | null }; latest: { title: string; signers: number; signed: number; subjectName: string }[] };
    const r = (await json<Docs>(env, admin.cookie, "GET", "/api/reports/documents?days=14")).body;
    expect(r.perDay).toHaveLength(14);
    expect(r.perDay.reduce((n, d) => n + d.sent + d.signed, 0)).toBe(2);
    expect(r.summary).toEqual({ sent: 1, signed: 1, waiting: 0, medianDaysToSign: 2 });
    expect(r.latest).toEqual([expect.objectContaining({ title: "NDA", signers: 1, signed: 1, subjectName: "Pine Street" })]);
    const theirs = (await json<Docs>(env, repCookie, "GET", "/api/reports/documents")).body;
    expect(theirs.latest).toEqual([]);
    expect(theirs.summary.sent).toBe(0);
  });
});
