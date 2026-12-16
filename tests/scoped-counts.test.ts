import { describe, expect, it } from "vitest";
import { json, seedUser, sessionAs, signIn } from "./helpers";

type Stage = { id: string; openDeals: number };

/** An Admin and two reps; "own records only" turns on after `setUp` adds their records, and off again after `check`. */
async function withTwoReps(setUp: (s: { env: Env; adminCookie: string; cookieA: string; cookieB: string }) => Promise<void>, check: (s: { env: Env; adminCookie: string; cookieA: string; cookieB: string }) => Promise<void>) {
  const { env, cookie: adminCookie, sent } = await sessionAs("admin");
  const repA = await seedUser(env, { role: "sales" });
  const repB = await seedUser(env, { role: "sales" });
  const s = { env, adminCookie, cookieA: await signIn(env, sent, repA.email), cookieB: await signIn(env, sent, repB.email) };
  await setUp(s);
  expect((await json(env, adminCookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
  try {
    await check(s);
  } finally {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
  }
}

describe("what a limited rep's lists say about records hidden from them", () => {
  it("a lead's list entry doesn't name a matched contact the rep can't see", async () => {
    let leadId = "";
    await withTwoReps(
      async ({ env, cookieA, cookieB }) => {
        expect((await json(env, cookieB, "POST", "/api/contacts", { firstName: "Zed", email: "zed@pinecrest.example" })).status).toBe(201);
        leadId = (await json<{ lead: { id: string; matchedContactId: string | null } }>(env, cookieA, "POST", "/api/leads", { name: "Zed Park", email: "zed@pinecrest.example" })).body.lead.id;
      },
      async ({ env, adminCookie, cookieA }) => {
        const mine = await json<{ leads: { id: string; matchedContactId: string | null }[] }>(env, cookieA, "GET", "/api/leads?view=all");
        expect(mine.body.leads.find((l) => l.id === leadId)?.matchedContactId).toBeNull();
        const patched = await json<{ lead: { matchedContactId: string | null } }>(env, cookieA, "GET", `/api/leads/${leadId}`);
        expect(patched.body.lead.matchedContactId).toBeNull();
        const admins = await json<{ leads: { id: string; matchedContactId: string | null }[] }>(env, adminCookie, "GET", "/api/leads?view=all");
        expect(admins.body.leads.find((l) => l.id === leadId)?.matchedContactId).not.toBeNull();
      },
    );
  });

  it("a company counts only the contacts the rep can see", async () => {
    let companyId = "";
    await withTwoReps(
      async ({ env, cookieA, cookieB }) => {
        companyId = (await json<{ company: { id: string } }>(env, cookieA, "POST", "/api/companies", { name: "Pinecrest Supply" })).body.company.id;
        await json(env, cookieA, "POST", "/api/contacts", { firstName: "Amy", email: "amy@pinecrest-supply.example", companyId });
        await json(env, cookieB, "POST", "/api/contacts", { firstName: "Bo", email: "bo@pinecrest-supply.example", companyId });
      },
      async ({ env, cookieA }) => {
        const list = await json<{ companies: { id: string; contactCount: number }[] }>(env, cookieA, "GET", "/api/companies");
        expect(list.body.companies.find((co) => co.id === companyId)?.contactCount).toBe(1);
      },
    );
  });

  it("stages and currencies count only the open deals the rep can see", async () => {
    await withTwoReps(
      async ({ env, cookieB }) => {
        expect((await json(env, cookieB, "POST", "/api/deals", { name: "Pinecrest renewal", amount: 100 })).status).toBe(201);
      },
      async ({ env, adminCookie, cookieA }) => {
        const total = (stages: Stage[]) => stages.reduce((n, s) => n + s.openDeals, 0);
        const rep = await json<{ stages: Stage[] }>(env, cookieA, "GET", "/api/stages");
        const admin = await json<{ stages: Stage[] }>(env, adminCookie, "GET", "/api/stages");
        expect(total(admin.body.stages)).toBeGreaterThan(total(rep.body.stages));
        expect(total(rep.body.stages)).toBe(0);
        const currencies = await json<{ openDeals: Record<string, number> }>(env, cookieA, "GET", "/api/settings/currencies");
        expect(Object.values(currencies.body.openDeals).reduce((n, v) => n + v, 0)).toBe(0);
      },
    );
  });
});
