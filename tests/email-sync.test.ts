import { describe, expect, it, vi } from "vitest";
import { MESSAGES_PER_RUN, mailReader } from "../src/email-sync/providers";
import { syncMailbox } from "../src/email-sync/sync";
import { parseAddressList, trimQuoted } from "../src/email-sync/text";
import { call, json, seedUser, sessionAs, signIn } from "./helpers";

type Err = { error: { code: string; message: string } };
type Mailbox = { id: string; provider: string; address: string; state: string; loggedCount: number; excluded: string[] };
type Entry = { kind: string; id: string; type?: string; subject?: string; body?: string; synced?: { direction: string; provider: string; party: string; attachments: string[] } | null };

const PROVIDER_SECRETS = { GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret", MICROSOFT_CLIENT_ID: "ms-client", MICROSOFT_CLIENT_SECRET: "ms-secret" };

const b64url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

interface GmailFixture {
  id: string;
  at: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  messageId: string;
  text: string;
  files?: string[];
}

/** A fake Gmail and Google sign-in. `tokenError` makes every token call answer invalid_grant. */
function stubGoogle(messages: GmailFixture[], opts: { tokenError?: boolean; address?: string; goneIds?: string[] } = {}) {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.startsWith("https://challenges.cloudflare.com/")) return Response.json({ success: true, "error-codes": [] });
    if (url === "https://oauth2.googleapis.com/token") {
      return opts.tokenError ? Response.json({ error: "invalid_grant" }, { status: 400 }) : Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
    }
    if (url === "https://oauth2.googleapis.com/revoke") return new Response(null, { status: 200 });
    const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
    if (url === `${gmail}/profile`) return Response.json({ emailAddress: opts.address ?? "marco@acmefleet.example" });
    if (url.startsWith(`${gmail}/messages?`)) return Response.json({ messages: [...messages].reverse().map((m) => ({ id: m.id })) });
    const one = url.match(/\/messages\/([^?]+)\?format=(metadata|full)/);
    const m = one && messages.find((x) => x.id === one[1]);
    if (m && one[2] === "metadata") {
      const headers = [
        { name: "From", value: m.from },
        { name: "To", value: m.to },
        { name: "Cc", value: m.cc ?? "" },
        { name: "Subject", value: m.subject },
        { name: "Message-ID", value: m.messageId },
      ];
      return Response.json({ id: m.id, internalDate: String(Date.parse(m.at)), payload: { headers } });
    }
    if (m && opts.goneIds?.includes(m.id)) return new Response(null, { status: 404 });
    if (m) {
      const parts = [{ mimeType: "text/plain", body: { data: b64url(m.text) } }, ...(m.files ?? []).map((filename) => ({ mimeType: "application/octet-stream", filename, body: { attachmentId: "a1" } }))];
      return Response.json({ id: m.id, payload: { mimeType: "multipart/mixed", parts } });
    }
    throw new Error(`unexpected outbound fetch in a test: ${url}`);
  });
  return calls;
}

/** A connected Gmail for the signed-in person, made through the real Connect and callback. */
async function connectGmail(env: Env, cookie: string) {
  const start = await json<{ url: string }>(env, cookie, "POST", "/api/email-sync/connect", { provider: "google" });
  expect(start.status).toBe(200);
  const state = new URL(start.body.url).searchParams.get("state")!;
  const back = await call(env, "GET", `/api/email-sync/callback/google?code=code-1&state=${state}`, { cookie });
  expect(back.status).toBe(302);
  expect(back.headers.get("Location")).toBe("/settings/profile/email?connected=1");
  return (await json<{ mailbox: Mailbox }>(env, cookie, "GET", "/api/email-sync/me")).body.mailbox;
}

const timeline = async (env: Env, cookie: string, path: string) => (await json<{ timeline: Entry[] }>(env, cookie, "GET", path)).body.timeline.filter((e) => e.synced);

/** The next-page link Microsoft returns: the same listing, further along. */
const nextPage = (url: string, skip: number) => (/\$skip=\d+/.test(url) ? url.replace(/\$skip=\d+/, `$skip=${skip}`) : `${url}&$skip=${skip}`);

describe("email sync helpers", () => {
  it("reads address lists, quoted names included", () => {
    expect(parseAddressList('"Hunt, Nora" <Nora@Riverbendauto.example>, owen@riverbendauto.example')).toEqual([
      { address: "nora@riverbendauto.example", name: "Hunt, Nora" },
      { address: "owen@riverbendauto.example", name: "" },
    ]);
  });

  it("keeps the new part of a reply", () => {
    expect(trimQuoted("Sounds good.\n\nOn Mon, 14 Dec 2026, Marco wrote:\n> Shall we?\n")).toBe("Sounds good.");
    expect(trimQuoted("Thanks\n> quoted line\nNora")).toBe("Thanks\nNora");
    expect(trimQuoted("> all quoted")).toBe("> all quoted");
  });
});

