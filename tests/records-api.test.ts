import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { json, seedUser, sessionAs } from "./helpers";

type Err = { error: { code: string; message: string } };
type Contact = { id: string; firstName: string; email: string | null; version: number; fields: Record<string, unknown>; archivedAt: string | null };
type Access = Partial<Record<"leads" | "contacts" | "companies" | "deals", string>>;

// Storage is shared by the tests of one file: each test tags its emails, and the visibility switch is reset.
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
});

const tagged = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@api.example`;

async function makeKey(admin: Awaited<ReturnType<typeof sessionAs>>, body: { access?: Access; actsAsUserId?: string | null; name?: string }) {
  const res = await json<{ key: { id: string; secret: string } }>(admin.env, admin.cookie, "POST", "/api/intake/api-keys", { name: "Accounting sync", ...body });
  expect(res.status).toBe(201);
  return res.body.key;
}

function v1(env: Env, secret: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(
    `/v1${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
}

async function v1json<T = Record<string, unknown>>(env: Env, secret: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const res = await v1(env, secret, method, path, body, headers);
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

/** An Admin, a Sales rep the key acts as, and a key with read and write on contacts and read on deals. */
async function setUp() {
  const admin = await sessionAs("admin");
  const rep = await seedUser(admin.env, { role: "sales", name: "Dana Reyes" });
  const key = await makeKey(admin, { access: { contacts: "write", companies: "write", deals: "read" }, actsAsUserId: rep.id });
  return { admin, env: admin.env, rep, key };
}

describe("records API keys", () => {
  it("needs some access, and a person for anything past creating leads", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "sales" });
    const post = (body: unknown) => json<Err>(admin.env, admin.cookie, "POST", "/api/intake/api-keys", body);
    expect((await post({ name: "Nothing", access: {} })).body.error.code).toBe("invalid_input");
    expect((await post({ name: "No person", access: { contacts: "read" } })).body.error.code).toBe("acts_as_required");
    expect((await post({ name: "Create leads", access: { contacts: "create" } })).status).toBe(400);
    const gone = await seedUser(admin.env, { role: "sales", active: false });
    expect((await post({ name: "Gone", access: { contacts: "read" }, actsAsUserId: gone.id })).body.error.code).toBe("invalid_person");

    const key = await makeKey(admin, { access: { contacts: "write", deals: "read" }, actsAsUserId: rep.id });
    const list = await json<{ keys: { id: string; access: Access; actsAs: { id: string } | null; defaultOwner: unknown }[] }>(
      admin.env,
      admin.cookie,
      "GET",
      "/api/intake/api-keys",
    );
    expect(list.body.keys.find((k) => k.id === key.id)).toMatchObject({ access: { contacts: "write", deals: "read" }, actsAs: { id: rep.id }, defaultOwner: null });
  });

  it("keeps a key made without access creating leads only, as before", async () => {
    const admin = await sessionAs("admin");
    const key = await makeKey(admin, {});
    expect((await v1(admin.env, key.secret, "POST", "/leads", { name: "Old key lead", email: tagged("old") })).status).toBe(201);
    expect((await v1json<Err>(admin.env, key.secret, "GET", "/leads")).body.error.code).toBe("forbidden");
    expect((await v1(admin.env, key.secret, "GET", "/contacts")).status).toBe(403);
  });
});

