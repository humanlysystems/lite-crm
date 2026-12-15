import { describe, expect, it } from "vitest";
import { daysPerStage, pocProgress } from "../src/crm/deals";
import { json, seedUser, sessionAs, signIn } from "./helpers";

type Deal = { id: string; version: number; outcome: string; stage: { id: string; name: string }; amount: number; currency: string; owner: { id: string } | null };
type Err = { error: { code: string } };

async function newDeal(env: Env, cookie: string, body: Record<string, unknown> = {}) {
  const res = await json<{ deal: Deal }>(env, cookie, "POST", "/api/deals", { name: "Acme rollout", amount: 1_200_000, ...body });
  expect(res.status).toBe(201);
  return res.body.deal;
}

describe("deals", () => {
  it("creates a deal in the first stage, in the default currency, owned by its creator, with history", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    expect(deal).toMatchObject({ stage: { id: "stage-discovery" }, currency: "USD", outcome: "open", owner: { id: user.id } });
    const detail = await json<{ stageHistory: unknown[]; timeline: { action?: string }[] }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.stageHistory).toHaveLength(1);
    expect(detail.body.timeline.find((e) => e.action === "deal.created")).toBeTruthy();
  });

  it("refuses a currency that isn't turned on and Viewers", async () => {
    const { env, cookie } = await sessionAs("sales");
    const res = await json<Err>(env, cookie, "POST", "/api/deals", { name: "D", currency: "EUR" });
    expect(res.body.error.code).toBe("currency_not_enabled");
    const viewer = await sessionAs("viewer");
    expect((await json(viewer.env, viewer.cookie, "POST", "/api/deals", { name: "D" })).status).toBe(403);
  });

  it("moves stages with history, and a stale move changes nothing", async () => {
    const { env, cookie } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    const moved = await json<{ deal: Deal }>(env, cookie, "POST", `/api/deals/${deal.id}/stage`, { version: deal.version, stageId: "stage-proposal" });
    expect(moved.body.deal.stage.id).toBe("stage-proposal");
    const stale = await json<Err>(env, cookie, "POST", `/api/deals/${deal.id}/stage`, { version: deal.version, stageId: "stage-demo" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("stale");
    const detail = await json<{ stageHistory: { to: { id: string } }[]; deal: Deal }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.stageHistory.map((h) => h.to.id)).toEqual(["stage-discovery", "stage-proposal"]);
    expect(detail.body.deal.stage.id).toBe("stage-proposal");
  });

  it("the board lists open deals with their next task", async () => {
    const { env, cookie } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    await json(env, cookie, "POST", "/api/activities", { type: "task", subject: "Send proposal", dealId: deal.id, dueAt: "2026-12-10T09:00:00.000Z" });
    const board = await json<{ stages: unknown[]; deals: (Deal & { nextTask: { subject: string } | null })[] }>(env, cookie, "GET", "/api/deals/board");
    expect(board.body.stages).toHaveLength(5);
    expect(board.body.deals.find((d) => d.id === deal.id)?.nextTask?.subject).toBe("Send proposal");
  });

  it("the card's next step: its task id on the board, and its date moved by anyone who can work it", async () => {
    const { env, cookie, sent } = await sessionAs("admin");
    const deal = await newDeal(env, cookie);
    const task = (await json<{ activity: { id: string } }>(env, cookie, "POST", "/api/activities", { type: "task", subject: "Fleet demo", dealId: deal.id })).body.activity;
    const board = await json<{ deals: (Deal & { nextTask: { id: string; subject: string; dueAt: string | null } | null })[] }>(env, cookie, "GET", "/api/deals/board");
    expect(board.body.deals.find((d) => d.id === deal.id)?.nextTask).toEqual({ id: task.id, subject: "Fleet demo", dueAt: null });

    // A teammate books the date; only the author or an Admin may reword the step.
    const teammate = await seedUser(env, { role: "manager" });
    const teammateCookie = await signIn(env, sent, teammate.email);
    expect((await json(env, teammateCookie, "PATCH", `/api/activities/${task.id}`, { dueAt: "2026-12-17T14:00:00.000Z" })).status).toBe(200);
    expect((await json(env, teammateCookie, "PATCH", `/api/activities/${task.id}`, { subject: "Demo" })).status).toBe(403);
    const after = await json<{ deals: (Deal & { nextTask: { dueAt: string | null } | null })[] }>(env, cookie, "GET", "/api/deals/board");
    expect(after.body.deals.find((d) => d.id === deal.id)?.nextTask?.dueAt).toBe("2026-12-17T14:00:00.000Z");

    // Clearing the date, and a date on something that isn't a task.
    expect((await json(env, cookie, "PATCH", `/api/activities/${task.id}`, { dueAt: null })).status).toBe(200);
    const due = await env.DB.prepare("SELECT due_at FROM activities WHERE id = ?").bind(task.id).first<{ due_at: string | null }>();
    expect(due?.due_at).toBeNull();
    const note = (await json<{ activity: { id: string } }>(env, cookie, "POST", "/api/activities", { type: "note", body: "Called", dealId: deal.id })).body.activity;
    expect((await json(env, cookie, "PATCH", `/api/activities/${note.id}`, { dueAt: "2026-12-17T14:00:00.000Z" })).status).toBe(400);
  });

  it("lost needs a lost reason; closing locks edits; reopen needs a note and keeps the closure", async () => {
    const { env, cookie } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    expect((await json(env, cookie, "POST", `/api/deals/${deal.id}/lost`, { version: deal.version })).status).toBe(400);
    expect((await json(env, cookie, "POST", `/api/deals/${deal.id}/lost`, { version: deal.version, reasonId: "won-fit" })).status).toBe(400);
    const lost = await json<{ deal: Deal & { lostTo: string; closeReason: { id: string } } }>(env, cookie, "POST", `/api/deals/${deal.id}/lost`, {
      version: deal.version,
      reasonId: "lost-competitor",
      lostTo: "Rival Co",
    });
    expect(lost.body.deal).toMatchObject({ outcome: "lost", lostTo: "Rival Co", closeReason: { id: "lost-competitor" } });

    const edit = await json<Err>(env, cookie, "PATCH", `/api/deals/${deal.id}`, { version: lost.body.deal.version, name: "x" });
    expect(edit.body.error.code).toBe("locked");
    expect((await json(env, cookie, "POST", `/api/deals/${deal.id}/reopen`, { version: lost.body.deal.version, note: "" })).status).toBe(400);
    const reopened = await json<{ deal: Deal & { closedAt: string | null } }>(env, cookie, "POST", `/api/deals/${deal.id}/reopen`, {
      version: lost.body.deal.version,
      note: "They came back",
    });
    expect(reopened.body.deal).toMatchObject({ outcome: "open", closedAt: null });
    const detail = await json<{ closures: { outcome: string; reopenNote: string }[] }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.closures).toEqual([expect.objectContaining({ outcome: "lost", reopenNote: "They came back" })]);
  });

  it("won can set the signed amount; a double click closes once", async () => {
    const { env, cookie } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    const [a, b] = await Promise.all([
      json(env, cookie, "POST", `/api/deals/${deal.id}/won`, { version: deal.version, amount: 999_00 }),
      json(env, cookie, "POST", `/api/deals/${deal.id}/won`, { version: deal.version, amount: 999_00 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const detail = await json<{ deal: Deal; closures: unknown[] }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.deal).toMatchObject({ outcome: "won", amount: 999_00 });
    expect(detail.body.closures).toHaveLength(1);
  });

  it("closing with a running PoC needs its outcome, and ends it", async () => {
    const { env, cookie } = await sessionAs("sales");
    const deal = await newDeal(env, cookie);
    const poc = await json(env, cookie, "PUT", `/api/deals/${deal.id}/poc`, {
      startDate: "2026-11-20",
      plannedEnd: "2026-12-20",
      criteria: [{ text: "SSO works" }],
    });
    expect(poc.status).toBe(200);
    const blocked = await json<Err>(env, cookie, "POST", `/api/deals/${deal.id}/won`, { version: deal.version });
    expect(blocked.body.error.code).toBe("poc_running");
    expect((await json(env, cookie, "POST", `/api/deals/${deal.id}/won`, { version: deal.version, pocOutcome: "passed" })).status).toBe(200);
    const detail = await json<{ poc: { outcome: string; actualEnd: string } }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.poc.outcome).toBe("passed");
    expect(detail.body.poc.actualEnd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("adds and removes costs with totals per currency", async () => {
    const admin = await sessionAs("admin");
    await json(admin.env, admin.cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "AED"], default: "USD" });
    const { env, cookie } = admin;
    const deal = await newDeal(env, cookie);
    const first = await json<{ cost: { id: string } }>(env, cookie, "POST", `/api/deals/${deal.id}/costs`, { date: "2026-12-01", category: "travel", amount: 500_00, currency: "USD" });
    await json(env, cookie, "POST", `/api/deals/${deal.id}/costs`, { date: "2026-12-02", category: "people", amount: 250_00, currency: "USD" });
    await json(env, cookie, "POST", `/api/deals/${deal.id}/costs`, { date: "2026-12-02", category: "other", amount: 100_00, currency: "AED" });
    let detail = await json<{ costs: { totals: Record<string, number>; items: unknown[] } }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.costs.totals).toEqual({ USD: 750_00, AED: 100_00 });
    expect((await json(env, cookie, "DELETE", `/api/deals/${deal.id}/costs/${first.body.cost.id}`)).status).toBe(200);
    detail = await json(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.costs.totals).toEqual({ USD: 250_00, AED: 100_00 });
  });

  it("keeps the primary contact among the deal's people", async () => {
    const { env, cookie } = await sessionAs("sales");
    const contact = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Ada", email: "ada@acme.example" });
    const other = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Bo", email: "bo@acme.example" });
    const deal = await newDeal(env, cookie, { primaryContactId: contact.body.contact.id });
    expect((await json(env, cookie, "PUT", `/api/deals/${deal.id}/contacts/${other.body.contact.id}`, { role: "champion" })).status).toBe(200);
    const removePrimary = await json<Err>(env, cookie, "DELETE", `/api/deals/${deal.id}/contacts/${contact.body.contact.id}`);
    expect(removePrimary.body.error.code).toBe("primary_contact");
    const detail = await json<{ contacts: { id: string; role: string; primary: boolean }[] }>(env, cookie, "GET", `/api/deals/${deal.id}`);
    expect(detail.body.contacts).toEqual([
      expect.objectContaining({ id: contact.body.contact.id, primary: true }),
      expect.objectContaining({ id: other.body.contact.id, role: "champion", primary: false }),
    ]);
  });

  it("only Admins and Managers give a deal to someone else", async () => {
    const sales = await sessionAs("sales");
    const deal = await newDeal(sales.env, sales.cookie);
    const manager = await sessionAs("manager");
    const res = await json(sales.env, sales.cookie, "PATCH", `/api/deals/${deal.id}`, { version: deal.version, ownerId: manager.user.id });
    expect(res.status).toBe(403);
    // Sessions share storage within a file, so the manager can act on the sales person's deal.
    const ok = await json<{ deal: Deal }>(manager.env, manager.cookie, "PATCH", `/api/deals/${deal.id}`, { version: deal.version, ownerId: manager.user.id });
    expect(ok.body.deal.owner?.id).toBe(manager.user.id);
  });
});

describe("cycle figures", () => {
  it("adds up days per stage from history, ending at the close or now", () => {
    const history = [
      { to_stage_id: "a", at: "2026-11-01T00:00:00.000Z" },
      { to_stage_id: "b", at: "2026-11-04T00:00:00.000Z" },
      { to_stage_id: "a", at: "2026-11-05T00:00:00.000Z" },
    ];
    expect(daysPerStage(history, "2026-11-07T00:00:00.000Z", "2026-12-01T00:00:00.000Z")).toEqual({ a: 5, b: 1 });
  });

  it("counts PoC days inclusively and flags a live PoC past its planned end", () => {
    const poc = { start_date: "2026-11-01", planned_end: "2026-11-10", actual_end: null, outcome: "running" as const, criteria: "[]", notes: "" };
    expect(pocProgress(poc, "2026-11-05")).toEqual({ day: 5, plannedDays: 10, overdue: false });
    expect(pocProgress(poc, "2026-11-12").overdue).toBe(true);
    expect(pocProgress({ ...poc, outcome: "passed", actual_end: "2026-11-08" }, "2026-11-12")).toEqual({ day: 8, plannedDays: 10, overdue: false });
  });
});
