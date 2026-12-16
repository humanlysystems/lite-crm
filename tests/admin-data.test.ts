import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { parseCsv, safeCell, toCsv } from "../src/io/csv";
import { autoMapping, detectPreset, parseAmount, parseDate } from "../src/io/import-fields";
import { renderMarkdown } from "../src/legal/markdown";
import { median } from "../src/routes/reports";
import { call, json, seedUser, sessionAs } from "./helpers";

type Err = { error: { code: string; message: string } };

/** Storage is shared in this file: the switch is turned back off after every test. */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'legal_privacy', 'legal_terms', 'time_zone')").run();
});

describe("legal Markdown", () => {
  it("renders the small subset and escapes everything else", () => {
    const html = renderMarkdown("## Who we are\n\nWe are <b>Acme</b> & co.\n\n- **one**\n- *two*\n\n[site](https://acme.example) [bad](javascript:alert(1))");
    expect(html).toContain("<h2>Who we are</h2>");
    expect(html).toContain("We are &lt;b&gt;Acme&lt;/b&gt; &amp; co.");
    expect(html).toContain("<ul><li><strong>one</strong></li><li><em>two</em></li></ul>");
    expect(html).toContain('<a href="https://acme.example" rel="noopener">site</a>');
    expect(html).not.toContain('href="javascript');
    expect(renderMarkdown("# Title")).toBe("<h2>Title</h2>");
  });
});

describe("general settings", () => {
  it("saves a valid time zone and the own-records switch; Admin only", async () => {
    const { env, cookie } = await sessionAs("admin");
    expect((await json<Err>(env, cookie, "PUT", "/api/settings/general", { timeZone: "Mars/Olympus" })).status).toBe(400);
    const saved = await json(env, cookie, "PUT", "/api/settings/general", { timeZone: "Europe/Berlin", ownRecordsOnly: true });
    expect(saved.body).toEqual({ timeZone: "Europe/Berlin", ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" });
    expect((await json(env, cookie, "GET", "/api/settings/general")).body).toMatchObject({ timeZone: "Europe/Berlin", ownRecordsOnly: true });
    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: false })).status).toBe(403);
  });

  it("serves the Admin's own legal text, and the default again when it's cleared", async () => {
    const { env, cookie } = await sessionAs("admin");
    await json(env, cookie, "PUT", "/api/settings/legal", { privacy: "## Our promise\n\nWe keep <it> safe.", terms: "" });
    const custom = await (await app.request("/privacy", {}, env)).text();
    expect(custom).toContain("<h2>Our promise</h2>");
    expect(custom).toContain("We keep &lt;it&gt; safe.");
    expect(custom).not.toContain("Where it runs");
    expect(await (await app.request("/terms", {}, env)).text()).toContain("Who can use it");
    await json(env, cookie, "PUT", "/api/settings/legal", { privacy: "  ", terms: "" });
    expect(await (await app.request("/privacy", {}, env)).text()).toContain("Where it runs");
  });

  it("edits close reasons: rename, add, remove; keeps one lost reason", async () => {
    const { env, cookie } = await sessionAs("admin");
    const before = (await json<{ won: { id: string; label: string }[]; lost: { id: string; label: string }[] }>(env, cookie, "GET", "/api/close-reasons")).body;
    expect((await json(env, cookie, "PUT", "/api/close-reasons", { won: before.won, lost: [] })).status).toBe(400);
    const cross = await json<Err>(env, cookie, "PUT", "/api/close-reasons", { won: [{ id: before.lost[0]!.id, label: "x" }], lost: before.lost });
    expect(cross.status).toBe(400);
    const res = await json<{ won: { label: string }[]; lost: { label: string }[] }>(env, cookie, "PUT", "/api/close-reasons", {
      won: [{ id: before.won[0]!.id, label: "Best fit" }, { label: "Champion inside" }],
      lost: before.lost.slice(0, 2),
    });
    expect(res.body.won.map((r) => r.label)).toEqual(["Best fit", "Champion inside"]);
    expect(res.body.lost).toHaveLength(2);
    // Put the seeded list back for the other tests in this file.
    await json(env, cookie, "PUT", "/api/close-reasons", { won: before.won, lost: before.lost });
  });
});

