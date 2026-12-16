import { afterEach, describe, expect, it } from "vitest";
import { json, seedUser, sessionAs } from "./helpers";
import { newInvoice, now, wonDeal } from "./invoice-fixtures";

// The Approvals page under "Sales see only own records": Team and Done follow the record each item belongs to,
// what waits for me always shows, and Done keeps the newest steps when there are more than it lists.

type Session = Awaited<ReturnType<typeof sessionAs>>;
interface ApprovalList {
  mine: { id: string; stepLabel: string }[];
  others: { id: string; stepLabel: string }[];
  documents: { mine: { id: string; stepLabel: string }[]; others: { id: string; stepLabel: string }[] };
  done: { id: string; kind: string; actedAt: string }[];
}

async function ownRecordsOnly(env: Env, on: boolean) {
  if (on) await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?)").bind(now()).run();
  else await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
}

afterEach(async () => {
  const { env } = await sessionAs("viewer");
  await ownRecordsOnly(env, false);
});

async function approverOfBoth(env: Env, userId: string) {
  await env.DB.prepare("UPDATE users SET can_approve_invoices = 1, can_approve_documents = 1 WHERE id = ?").bind(userId).run();
}

/** An invoice on a deal of `ownerId`, waiting at step 1 for `waitingFor` (null: any approver). */
async function waitingInvoice(s: Session, ownerId: string, waitingFor: string | null) {
  const { dealId } = await wonDeal(s.env, ownerId);
  const admin = await sessionAs("admin");
  const inv = await newInvoice(s.env, admin.cookie, dealId);
  const at = now();
  await s.env.DB.batch([
    s.env.DB.prepare("UPDATE invoices SET status = 'awaiting_approval', submitted_by = ? WHERE id = ?").bind(admin.user.id, inv.id),
    s.env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, 'invoice', ?, 1, 'approve', ?, ?)").bind(
      crypto.randomUUID(),
      inv.id,
      waitingFor,
      at,
    ),
  ]);
  return inv.id;
}

/** A sent document about a lead of `ownerId`, waiting at step 1 for `waitingFor`. */
async function waitingDocument(env: Env, ownerId: string, waitingFor: string | null, senderId: string) {
  const leadId = `lead-${crypto.randomUUID()}`;
  const docId = `doc-${crypto.randomUUID()}`;
  const at = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO leads (id, name, owner_id, created_at, updated_at) VALUES (?, 'Lead person', ?, ?, ?)").bind(leadId, ownerId, at, at),
    env.DB.prepare(
      "INSERT INTO documents (id, subject_type, subject_id, title, status, body_markdown, sender_id, sent_at, created_at, updated_at) VALUES (?, 'lead', ?, 'NDA', 'sent', 'Text', ?, ?, ?, ?)",
    ).bind(docId, leadId, senderId, at, at, at),
    env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, 'document', ?, 1, 'approve', ?, ?)").bind(
      crypto.randomUUID(),
      docId,
      waitingFor,
      at,
    ),
  ]);
  return docId;
}

/** A finished approve step on an invoice or document, acted on `actedAt`, from an earlier round. */
async function doneStep(env: Env, kind: "invoice" | "document", subjectId: string, actedBy: string, actedAt: string) {
  await env.DB.prepare(
    "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, acted_by, acted_at, created_at) VALUES (?, ?, ?, 1, 'approve', ?, 'approved', ?, ?, '2000-01-01T00:00:00.000Z')",
  )
    .bind(crypto.randomUUID(), kind, subjectId, actedBy, actedBy, actedAt)
    .run();
}