describe("connecting a mailbox", () => {
  it("offers only providers that are set up", async () => {
    const { env, cookie } = await sessionAs("sales");
    const me = await json<{ providers: Record<string, boolean>; mailbox: null }>(env, cookie, "GET", "/api/email-sync/me");
    expect(me.body).toEqual({ providers: { google: false, microsoft: false }, mailbox: null });
    expect((await json<Err>(env, cookie, "POST", "/api/email-sync/connect", { provider: "google" })).body.error.code).toBe("not_set_up");
  });

  it("signs in with read-only access, then keeps the mailbox and queues its first sync", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    stubGoogle([]);
    const start = await json<{ url: string }>(env, base.cookie, "POST", "/api/email-sync/connect", { provider: "google" });
    const url = new URL(start.body.url);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state")!;

    // Someone else can't finish this person's sign-in.
    const other = await seedUser(env, { role: "sales" });
    const otherCookie = await signIn(env, base.sent, other.email);
    const stolen = await call(env, "GET", `/api/email-sync/callback/google?code=c&state=${state}`, { cookie: otherCookie });
    expect(stolen.headers.get("Location")).toBe("/settings/profile/email?error=expired");

    const back = await call(env, "GET", `/api/email-sync/callback/google?code=c&state=${state}`, { cookie: base.cookie });
    expect(back.headers.get("Location")).toBe("/settings/profile/email?connected=1");
    // Single use.
    const again = await call(env, "GET", `/api/email-sync/callback/google?code=c&state=${state}`, { cookie: base.cookie });
    expect(again.headers.get("Location")).toBe("/settings/profile/email?error=expired");

    const me = await json<{ mailbox: Mailbox }>(env, base.cookie, "GET", "/api/email-sync/me");
    expect(me.body.mailbox).toMatchObject({ provider: "google", address: "marco@acmefleet.example", state: "on", loggedCount: 0 });
    expect(base.jobs).toContainEqual({ type: "email_sync.mailbox", mailboxId: me.body.mailbox.id });
    const stored = await env.DB.prepare("SELECT refresh_token FROM mailboxes WHERE id = ?").bind(me.body.mailbox.id).first<{ refresh_token: string }>();
    expect(stored!.refresh_token).not.toContain("refresh-1");

    expect((await json<Err>(env, base.cookie, "POST", "/api/email-sync/connect", { provider: "google" })).body.error.code).toBe("connected");
  });

  it("is for people who work records", async () => {
    const { env, cookie } = await sessionAs("viewer");
    expect((await json(env, cookie, "GET", "/api/email-sync/me")).status).toBe(403);
  });
});