describe("own records only", () => {
  it("limits Sales to what they own everywhere; Admin, Manager and Viewer still see all", async () => {
    const admin = await sessionAs("admin");
    const rep = await sessionAs("sales");
    const other = await seedUser(admin.env, { role: "sales" });
    const mine = (await json<{ lead: { id: string } }>(rep.env, rep.cookie, "POST", "/api/leads", { name: "Zed Mine", email: "zed-mine@vis.example" })).body.lead;
    const theirs = (await json<{ lead: { id: string; version: number } }>(admin.env, admin.cookie, "POST", "/api/leads", { name: "Zed Theirs", ownerId: other.id })).body.lead;
    const theirDeal = (await json<{ deal: { id: string; version: number } }>(admin.env, admin.cookie, "POST", "/api/deals", { name: "Their deal", ownerId: other.id })).body.deal;
    const theirCompany = (await json<{ company: { id: string } }>(admin.env, admin.cookie, "POST", "/api/companies", { name: "Their Co", ownerId: other.id })).body.company;

    const leadIds = async (s: { env: Env; cookie: string }) => (await json<{ leads: { id: string }[] }>(s.env, s.cookie, "GET", "/api/leads?view=all")).body.leads.map((l) => l.id);
    expect(await leadIds(rep)).toContain(theirs.id);

    await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    expect(await leadIds(rep)).toContain(mine.id);
    expect(await leadIds(rep)).not.toContain(theirs.id);
    expect((await json(rep.env, rep.cookie, "GET", `/api/leads/${theirs.id}`)).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "PATCH", `/api/leads/${theirs.id}`, { version: theirs.version, name: "x" })).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "GET", `/api/deals/${theirDeal.id}`)).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "POST", `/api/deals/${theirDeal.id}/stage`, { version: theirDeal.version, stageId: "stage-demo" })).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "POST", "/api/activities", { type: "note", body: "x", companyId: theirCompany.id })).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "POST", "/api/deals", { name: "Sneaky", companyId: theirCompany.id })).status).toBe(404);
    const board = await json<{ deals: { id: string }[] }>(rep.env, rep.cookie, "GET", "/api/deals/board");
    expect(board.body.deals.map((d) => d.id)).not.toContain(theirDeal.id);
    const search = await json<{ leads: { id: string }[] }>(rep.env, rep.cookie, "GET", "/api/search?q=Zed");
    expect(search.body.leads.map((l) => l.id)).toEqual([mine.id]);
    const csv = await (await call(rep.env, "GET", "/api/export/leads", { cookie: rep.cookie })).text();
    expect(csv).toContain("Zed Mine");
    expect(csv).not.toContain("Zed Theirs");

    for (const role of ["manager", "viewer"] as const) {
      const s = await sessionAs(role);
      expect(await leadIds(s)).toContain(theirs.id);
    }
    expect(await leadIds(admin)).toContain(theirs.id);
  });
});

describe("tasks list", () => {
  it("lists my open tasks soonest first, overdue ones, and done ones", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = (await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Task host" })).body.lead;
    const add = async (subject: string, dueAt: string | null) =>
      (await json<{ activity: { id: string } }>(env, cookie, "POST", "/api/activities", { type: "task", subject, leadId: lead.id, dueAt })).body.activity;
    await add("Later", "2099-01-02T09:00:00.000Z");
    await add("Undated", null);
    const past = await add("Past", "2020-01-01T09:00:00.000Z");
    await add("Sooner", "2099-01-01T09:00:00.000Z");

    type Tasks = { tasks: { id: string; subject: string; record: { type: string; id: string; name: string } }[] };
    const open = await json<Tasks>(env, cookie, "GET", "/api/tasks");
    expect(open.body.tasks.map((t) => t.subject)).toEqual(["Past", "Sooner", "Later", "Undated"]);
    expect(open.body.tasks[0]!.record).toEqual({ type: "lead", id: lead.id, name: "Task host" });
    expect((await json<Tasks>(env, cookie, "GET", "/api/tasks?view=overdue")).body.tasks.map((t) => t.subject)).toEqual(["Past"]);
    await json(env, cookie, "PATCH", `/api/activities/${past.id}`, { done: true });
    expect((await json<Tasks>(env, cookie, "GET", "/api/tasks?view=done")).body.tasks.map((t) => t.subject)).toEqual(["Past"]);
  });
});