describe("the Approvals list", () => {
  it("shows a limited rep only the Team and Done items on records they can see, but always what waits for them", async () => {
    const rep = await sessionAs("sales", { name: "Rita Rep" });
    await approverOfBoth(rep.env, rep.user.id);
    const otherRep = await seedUser(rep.env, { role: "sales", name: "Otto Other" });
    const manager = await seedUser(rep.env, { role: "manager", name: "Mona Manager" });
    await approverOfBoth(rep.env, manager.id);

    const ownTeamInvoice = await waitingInvoice(rep, rep.user.id, manager.id);
    const hiddenTeamInvoice = await waitingInvoice(rep, otherRep.id, manager.id);
    const hiddenButMineInvoice = await waitingInvoice(rep, otherRep.id, rep.user.id);
    const ownTeamDocument = await waitingDocument(rep.env, rep.user.id, manager.id, manager.id);
    const hiddenTeamDocument = await waitingDocument(rep.env, otherRep.id, manager.id, manager.id);
    const hiddenButMineDocument = await waitingDocument(rep.env, otherRep.id, rep.user.id, manager.id);
    const ownDone = await waitingDocument(rep.env, rep.user.id, null, manager.id);
    const hiddenDone = await waitingDocument(rep.env, otherRep.id, null, manager.id);
    await doneStep(rep.env, "document", ownDone, manager.id, now());
    await doneStep(rep.env, "document", hiddenDone, manager.id, now());
    await doneStep(rep.env, "invoice", ownTeamInvoice, manager.id, now());
    await doneStep(rep.env, "invoice", hiddenTeamInvoice, manager.id, now());

    // With the setting off, everything shows.
    const all = (await json<ApprovalList>(rep.env, rep.cookie, "GET", "/api/approvals")).body;
    expect(all.others.map((i) => i.id)).toEqual(expect.arrayContaining([ownTeamInvoice, hiddenTeamInvoice]));
    expect(all.done.map((d) => d.id)).toEqual(expect.arrayContaining([ownDone, hiddenDone, ownTeamInvoice, hiddenTeamInvoice]));

    await ownRecordsOnly(rep.env, true);
    const scoped = (await json<ApprovalList>(rep.env, rep.cookie, "GET", "/api/approvals")).body;
    expect(scoped.others.map((i) => i.id)).toContain(ownTeamInvoice);
    expect(scoped.others.map((i) => i.id)).not.toContain(hiddenTeamInvoice);
    expect(scoped.others.find((i) => i.id === ownTeamInvoice)?.stepLabel).toBe("Waiting for Mona Manager");
    expect(scoped.mine.map((i) => i.id)).toContain(hiddenButMineInvoice);
    expect(scoped.documents.others.map((i) => i.id)).toContain(ownTeamDocument);
    expect(scoped.documents.others.map((i) => i.id)).not.toContain(hiddenTeamDocument);
    expect(scoped.documents.mine.map((i) => i.id)).toContain(hiddenButMineDocument);
    const doneIds = scoped.done.map((d) => d.id);
    expect(doneIds).toEqual(expect.arrayContaining([ownDone, ownTeamInvoice]));
    expect(doneIds).not.toContain(hiddenDone);
    expect(doneIds).not.toContain(hiddenTeamInvoice);
  });

  it("Done keeps the newest steps when there are more than it lists, oldest first", async () => {
    const admin = await sessionAs("admin");
    await approverOfBoth(admin.env, admin.user.id);
    const approver = await seedUser(admin.env, { role: "manager", name: "Mona Manager" });
    // Newer than any step the other tests in this file wrote, so these are the newest 205 there are.
    const start = Date.now() + 60_000;
    const docId = await waitingDocument(admin.env, admin.user.id, null, approver.id);
    // 205 steps a minute apart: the oldest five must drop out, not the newest.
    const statements = Array.from({ length: 205 }, (_, i) => {
      const at = new Date(start + i * 60_000).toISOString();
      return admin.env.DB.prepare(
        "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, acted_by, acted_at, created_at) VALUES (?, 'document', ?, 1, 'approve', ?, 'approved', ?, ?, ?)",
      ).bind(`done-${String(i).padStart(3, "0")}`, docId, approver.id, approver.id, at, at);
    });
    await admin.env.DB.batch(statements);
    const done = (await json<ApprovalList>(admin.env, admin.cookie, "GET", "/api/approvals")).body.done.filter((d) => d.kind === "document");
    expect(done).toHaveLength(200);
    expect(done[0]!.actedAt).toBe(new Date(start + 5 * 60_000).toISOString());
    expect(done.at(-1)!.actedAt).toBe(new Date(start + 204 * 60_000).toISOString());
  });
  it("applies the owner scope before the list limit, so hidden records can't crowd out visible ones", async () => {
    const rep = await sessionAs("sales", { name: "Rita Rep" });
    await approverOfBoth(rep.env, rep.user.id);
    const otherRep = await seedUser(rep.env, { role: "sales", name: "Otto Other" });
    const manager = await seedUser(rep.env, { role: "manager", name: "Mona Manager" });
    const db = rep.env.DB;
    const HIDDEN = 205;
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

    // Team: 205 older items on another rep's records, waiting for the manager, then one newer on the rep's own.
    const hiddenInvoice = await waitingInvoice(rep, otherRep.id, manager.id);
    const columns = (await db.prepare("SELECT name FROM pragma_table_info('invoices')").all<{ name: string }>()).results.map((c) => c.name);
    const copyStatements = Array.from({ length: HIDDEN }, (_, i) => {
      const id = `hidden-inv-${i}`;
      const values = columns.map((c) => (c === "id" ? "?1" : c === "updated_at" ? "?2" : c));
      return [
        db.prepare(`INSERT INTO invoices (${columns.join(", ")}) SELECT ${values.join(", ")} FROM invoices WHERE id = ?3`).bind(id, minutesAgo(1000 + i), hiddenInvoice),
        db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, 'invoice', ?, 1, 'approve', ?, ?)").bind(
          `rr-${id}`,
          id,
          manager.id,
          minutesAgo(1000 + i),
        ),
      ];
    }).flat();
    await db.batch(copyStatements);
    const leadId = `lead-hidden-${crypto.randomUUID()}`;
    await db.prepare("INSERT INTO leads (id, name, owner_id, created_at, updated_at) VALUES (?, 'Hidden lead', ?, ?, ?)").bind(leadId, otherRep.id, now(), now()).run();
    await db.batch(
      Array.from({ length: HIDDEN }, (_, i) => {
        const id = `hidden-doc-${i}`;
        const at = minutesAgo(1000 + i);
        return [
          db.prepare(
            "INSERT INTO documents (id, subject_type, subject_id, title, status, body_markdown, sender_id, sent_at, created_at, updated_at) VALUES (?, 'lead', ?, 'NDA', 'sent', 'Text', ?, ?, ?, ?)",
          ).bind(id, leadId, manager.id, at, at, at),
          db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, 'document', ?, 1, 'approve', ?, ?)").bind(`rr-${id}`, id, manager.id, at),
        ];
      }).flat(),
    );
    const visibleInvoice = await waitingInvoice(rep, rep.user.id, manager.id);
    const visibleDocument = await waitingDocument(rep.env, rep.user.id, manager.id, manager.id);

    // Done: one older step on the rep's record, then 205 newer on another rep's.
    const doneVisible = await waitingDocument(rep.env, rep.user.id, null, manager.id);
    await doneStep(rep.env, "document", doneVisible, manager.id, minutesAgo(500));
    await doneStep(rep.env, "invoice", visibleInvoice, manager.id, minutesAgo(500));
    await db.batch(
      Array.from({ length: HIDDEN }, (_, i) => [
        db.prepare(
          "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, acted_by, acted_at, created_at) VALUES (?, 'document', 'hidden-doc-0', 1, 'approve', ?, 'approved', ?, ?, '2000-01-01T00:00:00.000Z')",
        ).bind(`done-hidden-doc-${i}`, manager.id, manager.id, minutesAgo(400 - i)),
        db.prepare(
          "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, acted_by, acted_at, created_at) VALUES (?, 'invoice', ?, 1, 'approve', ?, 'approved', ?, ?, '2000-01-01T00:00:00.000Z')",
        ).bind(`done-hidden-inv-${i}`, hiddenInvoice, manager.id, manager.id, minutesAgo(400 - i)),
      ]).flat(),
    );

    await ownRecordsOnly(rep.env, true);
    const scoped = (await json<ApprovalList>(rep.env, rep.cookie, "GET", "/api/approvals")).body;
    expect(scoped.others.map((i) => i.id)).toContain(visibleInvoice);
    expect(scoped.others.map((i) => i.id)).not.toContain(hiddenInvoice);
    expect(scoped.documents.others.map((i) => i.id)).toContain(visibleDocument);
    expect(scoped.documents.others.map((i) => i.id).filter((id) => id.startsWith("hidden-doc-"))).toEqual([]);
    const doneIds = scoped.done.map((d) => d.id);
    expect(doneIds).toEqual(expect.arrayContaining([doneVisible, visibleInvoice]));
    expect(doneIds).not.toContain(hiddenInvoice);
    expect(doneIds).not.toContain("hidden-doc-0");
  });
});