describe("records API", () => {
  it("creates, reads, changes and archives a contact with custom fields by name", async () => {
    const { admin, env, rep, key } = await setUp();
    expect((await json(env, admin.cookie, "POST", "/api/custom-fields/contacts", { name: "Account number", type: "text" })).status).toBe(201);
    const email = tagged("nora");

    const created = await v1json<{ contact: Contact }>(env, key.secret, "POST", "/contacts", { firstName: "Nora", email, fields: { "account NUMBER": "A-1001" } });
    expect(created.status).toBe(201);
    expect(created.body.contact).toMatchObject({ firstName: "Nora", email, fields: { "Account number": "A-1001" } });
    expect(created.body.contact).not.toHaveProperty("custom");
    const id = created.body.contact.id;
    const row = await env.DB.prepare("SELECT owner_id, created_by FROM contacts WHERE id = ?").bind(id).first();
    expect(row).toEqual({ owner_id: rep.id, created_by: rep.id });

    const read = await v1json<{ contact: Contact }>(env, key.secret, "GET", `/contacts/${id}`);
    expect(read.body.contact).toMatchObject({ id, fields: { "Account number": "A-1001" } });

    // No version: the change applies to the record as it is now. A stale version is a 409.
    const changed = await v1json<{ contact: Contact }>(env, key.secret, "PATCH", `/contacts/${id}`, { firstName: "Nora J" });
    expect(changed.body.contact).toMatchObject({ firstName: "Nora J", version: 2 });
    expect((await v1json<Err>(env, key.secret, "PATCH", `/contacts/${id}`, { firstName: "Old", version: 1 })).body.error.code).toBe("stale");

    const audit = await env.DB.prepare("SELECT actor_id, detail FROM audit_log WHERE object_id = ? AND action = 'contact.updated'").bind(id).first<{ actor_id: string; detail: string }>();
    expect(audit!.actor_id).toBe(rep.id);
    expect(JSON.parse(audit!.detail).apiKey).toEqual({ id: key.id, name: "Accounting sync" });

    expect((await v1json(env, key.secret, "DELETE", `/contacts/${id}`)).body).toEqual({ ok: true });
    const archived = await v1json<{ contact: Contact }>(env, key.secret, "GET", `/contacts/${id}`);
    expect(archived.body.contact.archivedAt).not.toBeNull();
    const list = await v1json<{ contacts: Contact[] }>(env, key.secret, "GET", "/contacts?limit=100");
    expect(list.body.contacts.some((c) => c.id === id)).toBe(false);
  });

  it("pages with limit and cursor, and lists only what changed since a time", async () => {
    const { env, key } = await setUp();
    const ids: string[] = [];
    for (const name of ["Page A", "Page B", "Page C"]) {
      const res = await v1json<{ contact: Contact }>(env, key.secret, "POST", "/contacts", { firstName: name, email: tagged("page") });
      ids.push(res.body.contact.id);
    }
    const first = await v1json<{ contacts: Contact[]; nextCursor: string | null }>(env, key.secret, "GET", "/contacts?limit=2");
    expect(first.body.contacts.map((c) => c.id)).toEqual([ids[2], ids[1]]);
    const second = await v1json<{ contacts: Contact[] }>(env, key.secret, "GET", `/contacts?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.contacts[0]!.id).toBe(ids[0]);

    const since = new Date().toISOString();
    await v1(env, key.secret, "PATCH", `/contacts/${ids[0]}`, { firstName: "Page A2" });
    const changed = await v1json<{ contacts: Contact[] }>(env, key.secret, "GET", `/contacts?updated_since=${encodeURIComponent(since)}`);
    expect(changed.body.contacts.map((c) => c.id)).toEqual([ids[0]]);
    expect((await v1(env, key.secret, "GET", "/contacts?limit=101")).status).toBe(400);
    expect((await v1(env, key.secret, "GET", "/contacts?updated_since=yesterday")).status).toBe(400);
  });

  it("does only what the key's access allows", async () => {
    const { env, key } = await setUp();
    expect((await v1json(env, key.secret, "GET", "/deals")).status).toBe(200);
    expect((await v1json<Err>(env, key.secret, "POST", "/deals", { name: "No" })).body.error.code).toBe("forbidden");
    expect((await v1(env, key.secret, "GET", "/leads")).status).toBe(403);
    expect((await v1(env, key.secret, "POST", "/leads", { name: "No", email: tagged("no") })).status).toBe(403);
    expect((await v1json<Err>(env, key.secret, "POST", "/contacts", { firstName: "X", fields: { Nope: 1 } })).body.error.code).toBe("unknown_field");
    // The app's other paths under a record type aren't part of the API.
    expect((await v1(env, key.secret, "GET", "/deals/board")).status).toBe(404);
    expect((await v1(env, "lcrm_wrong", "GET", "/contacts")).status).toBe(401);
  });

  it("sees only what its person sees, and stops when the person loses access", async () => {
    const { admin, env, rep, key } = await setUp();
    const otherRep = await seedUser(env, { role: "sales" });
    const theirs = await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Theirs", email: tagged("theirs"), ownerId: otherRep.id });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
    expect((await v1(env, key.secret, "GET", `/contacts/${theirs.body.contact.id}`)).status).toBe(404);
    expect((await v1(env, key.secret, "PATCH", `/contacts/${theirs.body.contact.id}`, { firstName: "Mine now" })).status).toBe(404);
    const list = await v1json<{ contacts: { id: string }[] }>(env, key.secret, "GET", "/contacts?limit=100");
    expect(list.body.contacts.some((c) => c.id === theirs.body.contact.id)).toBe(false);

    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(rep.id).run();
    expect((await v1json<Err>(env, key.secret, "GET", "/contacts")).body.error.code).toBe("key_person_inactive");
  });

  it("follows the person's role: a Viewer's key can read but not write", async () => {
    const admin = await sessionAs("admin");
    const viewer = await seedUser(admin.env, { role: "viewer" });
    const key = await makeKey(admin, { access: { contacts: "write" }, actsAsUserId: viewer.id });
    expect((await v1(admin.env, key.secret, "GET", "/contacts")).status).toBe(200);
    expect((await v1(admin.env, key.secret, "POST", "/contacts", { firstName: "No", email: tagged("viewer") })).status).toBe(403);
  });

  it("runs a write once per Idempotency-Key and replays the record", async () => {
    const { env, key } = await setUp();
    const body = { firstName: "Once", email: tagged("once") };
    const headers = { "Idempotency-Key": `once-${crypto.randomUUID()}` };
    const first = await v1json<{ contact: Contact }>(env, key.secret, "POST", "/contacts", body, headers);
    const again = await v1json<{ contact: Contact }>(env, key.secret, "POST", "/contacts", body, headers);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.contact.id).toBe(first.body.contact.id);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = ?").bind(body.email).first<{ n: number }>();
    expect(count!.n).toBe(1);
    expect((await v1json<Err>(env, key.secret, "POST", "/contacts", { ...body, firstName: "Twice" }, headers)).body.error.code).toBe("idempotency_mismatch");

    // A replay reads the record again: one its person can no longer see answers 404, not the first 201.
    const otherRep = await seedUser(env, { role: "sales" });
    await env.DB.prepare("UPDATE contacts SET owner_id = ? WHERE id = ?").bind(otherRep.id, first.body.contact.id).run();
    const admin = await sessionAs("admin");
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
    expect((await v1(env, key.secret, "POST", "/contacts", body, headers)).status).toBe(404);
    await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();

    // A failed write releases its key, so the fixed request can use it.
    const retryKey = { "Idempotency-Key": `fix-${crypto.randomUUID()}` };
    expect((await v1(env, key.secret, "POST", "/contacts", { firstName: "", email: "" }, retryKey)).status).toBe(400);
    expect((await v1(env, key.secret, "POST", "/contacts", { firstName: "Fixed", email: tagged("fixed") }, retryKey)).status).toBe(201);
  });

  it("never uses an API call to pass a fresh-sign-in check", async () => {
    const { env, key } = await setUp();
    // The records API only reaches the record handlers; settings that need a fresh sign-in have no /v1 path.
    expect((await v1(env, key.secret, "GET", "/intake/api-keys")).status).toBe(404);
    expect((await v1(env, key.secret, "POST", "/users", {})).status).toBe(404);
  });
});
