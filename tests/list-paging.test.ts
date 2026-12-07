import { afterEach, describe, expect, it } from "vitest";
import { json, seedUser, sessionAs, signIn } from "./helpers";

/**
 * Lists say how many rows their filter matches ("50 of 1,284"), counted on the first page only, and the Pipeline
 * loads each column a page at a time with its head counted over every open deal (mock external-and-paging).
 * Storage is shared in this file, so own-records is turned back off after every test.
 */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
});

interface BoardDeal {
  id: string;
  amount: number;
  stage: { id: string };
}
interface BoardColumn {
  count: number;
  byCurrency: Record<string, { count: number; amount: number }>;
  nextCursor: string | null;
}

/** A fresh Sales rep, signed in, whose own records the tests count. */
async function freshRep() {
  const admin = await sessionAs("admin");
  const rep = await seedUser(admin.env, { role: "sales", name: "Casey Brooks" });
  return { env: admin.env, admin, cookie: await signIn(admin.env, admin.sent, rep.email) };
}

describe("list totals", () => {
  it("the leads list counts every match on its first page, within what the reader may see", async () => {
    const { env, admin, cookie } = await freshRep();
    for (let i = 0; i < 52; i++) {
      expect((await json(env, cookie, "POST", "/api/leads", { name: `Lead ${i}`, email: `lead${i}.${crypto.randomUUID()}@example.com` })).status).toBe(201);
    }
    // Another rep's lead is outside "Mine" and outside what own-records lets this rep see.
    await json(env, admin.cookie, "POST", "/api/leads", { name: "Not theirs", email: `other.${crypto.randomUUID()}@example.com` });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);

    const first = await json<{ leads: unknown[]; nextCursor: string | null; total: number | null }>(env, cookie, "GET", "/api/leads?view=all");
    expect(first.body).toMatchObject({ total: 52 });
    expect(first.body.leads).toHaveLength(50);
    const next = await json<{ leads: unknown[]; nextCursor: string | null; total: number | null }>(
      env,
      cookie,
      "GET",
      `/api/leads?view=all&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
    );
    expect(next.body.leads).toHaveLength(2);
    expect(next.body).toMatchObject({ total: null, nextCursor: null });
  });

  it("contacts, companies, tasks and invoices carry a total on their first page", async () => {
    const { env, admin, cookie } = await freshRep();
    const company = await json<{ company: { id: string } }>(env, cookie, "POST", "/api/companies", { name: "Harborview Clinic" });
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Owen", lastName: "Graham", companyId: company.body.company.id });
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Leah", lastName: "Ward" });
    await json(env, cookie, "POST", "/api/activities", { type: "task", subject: "Call back", companyId: company.body.company.id });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);

    expect((await json(env, cookie, "GET", "/api/contacts")).body).toMatchObject({ total: 2 });
    expect((await json(env, cookie, "GET", "/api/companies")).body).toMatchObject({ total: 1 });
    expect((await json(env, cookie, "GET", "/api/tasks?view=open&owner=me")).body).toMatchObject({ total: 1 });
    expect((await json(env, cookie, "GET", "/api/tasks?view=open&owner=me&offset=50")).body).toMatchObject({ total: null });
    expect((await json(env, cookie, "GET", "/api/invoices")).body).toMatchObject({ total: 0 });
  });
});

describe("pipeline columns", () => {
  it("loads 50 cards a column, counts the whole column, and pages the rest by cursor", async () => {
    const { env, cookie } = await freshRep();
    for (let i = 0; i < 52; i++) expect((await json(env, cookie, "POST", "/api/deals", { name: `Deal ${i}`, amount: 100_00 })).status).toBe(201);
    const proposal = await json<{ deal: BoardDeal }>(env, cookie, "POST", "/api/deals", { name: "Office renewal", amount: 500_00, stageId: "stage-proposal" });
    expect(proposal.status).toBe(201);

    const board = await json<{ deals: BoardDeal[]; columns: Record<string, BoardColumn> }>(env, cookie, "GET", "/api/deals/board?owner=me");
    const discovery = board.body.columns["stage-discovery"]!;
    expect(discovery).toMatchObject({ count: 52, byCurrency: { USD: { count: 52, amount: 52 * 100_00 } } });
    expect(discovery.nextCursor).not.toBeNull();
    expect(board.body.deals.filter((d) => d.stage.id === "stage-discovery")).toHaveLength(50);
    expect(board.body.columns["stage-proposal"]).toMatchObject({ count: 1, nextCursor: null });

    const more = await json<{ deals: BoardDeal[]; nextCursor: string | null }>(
      env,
      cookie,
      "GET",
      `/api/deals/board/column?owner=me&stage=stage-discovery&cursor=${encodeURIComponent(discovery.nextCursor!)}`,
    );
    expect(more.body.nextCursor).toBeNull();
    expect(more.body.deals).toHaveLength(2);
    const firstPage = new Set(board.body.deals.map((d) => d.id));
    expect(more.body.deals.some((d) => firstPage.has(d.id))).toBe(false);
  });

  it("refuses a cursor it didn't make", async () => {
    const { env, cookie } = await freshRep();
    expect((await json(env, cookie, "GET", "/api/deals/board/column?stage=stage-discovery&cursor=nonsense")).status).toBe(400);
  });
});