describe("CSV", () => {
  it("parses quotes, doubled quotes, newlines in fields, CRLF, BOM and semicolons", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","he said ""hi"""\r\n"multi\nline",2\n\n')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
      ["multi\nline", "2"],
    ]);
    expect(parseCsv("a;b\n1,5;2")).toEqual([
      ["a", "b"],
      ["1,5", "2"],
    ]);
  });

  it("refuses an import with a row wider than any real export", async () => {
    const { env, cookie } = await sessionAs("admin");
    const csv = `First name,Last name\nAda,Lovelace${",".repeat(100_000)}`;
    const res = await json<{ error: { code: string; message: string } }>(env, cookie, "POST", "/api/import/contacts/preview", { csv, fileName: "wide.csv" });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/more than 200 columns/);
  });

  it("guards formulas and quotes what needs it", () => {
    expect(safeCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(safeCell("+1 555")).toBe("'+1 555");
    expect(safeCell("-5")).toBe("'-5");
    expect(safeCell("@SUM")).toBe("'@SUM");
    expect(safeCell("plain")).toBe("plain");
    expect(toCsv(["A"], [["x"]])).toBe("﻿A\r\nx\r\n");
  });

  it("exports with a BOM and the formula guard; Viewers can't export", async () => {
    const { env, cookie } = await sessionAs("sales");
    await json(env, cookie, "POST", "/api/leads", { name: "=cmd|' /C calc'!A0", email: "csv-inject@vis.example" });
    const res = await call(env, "GET", "/api/export/leads.csv", { cookie });
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="leads-\d{4}-\d{2}-\d{2}\.csv"$/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // res.text() would drop the BOM, so check the raw bytes: EF BB BF.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("'=cmd|");
    const viewer = await sessionAs("viewer");
    expect((await call(viewer.env, "GET", "/api/export/leads", { cookie: viewer.cookie })).status).toBe(403);
  });
});

describe("import", () => {
  it("matches HubSpot and Pipedrive column names", () => {
    const hubspot = ["Record ID", "First Name", "Last Name", "Email", "Phone Number", "Job Title", "Company Name", "Contact owner"];
    expect(detectPreset(hubspot)).toBe("hubspot");
    expect(autoMapping("contacts", hubspot)).toEqual({
      "Record ID": "",
      "First Name": "firstName",
      "Last Name": "lastName",
      Email: "email",
      "Phone Number": "phone",
      "Job Title": "title",
      "Company Name": "company",
      "Contact owner": "owner",
    });
    const pipedrive = ["Deal - Title", "Deal - Value", "Deal - Currency", "Deal - Stage", "Deal - Organization", "Deal - Expected close date", "Person - Email - Work"];
    expect(detectPreset(pipedrive)).toBe("pipedrive");
    expect(autoMapping("deals", pipedrive)).toMatchObject({
      "Deal - Title": "name",
      "Deal - Value": "amount",
      "Deal - Currency": "currency",
      "Deal - Stage": "stage",
      "Deal - Organization": "company",
      "Deal - Expected close date": "expectedClose",
      "Person - Email - Work": "contactEmail",
    });
  });

  it("reads amounts and dates the way spreadsheets write them", () => {
    expect(parseAmount("1,234.56", "USD")).toBe(123456);
    expect(parseAmount("1.234,56", "EUR")).toBe(123456);
    expect(parseAmount("€ 1 234", "EUR")).toBe(123400);
    expect(parseAmount("12,50", "EUR")).toBe(1250);
    expect(parseAmount("12,500", "USD")).toBe(1250000);
    expect(parseAmount("5000", "JPY")).toBe(5000);
    expect(parseAmount("-5", "USD")).toBeNull();
    expect(parseDate("2026-12-31 00:00:00")).toBe("2026-12-31");
    expect(parseDate("")).toBeNull();
    expect(parseDate("not a date")).toBeUndefined();
  });

  it("dry-runs contacts, then imports them; duplicates and bad rows are skipped, a second run adds nothing", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const rep = await seedUser(env, { role: "sales", email: "owner-imp@vis.example" });
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Existing", email: "existing-imp@vis.example" });
    const csv = [
      "First Name,Last Name,Email,Company Name,Contact owner",
      "Ada,Lovelace,ada-imp@vis.example,Engines Imp,owner-imp@vis.example",
      "Old,Friend,existing-imp@vis.example,,",
      ",,,,",
      "Bad,Mail,not-an-email,,",
      "Grace,Hopper,grace-imp@vis.example,Engines Imp,",
    ].join("\n");
    type Preview = { counts: { create: number; skip: number; error: number; companiesCreated: number }; issues: { line: number; outcome: string }[]; preset: string };
    const preview = await json<Preview>(env, cookie, "POST", "/api/import/contacts/preview", { csv, fileName: "people.csv" });
    expect(preview.body.counts).toEqual({ create: 2, skip: 1, error: 1, companiesCreated: 1 });
    expect(preview.body.issues).toEqual([
      expect.objectContaining({ line: 3, outcome: "skip" }),
      expect.objectContaining({ line: 5, outcome: "error" }),
    ]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = 'ada-imp@vis.example'").first<{ n: number }>()).toEqual({ n: 0 });

    const run = await json(env, cookie, "POST", "/api/import/contacts", { csv, fileName: "people.csv" });
    expect(run.body).toEqual({ created: 2, skipped: 1, failed: 1, companiesCreated: 1 });
    const ada = await env.DB.prepare(
      "SELECT p.owner_id, co.name AS company FROM contacts p JOIN companies co ON co.id = p.company_id WHERE p.email = 'ada-imp@vis.example'",
    ).first<{ owner_id: string; company: string }>();
    expect(ada).toEqual({ owner_id: rep.id, company: "Engines Imp" });
    const grace = await env.DB.prepare("SELECT owner_id, company_id FROM contacts WHERE email = 'grace-imp@vis.example'").first<{ owner_id: string; company_id: string }>();
    expect(grace!.owner_id).toBe(user.id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM companies WHERE name = 'Engines Imp'").first<{ n: number }>())!.n).toBe(1);

    expect((await json(env, cookie, "POST", "/api/import/contacts", { csv, fileName: "people.csv" })).body).toMatchObject({ created: 0, skipped: 3 });
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'import.completed' ORDER BY id DESC LIMIT 1").first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toMatchObject({ file: "people.csv", created: 0 });
  });

  it("imports Pipedrive deals with stage, currency and company; a Sales importer owns them all", async () => {
    const admin = await sessionAs("admin");
    await json(admin.env, admin.cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const { env, cookie, user } = await sessionAs("sales");
    const csv = [
      '"Deal - Title","Deal - Value","Deal - Currency","Deal - Stage","Deal - Organization","Deal - Expected close date","Deal - Owner"',
      'Pilot PD,"1.500,00",EUR,Proposal,Northwind PD,2026-12-31,someone-else@vis.example',
      "Renewal PD,2500,,No such stage,,,",
      "Yen deal PD,100,JPY,,,,",
      "Bad date PD,1,USD,,,someday,",
    ].join("\n");
    const preview = await json<{ preset: string; counts: { create: number; error: number } }>(env, cookie, "POST", "/api/import/deals/preview", { csv });
    expect(preview.body.preset).toBe("pipedrive");
    expect(preview.body.counts).toMatchObject({ create: 2, error: 2 });
    await json(env, cookie, "POST", "/api/import/deals", { csv, fileName: "pipedrive.csv" });
    const pilot = await env.DB.prepare(
      "SELECT d.amount, d.currency, d.stage_id, d.owner_id, d.expected_close, co.name AS company FROM deals d LEFT JOIN companies co ON co.id = d.company_id WHERE d.name = 'Pilot PD'",
    ).first();
    expect(pilot).toEqual({ amount: 150000, currency: "EUR", stage_id: "stage-proposal", owner_id: user.id, expected_close: "2026-12-31", company: "Northwind PD" });
    const renewal = await env.DB.prepare("SELECT amount, currency, stage_id FROM deals WHERE name = 'Renewal PD'").first();
    expect(renewal).toEqual({ amount: 250000, currency: "USD", stage_id: "stage-discovery" });
    const history = await env.DB.prepare("SELECT COUNT(*) AS n FROM deal_stage_history h JOIN deals d ON d.id = h.deal_id WHERE d.name = 'Pilot PD'").first<{ n: number }>();
    expect(history!.n).toBe(1);
  });

  it("imports leads marked as imported, without firing per-lead email or webhooks; Viewers can't import", async () => {
    const { env, cookie, jobs } = await sessionAs("manager");
    const csv = "Name,Email,Notes\nLin Import,lin-imp@vis.example,From the trade show";
    await json(env, cookie, "POST", "/api/import/leads", { csv, fileName: "expo.csv" });
    const lead = await env.DB.prepare("SELECT source_site, source_form, source_channel, message FROM leads WHERE email = 'lin-imp@vis.example'").first();
    expect(lead).toEqual({ source_site: "Import", source_form: "expo.csv", source_channel: "Import", message: "From the trade show" });
    expect(jobs).toHaveLength(0);
    const viewer = await sessionAs("viewer");
    expect((await json(viewer.env, viewer.cookie, "POST", "/api/import/leads", { csv })).status).toBe(403);
    const empty = await json<Err>(env, cookie, "POST", "/api/import/leads/preview", { csv: "Name,Email" });
    expect(empty.body.error.code).toBe("invalid_file");
  });

  it("refuses LinkedIn cells that aren't https URLs, as the contact form does", async () => {
    const { env, cookie } = await sessionAs("admin");
    const csv = [
      "First Name,Email,LinkedIn",
      "Good,li-good@vis.example,https://www.linkedin.com/in/good",
      "Script,li-script@vis.example,javascript:alert(1)",
      "Plain,li-plain@vis.example,http://www.linkedin.com/in/plain",
      "Empty,li-empty@vis.example,",
    ].join("\n");
    const run = await json(env, cookie, "POST", "/api/import/contacts", { csv, fileName: "li.csv" });
    expect(run.body).toMatchObject({ created: 2, failed: 2 });
    const stored = await env.DB.prepare("SELECT email, linkedin_url FROM contacts WHERE email LIKE 'li-%@vis.example' ORDER BY email").all();
    expect(stored.results).toEqual([
      { email: "li-empty@vis.example", linkedin_url: "" },
      { email: "li-good@vis.example", linkedin_url: "https://www.linkedin.com/in/good" },
    ]);
  });
});

describe("reports", () => {
  it("medians", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 10])).toBe(3);
  });

  it("win rate, cycle days, cost per won and lost deal, and the open pipeline", async () => {
    const { env, cookie } = await sessionAs("admin");
    await env.DB.prepare("UPDATE deals SET archived_at = '2026-01-01T00:00:00.000Z' WHERE archived_at IS NULL").run();
    const make = async (name: string, outcome: "won" | "lost" | "open", daysOpen: number, cost = 0) => {
      const deal = (await json<{ deal: { id: string; version: number } }>(env, cookie, "POST", "/api/deals", { name, amount: 1000_00 })).body.deal;
      if (cost) await json(env, cookie, "POST", `/api/deals/${deal.id}/costs`, { date: "2026-12-01", category: "travel", amount: cost, currency: "USD" });
      if (outcome !== "open") {
        await json(env, cookie, "POST", `/api/deals/${deal.id}/${outcome}`, { version: deal.version, ...(outcome === "lost" ? { reasonId: "lost-price" } : {}) });
        // Created exactly N days before it closed, so the cycle is N whole days.
        await env.DB.prepare("UPDATE deals SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', closed_at, ?) WHERE id = ?").bind(`-${daysOpen} days`, deal.id).run();
      }
    };
    await make("W1", "won", 10, 300_00);
    await make("W2", "won", 30, 100_00);
    await make("W3", "won", 20);
    await make("L1", "lost", 5, 50_00);
    await make("Open", "open", 0);

    type Report = {
      summary: { won: number; lost: number; winRate: number; wonAmount: number; medianDaysToWin: number; medianDaysToLose: number; costPerWon: number; costPerLost: number };
      byChannel: { channel: string; won: number }[];
      pipeline: { stage: { id: string }; count: number; amount: number }[];
    };
    const report = await json<Report>(env, cookie, "GET", "/api/reports?period=30");
    expect(report.body.summary).toEqual({
      won: 3,
      lost: 1,
      winRate: 0.75,
      wonAmount: 3000_00,
      medianDaysToWin: 20,
      medianDaysToLose: 5,
      costPerWon: Math.round(400_00 / 3),
      costPerLost: 50_00,
    });
    expect(report.body.byChannel).toEqual([expect.objectContaining({ channel: "", won: 3 })]);
    expect(report.body.pipeline.find((s) => s.stage.id === "stage-discovery")).toMatchObject({ count: 1, amount: 1000_00 });
  });
});

describe("audit log", () => {
  it("lists newest first with names, filters by kind and person; Admin only", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await json(env, cookie, "PUT", "/api/settings/general", { timeZone: "Asia/Tokyo" });
    type Audit = { entries: { action: string; actor: { id: string } | null }[]; kinds: string[] };
    const all = await json<Audit>(env, cookie, "GET", `/api/audit?actor=${user.id}`);
    expect(all.body.entries[0]).toMatchObject({ action: "settings.updated", actor: { id: user.id } });
    expect(all.body.kinds).toEqual(expect.arrayContaining(["auth", "settings"]));
    const settings = await json<Audit>(env, cookie, "GET", "/api/audit?kind=settings");
    expect(settings.body.entries.every((e) => e.action.startsWith("settings."))).toBe(true);
    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "GET", "/api/audit")).status).toBe(403);
  });
});
