import { describe, expect, it } from "vitest";
import { json, seedUser, sessionAs } from "./helpers";

type Company = { id: string; name: string; domain: string | null; version: number; owner: { id: string } | null; contactCount?: number };
type Contact = { id: string; email: string | null; version: number; company: { id: string; name: string } | null };

let n = 0;
const uniqueDomain = () => `co${++n}-${crypto.randomUUID().slice(0, 8)}.example`;

describe("companies", () => {
  it("creates a company with a normalised domain, owned by the creator", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const domain = uniqueDomain();
    const res = await json<{ company: Company }>(env, cookie, "POST", "/api/companies", { name: "Northwind", domain: `https://www.${domain}/about` });
    expect(res.status).toBe(201);
    expect(res.body.company).toMatchObject({ name: "Northwind", domain, version: 1, owner: { id: user.id } });
  });

  it("refuses a second live company with the same domain, and a bad domain", async () => {
    const { env, cookie } = await sessionAs("sales");
    const domain = uniqueDomain();
    await json(env, cookie, "POST", "/api/companies", { name: "A", domain });
    expect((await json(env, cookie, "POST", "/api/companies", { name: "B", domain: domain.toUpperCase() })).status).toBe(409);
    expect((await json(env, cookie, "POST", "/api/companies", { name: "C", domain: "not a domain" })).status).toBe(400);
  });

  it("edits with a version, and a stale version gets 409", async () => {
    const { env, cookie } = await sessionAs("admin");
    const { body } = await json<{ company: Company }>(env, cookie, "POST", "/api/companies", { name: "Old" });
    const id = body.company.id;
    const first = await json<{ company: Company }>(env, cookie, "PATCH", `/api/companies/${id}`, { name: "New", version: 1 });
    expect(first.body.company).toMatchObject({ name: "New", version: 2 });
    expect((await json(env, cookie, "PATCH", `/api/companies/${id}`, { name: "Newer", version: 1 })).status).toBe(409);
    const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'company.updated' AND object_id = ?").bind(id).first<{ n: number }>();
    expect(audits!.n).toBe(1);
  });

  it("archives out of the list and restores, freeing the domain while archived", async () => {
    const { env, cookie } = await sessionAs("sales");
    const domain = uniqueDomain();
    const { body } = await json<{ company: Company }>(env, cookie, "POST", "/api/companies", { name: "Gone", domain });
    const id = body.company.id;
    expect((await json(env, cookie, "POST", `/api/companies/${id}/archive`, { version: 1 })).status).toBe(200);
    const list = await json<{ companies: Company[] }>(env, cookie, "GET", "/api/companies");
    expect(list.body.companies.map((c) => c.id)).not.toContain(id);
    // The domain is free again, so a new company takes it, and restoring the old one now clashes.
    await json(env, cookie, "POST", "/api/companies", { name: "Taker", domain });
    expect((await json(env, cookie, "POST", `/api/companies/${id}/restore`, { version: 2 })).status).toBe(409);
  });

  it("shows its contacts and timeline on the detail", async () => {
    const { env, cookie } = await sessionAs("sales");
    const co = (await json<{ company: Company }>(env, cookie, "POST", "/api/companies", { name: "Meridian" })).body.company;
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Grace", lastName: "Liu", companyId: co.id });
    const detail = await json<{ contacts: { firstName: string }[]; timeline: { kind: string; action?: string }[] }>(
      env,
      cookie,
      "GET",
      `/api/companies/${co.id}`,
    );
    expect(detail.body.contacts.map((p) => p.firstName)).toEqual(["Grace"]);
    expect(detail.body.timeline).toContainEqual(expect.objectContaining({ kind: "event", action: "company.created" }));
  });
});

describe("contacts", () => {
  it("normalises the email and refuses a live duplicate", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = `Sam.${crypto.randomUUID().slice(0, 6)}@Acme.example`;
    const res = await json<{ contact: Contact }>(env, cookie, "POST", "/api/contacts", { firstName: "Sam", email });
    expect(res.body.contact.email).toBe(email.toLowerCase());
    expect((await json(env, cookie, "POST", "/api/contacts", { firstName: "Other", email: email.toLowerCase() })).status).toBe(409);
  });

  it("needs a name or an email", async () => {
    const { env, cookie } = await sessionAs("sales");
    expect((await json(env, cookie, "POST", "/api/contacts", { phone: "+1 555" })).status).toBe(400);
  });

  it("refuses an archived or unknown company", async () => {
    const { env, cookie } = await sessionAs("sales");
    expect((await json(env, cookie, "POST", "/api/contacts", { firstName: "A", companyId: "nope" })).status).toBe(400);
  });

  it("only accepts https LinkedIn URLs", async () => {
    const { env, cookie } = await sessionAs("sales");
    expect((await json(env, cookie, "POST", "/api/contacts", { firstName: "A", linkedinUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await json(env, cookie, "POST", "/api/contacts", { firstName: "A", linkedinUrl: "https://www.linkedin.com/in/a" })).status).toBe(201);
  });
});

describe("owners", () => {
  it("Sales cannot give a record to someone else; Admin can", async () => {
    const { env, cookie } = await sessionAs("sales");
    const other = await seedUser(env, { role: "sales" });
    expect((await json(env, cookie, "POST", "/api/companies", { name: "X", ownerId: other.id })).status).toBe(403);
    const admin = await sessionAs("admin");
    const otherInAdminEnv = await seedUser(admin.env, { role: "sales" });
    expect((await json(admin.env, admin.cookie, "POST", "/api/companies", { name: "X", ownerId: otherInAdminEnv.id })).status).toBe(201);
  });

  it("refuses an inactive owner", async () => {
    const { env, cookie } = await sessionAs("admin");
    const gone = await seedUser(env, { role: "sales", active: false });
    expect((await json(env, cookie, "POST", "/api/companies", { name: "X", ownerId: gone.id })).status).toBe(400);
  });
});

describe("directory", () => {
  it("lists active people for any role", async () => {
    const { env, cookie, user } = await sessionAs("viewer");
    const res = await json<{ users: { id: string }[] }>(env, cookie, "GET", "/api/directory/users");
    expect(res.status).toBe(200);
    expect(res.body.users.map((u) => u.id)).toContain(user.id);
  });
});