describe("syncing", () => {
  it("logs emails with leads and contacts once, on their deals too, and leaves the rest", async () => {
    const base = await sessionAs("sales", { name: "Marco Neri" });
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const nora = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Nora", lastName: "Hunt", email: "nora.hunt@riverbendauto.example" });
    const deal = await json<{ deal: { id: string } }>(env, cookie, "POST", "/api/deals", { name: "Riverbend fleet renewal", amount: 100, primaryContactId: nora.body.contact.id });
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Sam Ortiz", email: "sam.ortiz@northwind.example" });
    const teammate = await seedUser(env, { role: "sales", email: "jo.park@acme.example" });

    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const messages: GmailFixture[] = [
      { id: "g1", at: at(60), from: "Nora Hunt <nora.hunt@riverbendauto.example>", to: "marco@acmefleet.example", cc: teammate.email, subject: "Re: Pricing for 60 vehicles", messageId: "<m1@riverbendauto.example>", text: "Can we start with 40?\n\nOn Mon, Marco wrote:\n> Here is the pricing", files: ["fleet-schedule.xlsx"] },
      { id: "g2", at: at(50), from: "marco@acmefleet.example", to: "Sam Ortiz <sam.ortiz@northwind.example>", subject: "Following up", messageId: "<m2@acmefleet.example>", text: "Hi Sam" },
      { id: "g3", at: at(40), from: "news@shop.example", to: "marco@acmefleet.example", subject: "Sale", messageId: "<m3@shop.example>", text: "50% off" },
      { id: "g4", at: at(30), from: "marco@acmefleet.example", to: teammate.email, subject: "Lunch?", messageId: "<m4@acmefleet.example>", text: "Lunch?" },
    ];
    stubGoogle(messages);
    const mailbox = await connectGmail(env, cookie);

    expect(await syncMailbox(env, mailbox.id)).toBe(2);
    const onNora = await timeline(env, cookie, `/api/contacts/${nora.body.contact.id}`);
    expect(onNora).toHaveLength(1);
    expect(onNora[0]).toMatchObject({ subject: "Re: Pricing for 60 vehicles", body: "Can we start with 40?", synced: { direction: "in", provider: "google", party: "Nora Hunt", attachments: ["fleet-schedule.xlsx"] } });
    expect(await timeline(env, cookie, `/api/deals/${deal.body.deal.id}`)).toHaveLength(1);
    const onSam = await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`);
    expect(onSam[0]).toMatchObject({ subject: "Following up", synced: { direction: "out", party: "Sam Ortiz" } });

    // The next run, or the same email in another mailbox, adds nothing.
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(await timeline(env, cookie, `/api/contacts/${nora.body.contact.id}`)).toHaveLength(1);

    // Synced emails can't be reworded.
    const edit = await json<Err>(env, cookie, "PATCH", `/api/activities/${onNora[0]!.id}`, { body: "changed" });
    expect(edit.body.error.code).toBe("synced");

    // Remove from timeline: gone from every record, and not added back.
    expect((await json(env, cookie, "DELETE", `/api/email-sync/emails/${onNora[0]!.id}`)).status).toBe(200);
    expect(await timeline(env, cookie, `/api/deals/${deal.body.deal.id}`)).toHaveLength(0);
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(await timeline(env, cookie, `/api/contacts/${nora.body.contact.id}`)).toHaveLength(0);
  });

  it("stops reading a mailbox once its owner no longer works records", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    await json(env, base.cookie, "POST", "/api/leads", { name: "Ada Cole", email: "ada@harborview.example" });
    const calls = stubGoogle([{ id: "v1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ada@harborview.example", to: "marco@acmefleet.example", subject: "Hi", messageId: "<v1@harborview.example>", text: "Hi" }]);
    const mailbox = await connectGmail(env, base.cookie);
    await env.DB.prepare("UPDATE users SET role = 'viewer', extra_roles = '[]' WHERE id = ?").bind(base.user.id).run();
    const before = calls.length;
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(calls.length).toBe(before);
  });

  it("logs onto the records the owner can open, past a matching record they can't", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const rep = await seedUser(env, { role: "sales" });
    const repCookie = await signIn(env, admin.sent, rep.email);
    // An admin's contact shares the address of the rep's own lead.
    await json(env, admin.cookie, "POST", "/api/contacts", { firstName: "Ada", email: "ada@harborview.example" });
    const lead = await json<{ lead: { id: string } }>(env, repCookie, "POST", "/api/leads", { name: "Ada Cole", email: "ada@harborview.example" });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {
      stubGoogle([{ id: "h1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ada@harborview.example", to: "marco@acmefleet.example", subject: "Visit", messageId: "<h1@harborview.example>", text: "Tuesday?" }]);
      const mailbox = await connectGmail(env, repCookie);
      expect(await syncMailbox(env, mailbox.id)).toBe(1);
      expect(await timeline(env, repCookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(1);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });

  it("adds an email in two mailboxes to the records each owner can open", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const repA = await seedUser(env, { role: "sales" });
    const repB = await seedUser(env, { role: "sales" });
    const cookieA = await signIn(env, admin.sent, repA.email);
    const cookieB = await signIn(env, admin.sent, repB.email);
    const ivy = await json<{ contact: { id: string } }>(env, cookieA, "POST", "/api/contacts", { firstName: "Ivy", email: "ivy@lakeside.example" });
    const max = await json<{ contact: { id: string } }>(env, cookieB, "POST", "/api/contacts", { firstName: "Max", email: "max@lakeside.example" });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {
      const message = { id: "s1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ivy@lakeside.example", to: "a@acmefleet.example, b@acmefleet.example", cc: "max@lakeside.example", subject: "Plan", messageId: "<s1@lakeside.example>", text: "Plan" };
      stubGoogle([message], { address: "a@acmefleet.example" });
      const boxA = await connectGmail(env, cookieA);
      stubGoogle([message], { address: "b@acmefleet.example" });
      const boxB = await connectGmail(env, cookieB);
      expect(await syncMailbox(env, boxA.id), "A").toBe(1);
      expect(await syncMailbox(env, boxB.id), "B").toBe(1);
      expect(await syncMailbox(env, boxB.id)).toBe(0);
      expect(await timeline(env, cookieA, `/api/contacts/${ivy.body.contact.id}`)).toHaveLength(1);
      expect(await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`)).toHaveLength(1);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });

  it("lets each owner remove only their own copies of an email two mailboxes logged", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const repA = await seedUser(env, { role: "sales" });
    const repB = await seedUser(env, { role: "sales" });
    const cookieA = await signIn(env, admin.sent, repA.email);
    const cookieB = await signIn(env, admin.sent, repB.email);
    const ivy = await json<{ contact: { id: string } }>(env, cookieA, "POST", "/api/contacts", { firstName: "Ivy", email: "ivy@harbor.example" });
    const max = await json<{ contact: { id: string } }>(env, cookieB, "POST", "/api/contacts", { firstName: "Max", email: "max@harbor.example" });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {
      const message = { id: "r1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ivy@harbor.example", to: "a@acmefleet.example, b@acmefleet.example", cc: "max@harbor.example", subject: "Plan", messageId: "<r1@harbor.example>", text: "Plan" };
      stubGoogle([message], { address: "a@acmefleet.example" });
      const boxA = await connectGmail(env, cookieA);
      stubGoogle([message], { address: "b@acmefleet.example" });
      const boxB = await connectGmail(env, cookieB);
      await syncMailbox(env, boxA.id);
      await syncMailbox(env, boxB.id);
      const [onMax] = await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`);
      expect((await json<{ mailbox: Mailbox }>(env, cookieB, "GET", "/api/email-sync/me")).body.mailbox.loggedCount).toBe(1);

      // B removes their copy: A's stays, and B's mailbox doesn't add it back.
      expect((await json(env, cookieB, "DELETE", `/api/email-sync/emails/${onMax!.id}`)).status).toBe(200);
      expect(await timeline(env, cookieA, `/api/contacts/${ivy.body.contact.id}`)).toHaveLength(1);
      expect(await syncMailbox(env, boxB.id)).toBe(0);
      expect(await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`)).toHaveLength(0);

      // B disconnects with Remove: A's copy still stays.
      expect((await json(env, cookieB, "POST", "/api/email-sync/me/disconnect", { remove: true })).status).toBe(200);
      expect(await timeline(env, cookieA, `/api/contacts/${ivy.body.contact.id}`)).toHaveLength(1);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });

  it("removes on disconnect the copies a mailbox added under another mailbox's claim", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const repA = await seedUser(env, { role: "sales" });
    const repB = await seedUser(env, { role: "sales" });
    const cookieA = await signIn(env, admin.sent, repA.email);
    const cookieB = await signIn(env, admin.sent, repB.email);
    await json(env, cookieA, "POST", "/api/contacts", { firstName: "Ola", email: "ola@quay.example" });
    const max = await json<{ contact: { id: string } }>(env, cookieB, "POST", "/api/contacts", { firstName: "Max", email: "max@quay.example" });
    expect((await json(env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {
      const message = { id: "q1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ola@quay.example", to: "a@acmefleet.example, b@acmefleet.example", cc: "max@quay.example", subject: "Quay", messageId: "<q1@quay.example>", text: "Quay" };
      stubGoogle([message], { address: "a@acmefleet.example" });
      const boxA = await connectGmail(env, cookieA);
      stubGoogle([message], { address: "b@acmefleet.example" });
      const boxB = await connectGmail(env, cookieB);
      await syncMailbox(env, boxA.id);
      await syncMailbox(env, boxB.id);
      expect(await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`)).toHaveLength(1);

      expect((await json(env, cookieB, "POST", "/api/email-sync/me/disconnect", { remove: true })).status).toBe(200);
      expect(await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`)).toHaveLength(0);
      stubGoogle([message], { address: "b@acmefleet.example" });
      const again = await connectGmail(env, cookieB);
      expect(await syncMailbox(env, again.id)).toBe(0);
      expect(await timeline(env, cookieB, `/api/contacts/${max.body.contact.id}`)).toHaveLength(0);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });

  it("keeps an Admin's removal for everyone even when no mailbox holds the claim any more", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const lead = await json<{ lead: { id: string } }>(env, admin.cookie, "POST", "/api/leads", { name: "Uma Reed", email: "uma@reed.example" });
    stubGoogle([{ id: "u1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "uma@reed.example", to: "marco@acmefleet.example", subject: "Hi", messageId: "<u1@reed.example>", text: "Hi" }]);
    const mailbox = await connectGmail(env, admin.cookie);
    await syncMailbox(env, mailbox.id);
    const [entry] = await timeline(env, admin.cookie, `/api/leads/${lead.body.lead.id}`);
    // The claim row went away (a run that failed let it go), while the copy stayed on the timeline.
    await env.DB.prepare("DELETE FROM synced_emails WHERE mailbox_id = ?").bind(mailbox.id).run();
    expect((await json(env, admin.cookie, "DELETE", `/api/email-sync/emails/${entry!.id}`)).status).toBe(200);
    await env.DB.prepare("UPDATE mailboxes SET synced_until = ?, synced_seen = '[]' WHERE id = ?").bind(new Date(Date.now() - 86_400_000).toISOString(), mailbox.id).run();
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(await timeline(env, admin.cookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(0);
  });

  it("adds nothing when the mailbox is disconnected while an email is being read", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Tess Vale", email: "tess@vale.example" });
    stubGoogle([{ id: "t1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "tess@vale.example", to: "marco@acmefleet.example", subject: "Hi", messageId: "<t1@vale.example>", text: "Hi" }]);
    const mailbox = await connectGmail(env, cookie);
    const inner = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("format=full")) await env.DB.prepare("DELETE FROM mailboxes WHERE id = ?").bind(mailbox.id).run();
      return inner(input, init);
    });
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(0);
  });

  it("leaves out the team's and the person's excluded addresses", async () => {
    const base = await sessionAs("admin");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Ada Cole", email: "ada@payroll.example" });
    const friend = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Ben Ray", email: "ben@friends.example" });
    stubGoogle([
      { id: "x1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "ada@payroll.example", to: "marco@acmefleet.example", subject: "Payslip", messageId: "<x1@payroll.example>", text: "Private" },
      { id: "x2", at: new Date(Date.now() - 3_000_000).toISOString(), from: "ben@friends.example", to: "marco@acmefleet.example", subject: "Dinner", messageId: "<x2@friends.example>", text: "Private" },
    ]);
    const mailbox = await connectGmail(env, cookie);
    expect((await json<Err>(env, cookie, "PUT", "/api/email-sync/settings", { excluded: ["not a domain"] })).status).toBe(400);
    expect((await json(env, cookie, "PUT", "/api/email-sync/settings", { excluded: ["Payroll.example"] })).body).toEqual({ excluded: ["payroll.example"] });
    expect((await json<{ mailbox: Mailbox }>(env, cookie, "PUT", "/api/email-sync/me/excluded", { excluded: ["ben@friends.example"] })).body.mailbox.excluded).toEqual(["ben@friends.example"]);
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    expect(await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(0);
    expect(await timeline(env, cookie, `/api/leads/${friend.body.lead.id}`)).toHaveLength(0);
  });

  it("logs an email with a teammate on it, but not one with an excluded address anywhere on it", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const teammate = await seedUser(env, { role: "sales", email: "kim.lee@acme.example" });
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Ada Cole", email: "ada@cole.example" });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    stubGoogle([
      { id: "t1", at: at(60), from: "ada@cole.example", to: "marco@acmefleet.example", cc: teammate.email, subject: "With Kim", messageId: "<t1@cole.example>", text: "Hi both" },
      { id: "t2", at: at(50), from: "ada@cole.example", to: "marco@acmefleet.example", cc: "lawyer@counsel.example", subject: "Private", messageId: "<t2@cole.example>", text: "Private" },
    ]);
    const mailbox = await connectGmail(env, cookie);
    await json(env, cookie, "PUT", "/api/email-sync/me/excluded", { excluded: ["counsel.example"] });
    expect(await syncMailbox(env, mailbox.id)).toBe(1);
    expect((await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).map((e) => e.subject)).toEqual(["With Kim"]);
  });

  it("skips an email deleted after it was listed and carries on", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Ada Cole", email: "ada@cole.example" });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    stubGoogle(
      [
        { id: "d1", at: at(60), from: "ada@cole.example", to: "marco@acmefleet.example", subject: "Deleted", messageId: "<d1@cole.example>", text: "Gone" },
        { id: "d2", at: at(50), from: "ada@cole.example", to: "marco@acmefleet.example", subject: "Kept", messageId: "<d2@cole.example>", text: "Here" },
      ],
      { goneIds: ["d1"] },
    );
    const mailbox = await connectGmail(env, cookie);
    expect(await syncMailbox(env, mailbox.id)).toBe(1);
    expect((await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).map((e) => e.subject)).toEqual(["Kept"]);
  });

  it("stops when Google ends the access, and tells the person once", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    stubGoogle([]);
    const mailbox = await connectGmail(env, base.cookie);
    vi.restoreAllMocks();
    stubGoogle([], { tokenError: true });
    const before = base.sent.length;
    await syncMailbox(env, mailbox.id);
    await syncMailbox(env, mailbox.id);
    expect((await json<{ mailbox: Mailbox }>(env, base.cookie, "GET", "/api/email-sync/me")).body.mailbox.state).toBe("stopped");
    expect(base.sent.length - before).toBe(1);
    expect(base.sent.at(-1)!.subject).toBe("Lite CRM stopped reading your Gmail");
    // Pause can't restart it; Connect again can.
    expect((await json<Err>(env, base.cookie, "PATCH", "/api/email-sync/me", { state: "on" })).body.error.code).toBe("stopped");
    vi.restoreAllMocks();
    stubGoogle([]);
    expect((await connectGmail(env, base.cookie)).state).toBe("on");
  });

  it("stops a mailbox whose stored access no longer opens", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    stubGoogle([]);
    const mailbox = await connectGmail(env, base.cookie);
    await syncMailbox({ ...env, AUTH_SECRET: "a-different-secret-of-enough-length-000" }, mailbox.id);
    expect((await json<{ mailbox: Mailbox }>(env, base.cookie, "GET", "/api/email-sync/me")).body.mailbox.state).toBe("stopped");
  });

  it("pauses, and disconnects with or without the logged emails", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Priya Shah", email: "priya@delta.example" });
    stubGoogle([{ id: "p1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "priya@delta.example", to: "marco@acmefleet.example", subject: "Hello", messageId: "<p1@delta.example>", text: "Hi" }]);
    const mailbox = await connectGmail(env, cookie);

    expect((await json<{ mailbox: Mailbox }>(env, cookie, "PATCH", "/api/email-sync/me", { state: "paused" })).body.mailbox.state).toBe("paused");
    expect(await syncMailbox(env, mailbox.id)).toBe(0);
    await json(env, cookie, "PATCH", "/api/email-sync/me", { state: "on" });
    expect(await syncMailbox(env, mailbox.id)).toBe(1);
    expect((await json<{ mailbox: Mailbox }>(env, cookie, "GET", "/api/email-sync/me")).body.mailbox.loggedCount).toBe(1);

    expect((await json(env, cookie, "POST", "/api/email-sync/me/disconnect", { remove: true })).status).toBe(200);
    expect((await json<{ mailbox: null }>(env, cookie, "GET", "/api/email-sync/me")).body.mailbox).toBeNull();
    expect(await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(0);

    // Connecting the same mailbox again doesn't bring the removed emails back.
    const again = await connectGmail(env, cookie);
    expect(await syncMailbox(env, again.id)).toBe(0);
    expect(await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`)).toHaveLength(0);
  });

  it("is erased with the address it was logged for", async () => {
    const base = await sessionAs("admin");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const owen = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Owen", email: "owen.graham@harborview.example" });
    const deal = await json<{ deal: { id: string } }>(env, cookie, "POST", "/api/deals", { name: "Harborview vans", amount: 100, primaryContactId: owen.body.contact.id });
    stubGoogle([{ id: "o1", at: new Date(Date.now() - 3_600_000).toISOString(), from: "owen.graham@harborview.example", to: "marco@acmefleet.example", subject: "Vans", messageId: "<o1@harborview.example>", text: "Hi" }]);
    const mailbox = await connectGmail(env, cookie);
    expect(await syncMailbox(env, mailbox.id)).toBe(1);
    const address = "owen.graham@harborview.example";
    expect((await json(env, cookie, "POST", "/api/privacy/erase", { email: address, confirm: address })).status).toBe(200);
    expect(await timeline(env, cookie, `/api/deals/${deal.body.deal.id}`)).toHaveLength(0);
  });
});

describe("Settings › Email sync", () => {
  it("is the Admin's, who can disconnect anyone's mailbox but keeps the emails", async () => {
    const admin = await sessionAs("admin");
    const env = { ...admin.env, ...PROVIDER_SECRETS };
    const rep = await seedUser(env, { role: "sales", name: "Jo Park" });
    const repCookie = await signIn(env, admin.sent, rep.email);
    stubGoogle([], { address: "jo.park@acmefleet.example" });
    const mailbox = await connectGmail(env, repCookie);

    expect((await json(env, repCookie, "GET", "/api/email-sync/settings")).status).toBe(403);
    const settings = await json<{ providers: Record<string, boolean>; domain: string; mailboxes: (Mailbox & { userName: string })[] }>(env, admin.cookie, "GET", "/api/email-sync/settings");
    expect(settings.body.providers).toEqual({ google: true, microsoft: true });
    expect(settings.body.domain).toBe("example.com");
    expect(settings.body.mailboxes.find((m) => m.id === mailbox.id)).toMatchObject({ userName: "Jo Park", address: "jo.park@acmefleet.example" });

    expect((await json(env, admin.cookie, "POST", `/api/email-sync/mailboxes/${mailbox.id}/disconnect`)).status).toBe(200);
    expect((await json<{ mailbox: null }>(env, repCookie, "GET", "/api/email-sync/me")).body.mailbox).toBeNull();
  });
});

describe("Outlook", () => {
  it("reads Microsoft 365 mail the same way", async () => {
    const base = await sessionAs("sales");
    const env = { ...base.env, ...PROVIDER_SECRETS };
    const cookie = base.cookie;
    const lead = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Lena Ruiz", email: "lena@coastal.example" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://challenges.cloudflare.com/")) return Response.json({ success: true, "error-codes": [] });
      if (url.endsWith("/oauth2/v2.0/token")) return Response.json({ access_token: "a", refresh_token: "r2" });
      if (url.startsWith("https://graph.microsoft.com/v1.0/me?")) return Response.json({ mail: "Jo.Park@acmefleet.example", userPrincipalName: "jo@acmefleet.onmicrosoft.example" });
      if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages?")) {
        return Response.json({
          value: [
            {
              id: "AA1",
              subject: "Quote",
              from: { emailAddress: { address: "lena@coastal.example", name: "Lena Ruiz" } },
              toRecipients: [{ emailAddress: { address: "jo.park@acmefleet.example", name: "Jo Park" } }],
              internetMessageId: "<q1@coastal.example>",
              receivedDateTime: new Date(Date.now() - 3_600_000).toISOString(),
              hasAttachments: false,
            },
          ],
        });
      }
      if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages/AA1?")) return Response.json({ uniqueBody: { content: "Please send the quote." } });
      throw new Error(`unexpected outbound fetch in a test: ${url}`);
    });
    const start = await json<{ url: string }>(env, cookie, "POST", "/api/email-sync/connect", { provider: "microsoft" });
    expect(new URL(start.body.url).searchParams.get("scope")).toContain("Mail.Read");
    const state = new URL(start.body.url).searchParams.get("state")!;
    await call(env, "GET", `/api/email-sync/callback/microsoft?code=c&state=${state}`, { cookie });
    const mailbox = (await json<{ mailbox: Mailbox }>(env, cookie, "GET", "/api/email-sync/me")).body.mailbox;
    expect(mailbox).toMatchObject({ provider: "microsoft", address: "jo.park@acmefleet.example" });
    expect(await syncMailbox(env, mailbox.id)).toBe(1);
    expect((await timeline(env, cookie, `/api/leads/${lead.body.lead.id}`))[0]).toMatchObject({ body: "Please send the quote.", synced: { direction: "in", provider: "microsoft", party: "Lena Ruiz" } });
  });
});

describe("reading a busy second", () => {
  const since = "2026-12-01T10:00:00.000Z";
  const now = new Date("2026-12-02T10:00:00.000Z");

  it("reads an Outlook second with more emails than one page across runs, missing none", async () => {
    const graphMessage = (n: number, at: string) => ({ id: `M${n}`, internetMessageId: `<m${n}@x.example>`, receivedDateTime: at, toRecipients: [] });
    const inSecond = Array.from({ length: 2 * MESSAGES_PER_RUN + 30 }, (_, i) => graphMessage(i, since));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(input instanceof Request ? input.url : String(input));
      if (!url.startsWith("https://graph.microsoft.com/v1.0/me/messages?")) throw new Error(`unexpected outbound fetch in a test: ${url}`);
      const skip = Number(url.match(/\$skip=(\d+)/)?.[1] ?? 0);
      const top = Number(url.match(/\$top=(\d+)/)?.[1] ?? MESSAGES_PER_RUN);
      const page = inSecond.slice(skip, skip + top);
      return Response.json({ value: page, ...(skip + page.length < inSecond.length ? { "@odata.nextLink": nextPage(url, skip + page.length) } : {}) });
    });
    const reader = mailReader("microsoft", "a");
    const seen: string[] = [];
    let read = await reader.list(since, now);
    seen.push(...read.messages.map((m) => m.providerId));
    while (read.seen.length > 0) {
      expect(read.readUntil).toBe(since);
      read = await reader.list(read.readUntil, now, read.seen);
      seen.push(...read.messages.map((m) => m.providerId));
    }
    expect(new Set(seen).size).toBe(inSecond.length);
    expect(read.readUntil).toBe("2026-12-01T10:00:01.000Z");
  });

  it("reads a Gmail second too busy for one listing from its true oldest emails, missing none", async () => {
    const count = 6000;
    const start = Date.parse(since);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
      if (url.startsWith(`${gmail}/messages?`)) {
        // Newest first, 500 a page.
        const from = Number(new URL(url).searchParams.get("pageToken") ?? 0);
        const ids = Array.from({ length: Math.min(500, count - from) }, (_, i) => ({ id: `g${count - 1 - (from + i)}` }));
        return Response.json({ messages: ids, ...(from + 500 < count ? { nextPageToken: String(from + 500) } : {}) });
      }
      const one = url.match(/\/messages\/(g\d+)\?format=metadata/);
      if (one) return Response.json({ id: one[1], internalDate: String(start + 200), payload: { headers: [] } });
      throw new Error(`unexpected outbound fetch in a test: ${url}`);
    });
    const reader = mailReader("google", "a");
    let read = await reader.list(since, now);
    // The first run reads the oldest ones.
    expect(read.messages.map((m) => m.providerId)).toContain("g0");
    const seen = new Set(read.messages.map((m) => m.providerId));
    for (let runs = 0; read.seen.length > 0 && runs < 100; runs++) {
      read = await reader.list(read.readUntil, now, read.seen);
      read.messages.forEach((m) => seen.add(m.providerId));
    }
    expect(seen.size).toBe(count);
  });

  it("misses no Outlook email of a busy second when ones already read are deleted between runs", async () => {
    const graphMessage = (n: number) => ({ id: `M${n}`, internetMessageId: `<m${n}@x.example>`, receivedDateTime: since, toRecipients: [] });
    let inSecond = Array.from({ length: 2 * MESSAGES_PER_RUN + 30 }, (_, i) => graphMessage(i));
    const all = inSecond.map((m) => m.id);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(input instanceof Request ? input.url : String(input));
      const skip = Number(url.match(/\$skip=(\d+)/)?.[1] ?? 0);
      const top = Number(url.match(/\$top=(\d+)/)?.[1] ?? MESSAGES_PER_RUN);
      const page = inSecond.slice(skip, skip + top);
      return Response.json({ value: page, ...(skip + page.length < inSecond.length ? { "@odata.nextLink": nextPage(url, skip + page.length) } : {}) });
    });
    const reader = mailReader("microsoft", "a");
    const seen = new Set<string>();
    let read = await reader.list(since, now);
    read.messages.forEach((m) => seen.add(m.providerId));
    while (read.seen.length > 0) {
      // More already-read emails deleted before every later run than any fixed overlap would cover.
      const gone = new Set([...seen].slice(0, 40));
      inSecond = inSecond.filter((m) => !gone.has(m.id));
      read = await reader.list(read.readUntil, now, read.seen);
      read.messages.forEach((m) => seen.add(m.providerId));
    }
    expect(all.filter((id) => !seen.has(id))).toEqual([]);
  });

  /**
   * A busy Outlook second of `total` emails, those in `read` already read. `deletions` lists, per full-page request
   * at $skip=0 in order, how many of the oldest already-read emails are deleted right after that page is listed.
   */
  async function outlookSecondAfterDeletions(total: number, read: string[], deletions: number[]): Promise<Set<string>> {
    const graphMessage = (n: number) => ({ id: `M${n}`, internetMessageId: `<m${n}@x.example>`, receivedDateTime: since, toRecipients: [] });
    let inSecond = Array.from({ length: total }, (_, i) => graphMessage(i));
    let firstPages = 0;
    const readIds = new Set(read);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(input instanceof Request ? input.url : String(input));
      const skip = Number(url.match(/\$skip=(\d+)/)?.[1] ?? 0);
      const top = Number(url.match(/\$top=(\d+)/)?.[1] ?? MESSAGES_PER_RUN);
      const page = inSecond.slice(skip, skip + top);
      const more = skip + page.length < inSecond.length;
      if (skip === 0 && top === 1000) {
        const gone = new Set(inSecond.filter((m) => readIds.has(m.id)).slice(0, deletions[firstPages++] ?? 0).map((m) => m.id));
        inSecond = inSecond.filter((m) => !gone.has(m.id));
      }
      return Response.json({ value: page, ...(more ? { "@odata.nextLink": nextPage(url, skip + page.length) } : {}) });
    });
    const reader = mailReader("microsoft", "a");
    const seen = new Set<string>();
    let listing = await reader.list(since, now, read);
    listing.messages.forEach((m) => seen.add(m.providerId));
    for (let runs = 0; listing.seen.length > 0 && runs < 10; runs++) {
      listing = await reader.list(listing.readUntil, now, listing.seen);
      listing.messages.forEach((m) => seen.add(m.providerId));
    }
    return seen;
  }

  it("misses no Outlook email of a busy second when read ones are deleted while its pages are listed", async () => {
    const seen = await outlookSecondAfterDeletions(2001, Array.from({ length: 1900 }, (_, i) => `M${i}`), [1000]);
    expect(Array.from({ length: 101 }, (_, i) => `M${1900 + i}`).filter((id) => !seen.has(id))).toEqual([]);
  });

  it("stays in a busy Outlook second when the second listing repeats an id", async () => {
    const graphMessage = (n: number) => ({ id: `M${n}`, internetMessageId: `<m${n}@x.example>`, receivedDateTime: since, toRecipients: [] });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(input instanceof Request ? input.url : String(input));
      const onlyIds = /\$select=id(&|$)/.test(url);
      return Response.json({ value: onlyIds ? [graphMessage(0), graphMessage(0)] : [graphMessage(0), graphMessage(1)] });
    });
    const read = await mailReader("microsoft", "a").list(since, now, ["M0", "M1"]);
    expect(read.readUntil).toBe(since);
  });

  it("misses no Outlook email when deletions shift both listings of a busy second", async () => {
    // The one unread email sits on the page boundary: one deletion during the first listing shifts it out of view.
    const read = Array.from({ length: 2001 }, (_, i) => `M${i}`).filter((id) => id !== "M1000");
    const seen = await outlookSecondAfterDeletions(2001, read, [1, 1000]);
    expect(seen.has("M1000")).toBe(true);
  });

  it("reads a Gmail second with more emails than one run reads across runs, missing none", async () => {
    const count = 2 * MESSAGES_PER_RUN + 50;
    const start = Date.parse(since);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
      if (url.startsWith(`${gmail}/messages?`)) return Response.json({ messages: Array.from({ length: count }, (_, i) => ({ id: `g${count - 1 - i}` })) });
      const one = url.match(/\/messages\/(g\d+)\?format=metadata/);
      if (one) return Response.json({ id: one[1], internalDate: String(start + 200), payload: { headers: [] } });
      throw new Error(`unexpected outbound fetch in a test: ${url}`);
    });
    const reader = mailReader("google", "a");
    const seen: string[] = [];
    let read = await reader.list(since, now);
    seen.push(...read.messages.map((m) => m.providerId));
    while (read.seen.length > 0) {
      read = await reader.list(read.readUntil, now, read.seen);
      seen.push(...read.messages.map((m) => m.providerId));
    }
    expect(new Set(seen).size).toBe(count);
    expect(Date.parse(read.readUntil)).toBeGreaterThan(start);
  });
});