/** Copies of a waiting item that wait at step 1 for `firstApprover` and only then at step 2 for `laterApprover`. */
async function cloneWaitingOnLaterStep(env: Env, table: "invoices" | "documents", templateId: string, count: number, firstApprover: string, laterApprover: string, at: string) {
  const { results: columns } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  const copied = columns.map((col) => col.name).filter((name) => !["id", "updated_at", "sent_at"].includes(name));
  const timeColumns = table === "invoices" ? ["updated_at"] : ["updated_at", "sent_at"];
  const subjectType = table === "invoices" ? "invoice" : "document";
  const statements: D1PreparedStatement[] = [];
  for (let n = 0; n < count; n++) {
    const id = `${subjectType}-old-${crypto.randomUUID()}`;
    statements.push(
      env.DB.prepare(`INSERT INTO ${table} (id, ${timeColumns.join(", ")}, ${copied.join(", ")}) SELECT ?, ${timeColumns.map(() => "?").join(", ")}, ${copied.join(", ")} FROM ${table} WHERE id = ?`).bind(
        id,
        ...timeColumns.map(() => at),
        templateId,
      ),
      env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, ?, ?, 1, 'approve', ?, ?)").bind(crypto.randomUUID(), subjectType, id, firstApprover, at),
      env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES (?, ?, ?, 2, 'approve', ?, ?)").bind(crypto.randomUUID(), subjectType, id, laterApprover, at),
    );
  }
  await env.DB.batch(statements);
}

describe("the Approvals list with more items than it lists", () => {
  // Storage is shared across this file: the bulk copies would crowd the next test's list, so they go after each.
  afterEach(async () => {
    const { env } = await sessionAs("viewer");
    await env.DB.batch([
      env.DB.prepare("DELETE FROM route_recipients WHERE subject_id LIKE 'invoice-old-%' OR subject_id LIKE 'document-old-%'"),
      env.DB.prepare("DELETE FROM invoices WHERE id LIKE 'invoice-old-%'"),
      env.DB.prepare("DELETE FROM documents WHERE id LIKE 'document-old-%'"),
    ]);
  });

  it("a limited rep still sees a newer item waiting for them behind 200+ older ones where they're on a later step", async () => {
    const rep = await sessionAs("sales", { name: "Lara Later" });
    await approverOfBoth(rep.env, rep.user.id);
    const otherRep = await seedUser(rep.env, { role: "sales", name: "Olga Other" });
    const manager = await seedUser(rep.env, { role: "manager", name: "Max Manager" });
    await approverOfBoth(rep.env, manager.id);
    const older = "2001-01-01T00:00:00.000Z";

    // Old items on the other rep's records: step 1 waits for the manager, the rep only comes at step 2.
    const invoiceTemplate = await waitingInvoice(rep, otherRep.id, manager.id);
    const documentTemplate = await waitingDocument(rep.env, otherRep.id, manager.id, manager.id);
    await cloneWaitingOnLaterStep(rep.env, "invoices", invoiceTemplate, 201, manager.id, rep.user.id, older);
    await cloneWaitingOnLaterStep(rep.env, "documents", documentTemplate, 201, manager.id, rep.user.id, older);
    // The newer items, also on the other rep's records, wait for the rep right now.
    const newerInvoice = await waitingInvoice(rep, otherRep.id, rep.user.id);
    const newerDocument = await waitingDocument(rep.env, otherRep.id, rep.user.id, manager.id);

    await ownRecordsOnly(rep.env, true);
    const list = (await json<ApprovalList>(rep.env, rep.cookie, "GET", "/api/approvals")).body;
    expect(list.mine.map((i) => i.id)).toContain(newerInvoice);
    expect(list.documents.mine.map((i) => i.id)).toContain(newerDocument);
    // The old ones aren't the rep's yet and their records are hidden: neither list shows them.
    expect([...list.mine, ...list.others].some((i) => i.id.startsWith("invoice-old-"))).toBe(false);
    expect([...list.documents.mine, ...list.documents.others].some((i) => i.id.startsWith("document-old-"))).toBe(false);
  });


  it("a limited approver opens what waits for them by name, and isn't shown an open step on a record hidden from them", async () => {
    const rep = await sessionAs("sales", { name: "Nia Named" });
    await approverOfBoth(rep.env, rep.user.id);
    const otherRep = await seedUser(rep.env, { role: "sales", name: "Oren Other" });
    const manager = await seedUser(rep.env, { role: "manager", name: "Mel Manager" });
    const namedInvoice = await waitingInvoice(rep, otherRep.id, rep.user.id);
    const anyInvoice = await waitingInvoice(rep, otherRep.id, null);
    const namedDocument = await waitingDocument(rep.env, otherRep.id, rep.user.id, manager.id);
    const anyDocument = await waitingDocument(rep.env, otherRep.id, null, manager.id);

    await ownRecordsOnly(rep.env, true);
    const list = (await json<ApprovalList>(rep.env, rep.cookie, "GET", "/api/approvals")).body;
    expect(list.mine.map((i) => i.id)).toContain(namedInvoice);
    expect([...list.mine, ...list.others].map((i) => i.id)).not.toContain(anyInvoice);
    expect(list.documents.mine.map((i) => i.id)).toContain(namedDocument);
    expect([...list.documents.mine, ...list.documents.others].map((i) => i.id)).not.toContain(anyDocument);

    expect((await json(rep.env, rep.cookie, "GET", `/api/invoices/${namedInvoice}`)).status).toBe(200);
    expect((await json(rep.env, rep.cookie, "GET", `/api/invoices/${anyInvoice}`)).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "GET", `/api/documents/${namedDocument}`)).status).toBe(200);
    expect((await json(rep.env, rep.cookie, "GET", `/api/documents/${anyDocument}`)).status).toBe(404);
    // The exception covers reading and deciding, nothing else.
    expect((await json(rep.env, rep.cookie, "POST", `/api/invoices/${namedInvoice}/withdraw`)).status).toBe(404);
  });

});
