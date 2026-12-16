import { describe, expect, it } from "vitest";
import { readBackupFile } from "../src/backups/create";
import { KEPT_AS_NOW, backedUpTables } from "../src/backups/tables";
import { runScheduledBackups } from "../src/backups/schedule";
import { finish } from "../src/backups/restore";
import { handleJobs, type Job } from "../src/jobs/queue";
import { ageSessions, call, json, seedUser, sessionAs, signIn } from "./helpers";

type Session = Awaited<ReturnType<typeof sessionAs>>;
type Err = { error: { code: string; message: string } };
interface Listed {
  backups: { id: string; kind: string; status: string; createdAt: string; byName: string | null; sizeBytes: number | null; records: number | null }[];
  keepDays: number;
  busy: boolean;
  lastRestore: { status: string; detail: { records?: number; unassigned?: number; keptLeads?: number; erasedAgain?: number; error?: string } } | null;
}

async function runJob(s: Session, job: Job) {
  await handleJobs(
    { queue: "lite-crm-jobs", messages: [{ id: "m", body: job, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>,
    s.env,
  );
}

/** Every job the session queued since the last call, run in order. */
async function runQueued(s: Session) {
  const queued = s.jobs.splice(0);
  for (const job of queued) await runJob(s, job);
}

async function backUpNow(s: Session): Promise<string> {
  const res = await json<{ id: string }>(s.env, s.cookie, "POST", "/api/backups");
  expect(res.status).toBe(202);
  await runQueued(s);
  return res.body.id;
}

const list = (s: Session) => json<Listed>(s.env, s.cookie, "GET", "/api/backups");
const restore = (s: Session, id: string, confirm = "restore") => json<{ id: string } & Err>(s.env, s.cookie, "POST", `/api/backups/${id}/restore`, { confirm });
/** Lead names, leaving out the one the first test made: every test in this file shares one database. */
const leadNames = async (s: Session) =>
  (await s.env.DB.prepare("SELECT name FROM leads WHERE name != 'Quinn Park' ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);

async function lead(s: Session, body: Record<string, unknown>): Promise<string> {
  const res = await json<{ lead: { id: string } }>(s.env, s.cookie, "POST", "/api/leads", body);
  expect(res.status).toBe(201);
  return res.body.lead.id;
}

describe("backups", () => {
  it("backs up on request, lists it and downloads the file, without sessions", async () => {
    const admin = await sessionAs("admin", { name: "Dana Reyes" });
    await lead(admin, { name: "Quinn Park" });
    const id = await backUpNow(admin);

    const listed = await list(admin);
    const row = listed.body.backups.find((b) => b.id === id)!;
    expect(row).toMatchObject({ kind: "manual", status: "done", byName: "Dana Reyes" });
    expect(row.records).toBeGreaterThan(0);
    expect(row.sizeBytes).toBeGreaterThan(0);
    expect(listed.body.keepDays).toBe(30);

    const download = await call(admin.env, "GET", `/api/backups/${id}/download`, { cookie: admin.cookie });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toMatch(/^attachment; filename="lite-crm-\d{4}-\d{2}-\d{2}-\d{4}\.json\.gz"$/);
    await download.arrayBuffer();

    const file = await readBackupFile(admin.env.FILES, `backups/${id}.json.gz`);
    // The newest migration, whichever it is now.
    expect(file?.dbVersion).toMatch(/^\d{4}_\w+\.sql$/);
    expect(file?.tables.leads?.rows.length).toBe(1);
    expect(file?.tables.users).toBeDefined();
    expect(file?.tables.sessions).toBeUndefined();
    expect(file?.tables.login_tokens).toBeUndefined();

    const audit = await admin.env.DB.prepare("SELECT action FROM audit_log WHERE object_id = ? ORDER BY at").bind(id).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(["backup.started", "backup.downloaded"]);
  });

  it("is for Admins; the restore status is for everyone", async () => {
    const admin = await sessionAs("admin");
    const manager = await seedUser(admin.env, { role: "manager" });
    const cookie = await signIn(admin.env, admin.sent, manager.email);
    expect((await json(admin.env, cookie, "GET", "/api/backups")).status).toBe(403);
    expect((await json(admin.env, cookie, "POST", "/api/backups")).status).toBe(403);
    expect(await json(admin.env, cookie, "GET", "/api/backups/status")).toEqual({ status: 200, body: { restoring: null, timeZone: "UTC" } });
    expect((await json(admin.env, "", "GET", "/api/backups/status")).status).toBe(401);
  });

  it("runs one at a time", async () => {
    const admin = await sessionAs("admin");
    expect((await json(admin.env, admin.cookie, "POST", "/api/backups")).status).toBe(202);
    const second = await json<Err>(admin.env, admin.cookie, "POST", "/api/backups");
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("busy");
    await runQueued(admin);
    expect((await json(admin.env, admin.cookie, "POST", "/api/backups")).status).toBe(202);
    await runQueued(admin);
  });

  it("makes one nightly backup at 3 AM in the workspace's time zone and deletes expired ones", async () => {
    const admin = await sessionAs("admin");
    await admin.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('time_zone', 'America/New_York', '2026-01-01T00:00:00Z')").run();
    // 08:05 UTC is 3:05 AM in New York in December.
    expect((await runScheduledBackups(admin.env, new Date("2026-12-15T03:05:00Z"))).made).toBe(false);
    expect((await runScheduledBackups(admin.env, new Date("2026-12-15T08:05:00Z"))).made).toBe(true);
    expect((await runScheduledBackups(admin.env, new Date("2026-12-15T08:20:00Z"))).made).toBe(false);
    // A failed one doesn't count: the next run that night tries again.
    await admin.env.DB.prepare("UPDATE backups SET status = 'failed' WHERE kind = 'nightly'").run();
    expect((await runScheduledBackups(admin.env, new Date("2026-12-15T08:35:00Z"))).made).toBe(true);
    await admin.env.DB.prepare("DELETE FROM backups WHERE kind = 'nightly' AND status = 'failed'").run();
    const nightly = await admin.env.DB.prepare("SELECT id, r2_key, local_date FROM backups WHERE kind = 'nightly'").first<{ id: string; r2_key: string; local_date: string }>();
    expect(nightly?.local_date).toBe("2026-12-15");

    expect((await json(admin.env, admin.cookie, "PUT", "/api/backups/settings", { keepDays: 14 })).status).toBe(400);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/backups/settings", { keepDays: 7 })).status).toBe(200);
    const result = await runScheduledBackups(admin.env, new Date("2026-12-23T12:00:00Z"));
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(await admin.env.FILES.head(nightly!.r2_key)).toBeNull();
    expect(await admin.env.DB.prepare("SELECT id FROM backups WHERE id = ?").bind(nightly!.id).first()).toBeNull();
  });

  it("restores a backup, pausing changes, keeping people, arriving leads and erasures, and can be undone", async () => {
    const admin = await sessionAs("admin", { name: "Dana Reyes" });
    const sam = await seedUser(admin.env, { role: "sales", name: "Sam Ortiz" });
    const kept = await lead(admin, { name: "Avery Cole" });
    const samLead = await lead(admin, { name: "Morgan Lee", ownerId: sam.id });
    await lead(admin, { name: "Nora Hunt", email: "nora.hunt@riverbendauto.example" });
    const backupId = await backUpNow(admin);

    // After the backup: settings, a new lead, an edit, a person removed, and a privacy erasure.
    const setting = (key: string, value: string) =>
      admin.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value, new Date().toISOString()).run();
    await setting("company_name", "Acme After");
    await setting("session_idle_minutes", "15");
    await lead(admin, { name: "Brooks Hale" });
    const later = new Date(Date.now() + 1000).toISOString();
    await admin.env.DB.prepare("UPDATE leads SET name = 'Avery Cole-Smith', updated_at = ? WHERE id = ?").bind(later, kept).run();
    await admin.env.DB.prepare("UPDATE leads SET owner_id = ?, updated_at = ? WHERE id = ?").bind(admin.user.id, later, samLead).run();
    await admin.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(sam.id).run();
    const erase = await json(admin.env, admin.cookie, "POST", "/api/privacy/erase", { email: "nora.hunt@riverbendauto.example", confirm: "nora.hunt@riverbendauto.example" });
    expect(erase.status).toBe(200);

    const preview = await json<{ changed: number }>(admin.env, admin.cookie, "GET", `/api/backups/${backupId}/preview`);
    expect(preview.body.changed).toBeGreaterThanOrEqual(3);

    expect((await restore(admin, backupId, "yes")).status).toBe(400);
    const started = await restore(admin, backupId);
    expect(started.status).toBe(202);

    // Read-only until it finishes; signing in and reading go on, and leads still arrive.
    const blocked = await json<Err>(admin.env, admin.cookie, "POST", "/api/leads", { name: "Paused" });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe("restoring");
    expect((await json(admin.env, admin.cookie, "GET", "/api/leads")).status).toBe(200);
    expect((await json<{ restoring: { byName: string } }>(admin.env, admin.cookie, "GET", "/api/backups/status")).body.restoring.byName).toBe("Dana Reyes");
    expect((await restore(admin, backupId)).status).toBe(503);
    const arrivedAt = new Date(Date.now() + 1000).toISOString();
    await admin.env.DB.prepare("INSERT INTO leads (id, name, created_at, updated_at) VALUES ('arrived-1', 'Jordan Blake', ?, ?)").bind(arrivedAt, arrivedAt).run();

    // Other jobs wait while it runs: their writes would be undone.
    let waited = false;
    await handleJobs(
      { queue: "lite-crm-jobs", messages: [{ id: "n", body: { type: "notify.lead_assigned", leadId: kept, ownerId: admin.user.id }, attempts: 1, timestamp: new Date(), ack() {}, retry() { waited = true; } }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>,
      admin.env,
    );
    expect(waited).toBe(true);

    await runQueued(admin);

    expect(await leadNames(admin)).toEqual(["Avery Cole", "Jordan Blake", "Morgan Lee"]);
    // Ordinary settings go back; the rules about signing in stay as they are now.
    const value = (key: string) => admin.env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
    expect((await value("company_name"))?.value).not.toBe("Acme After");
    expect((await value("session_idle_minutes"))?.value).toBe("15");
    expect((await admin.env.DB.prepare("SELECT owner_id FROM leads WHERE id = ?").bind(samLead).first<{ owner_id: string | null }>())?.owner_id).toBeNull();
    expect(await admin.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(sam.id).first()).toBeNull();
    // Versions stay numbers, so the next edit's version check still works.
    expect((await admin.env.DB.prepare("SELECT typeof(version) AS t FROM leads WHERE id = ?").bind(kept).first<{ t: string }>())?.t).toBe("integer");
    // The session made before the backup still works, and the audit log kept its later entries.
    expect((await json(admin.env, admin.cookie, "POST", "/api/leads", { name: "After" })).status).toBe(201);
    expect(await admin.env.DB.prepare("SELECT 1 FROM audit_log WHERE action = 'privacy.erased'").first()).not.toBeNull();

    const listed = await list(admin);
    expect(listed.body.lastRestore).toMatchObject({ status: "done", detail: { unassigned: 1, keptLeads: 1, erasedAgain: 1 } });
    const before = listed.body.backups.find((b) => b.kind === "before_restore")!;
    expect(before).toMatchObject({ status: "done", byName: "Dana Reyes" });

    // Undo: restoring the copy made just before brings back what the restore replaced. "After" was made after that
    // copy, so it goes, as any change after a backup does.
    expect((await restore(admin, before.id)).status).toBe(202);
    await runQueued(admin);
    expect(await leadNames(admin)).toEqual(["Avery Cole-Smith", "Brooks Hale", "Jordan Blake", "Morgan Lee"]);
  });

  it("changes nothing when a restore can't finish, and ends the pause", async () => {
    const admin = await sessionAs("admin");
    const id = await backUpNow(admin);
    await lead(admin, { name: "Riley Moss" });
    await admin.env.FILES.delete(`backups/${id}.json.gz`);
    expect((await restore(admin, id)).status).toBe(202);
    await runQueued(admin).catch(() => undefined);
    expect(await leadNames(admin)).toContain("Riley Moss");
    expect((await list(admin)).body.lastRestore).toMatchObject({ status: "failed", detail: { error: "The restore didn't finish. Nothing changed." } });
    expect((await json(admin.env, admin.cookie, "POST", "/api/leads", { name: "Writable again" })).status).toBe(201);
  });

  it("brings an older backup up to date: columns it lacks take their defaults", async () => {
    const admin = await sessionAs("admin");
    const id = await backUpNow(admin);
    const file = (await readBackupFile(admin.env.FILES, `backups/${id}.json.gz`))!;
    const at = "2026-12-01T10:00:00.000Z";
    file.dbVersion = "0001_init.sql";
    file.tables.leads = { columns: ["id", "name", "created_at", "updated_at"], rows: [["old-1", "Casey Old", at, at]] };
    const bytes = await new Response(new Blob([JSON.stringify(file)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    await admin.env.FILES.put(`backups/${id}.json.gz`, bytes);
    expect((await restore(admin, id)).status).toBe(202);
    await runQueued(admin);
    const row = await admin.env.DB.prepare("SELECT name, status, custom_values FROM leads WHERE id = 'old-1'").first();
    expect(row).toEqual({ name: "Casey Old", status: "new", custom_values: "{}" });
  });

  // A table added later is restored from backups unless it is put in KEPT_AS_NOW or left out (src/backups/tables.ts).
  // This list makes that a decision: a new table fails here until someone chooses.
  it("restores exactly the tables chosen", async () => {
    const admin = await sessionAs("admin");
    const restored = (await backedUpTables(admin.env.DB)).map((t) => t.name).filter((name) => !KEPT_AS_NOW.has(name));
    expect(restored).toEqual([
      "activities", "bank_accounts", "business_profiles", "close_reasons", "companies", "contacts", "custom_fields", "deal_closures",
      "deal_contacts", "deal_costs", "deal_pocs", "deal_products", "deal_stage_history", "deal_team", "deals", "doc_events", "doc_template_versions",
      "doc_templates", "documents", "email_receipts", "email_templates", "forms", "invoice_lines", "invoice_templates", "invoices",
      "lead_files", "lead_team", "leads", "payment_links", "products", "route_recipients", "saved_views", "settings", "signer_codes", "sites", "stages",
      "synced_emails", "tax_ids", "tax_rates", "webhook_deliveries",
    ]);
  });

  it("erases again an address found only on a sent email, and answers no reads until it has", async () => {
    const admin = await sessionAs("admin");
    const address = "rowan.vale@harborline.example";
    const leadId = await lead(admin, { name: "Rowan Vale", email: "rowan.vale.old@harborline.example" });
    const at = new Date().toISOString();
    // The email went to an address the lead no longer has: a privacy request still finds it by sent_to.
    await admin.env.DB.prepare("INSERT INTO activities (id, type, subject, body, lead_id, sent_to, created_at, updated_at, created_by) VALUES ('sent-to-only', 'email', 'Hi', 'Hi', ?, ?, ?, ?, ?)")
      .bind(leadId, address, at, at, admin.user.id)
      .run();
    const backupId = await backUpNow(admin);
    expect((await json(admin.env, admin.cookie, "POST", "/api/privacy/erase", { email: address, confirm: address })).status).toBe(200);
    expect(await admin.env.DB.prepare("SELECT 1 FROM activities WHERE id = 'sent-to-only'").first()).toBeNull();

    expect((await restore(admin, backupId)).status).toBe(202);
    const restoreJob = admin.jobs.splice(0);
    // Data back, not yet erased again: records aren't read, the restore line and who's signed in still are.
    await admin.env.DB.prepare("UPDATE backup_restores SET status = 'restored', detail = json_set(detail, '$.backupCreatedAt', (SELECT created_at FROM backups WHERE id = ?)) WHERE status = 'running'").bind(backupId).run();
    const paused = await json<Err>(admin.env, admin.cookie, "GET", "/api/leads");
    expect(paused.status).toBe(503);
    expect(paused.body.error.code).toBe("restoring");
    expect((await json(admin.env, admin.cookie, "GET", "/api/backups/status")).status).toBe(200);
    expect((await json(admin.env, admin.cookie, "GET", "/api/me")).status).toBe(200);

    await admin.env.DB.prepare("INSERT INTO activities (id, type, subject, body, lead_id, sent_to, created_at, updated_at, created_by) VALUES ('sent-to-only', 'email', 'Hi', 'Hi', ?, ?, ?, ?, ?)")
      .bind(leadId, address, at, at, admin.user.id)
      .run();
    for (const job of restoreJob) await runJob(admin, job);
    expect(await admin.env.DB.prepare("SELECT 1 FROM activities WHERE id = 'sent-to-only'").first()).toBeNull();
    expect((await json(admin.env, admin.cookie, "GET", "/api/leads")).status).toBe(200);
  });

  it("stays paused past the usual window until people are erased again, and the cron finishes it", async () => {
    const admin = await sessionAs("admin");
    const address = "wren.hale@cobalt.example";
    const at = new Date().toISOString();
    await admin.env.DB.prepare("INSERT INTO webhooks (id, url, events, secret_encrypted, created_by, created_at, updated_at) VALUES ('rw-1', 'https://hooks.example/crm', '[\"lead.created\"]', 'x', ?, ?, ?)")
      .bind(admin.user.id, at, at)
      .run();
    const payload = JSON.stringify({ event: "lead.created", data: { email: address } });
    await admin.env.DB.prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, created_at, updated_at) VALUES ('rd-1', 'rw-1', 'e-1', 'lead.created', ?, ?, ?)").bind(payload, at, at).run();
    const backupId = await backUpNow(admin);
    expect((await json(admin.env, admin.cookie, "POST", "/api/privacy/erase", { email: address, confirm: address })).status).toBe(200);
    expect(await admin.env.DB.prepare("SELECT 1 FROM webhook_deliveries WHERE id = 'rd-1'").first()).toBeNull();

    expect((await restore(admin, backupId)).status).toBe(202);
    admin.jobs.splice(0);
    // Data back long ago, never erased again (its job gave up): still paused, and nothing marks it failed.
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    await admin.env.DB.prepare("UPDATE backup_restores SET status = 'restored', started_at = ?, detail = json_set(detail, '$.backupCreatedAt', (SELECT created_at FROM backups WHERE id = ?)) WHERE status = 'running'")
      .bind(old, backupId)
      .run();
    await admin.env.DB.prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, created_at, updated_at) VALUES ('rd-1', 'rw-1', 'e-1', 'lead.created', ?, ?, ?)").bind(payload, at, at).run();
    const status = async () => (await admin.env.DB.prepare("SELECT status FROM backup_restores WHERE backup_id = ?").bind(backupId).first<{ status: string }>())?.status;
    expect((await list(admin)).status).toBe(503);
    expect(await status()).toBe("restored");
    expect((await json<Err>(admin.env, admin.cookie, "GET", "/api/leads")).status).toBe(503);
    expect((await json<Err>(admin.env, admin.cookie, "POST", "/api/leads", { name: "Paused" })).status).toBe(503);

    await runScheduledBackups(admin.env);
    expect(await admin.env.DB.prepare("SELECT 1 FROM webhook_deliveries WHERE id = 'rd-1'").first()).toBeNull();
    expect(await status()).toBe("done");
    expect((await json(admin.env, admin.cookie, "GET", "/api/leads")).status).toBe(200);
  });

  it("changes nothing when the restore job runs after its window", async () => {
    const admin = await sessionAs("admin");
    const id = await backUpNow(admin);
    await lead(admin, { name: "Late Lane" });
    expect((await restore(admin, id)).status).toBe(202);
    await admin.env.DB.prepare("UPDATE backup_restores SET started_at = ? WHERE status = 'running'").bind(new Date(Date.now() - 11 * 60_000).toISOString()).run();
    await runQueued(admin);
    expect(await leadNames(admin)).toContain("Late Lane");
    expect((await admin.env.DB.prepare("SELECT status FROM backup_restores WHERE backup_id = ?").bind(id).first<{ status: string }>())?.status).toBe("failed");
  });

  it("keeps synced emails removed since the backup off the records", async () => {
    const admin = await sessionAs("admin");
    const rep = await sessionAs("sales");
    const leadId = await lead(admin, { name: "Sage Holt" });
    const at = new Date().toISOString();
    const insert = "INSERT INTO activities (id, type, subject, body, lead_id, source_ref, created_at, updated_at, created_by) VALUES (?, 'email', 'Hi', 'Hi', ?, ?, ?, ?, ?)";
    await admin.env.DB.batch([
      admin.env.DB.prepare(insert).bind("for-all", leadId, "sync:k-all:leads:x", at, at, admin.user.id),
      admin.env.DB.prepare(insert).bind("for-rep", leadId, "sync:k-rep:leads:x", at, at, rep.user.id),
      admin.env.DB.prepare(insert).bind("kept", leadId, "sync:k-kept:leads:x", at, at, rep.user.id),
      admin.env.DB.prepare("INSERT INTO synced_emails (message_key, mailbox_id, created_at) VALUES ('k-all', 'mb', ?)").bind(at),
    ]);
    const backupId = await backUpNow(admin);
    await admin.env.DB.batch([
      admin.env.DB.prepare("UPDATE synced_emails SET removed_at = ? WHERE message_key = 'k-all'").bind(at),
      admin.env.DB.prepare("INSERT INTO synced_email_removals (message_key, user_id, created_at) VALUES ('k-rep', ?, ?)").bind(rep.user.id, at),
      admin.env.DB.prepare("DELETE FROM activities WHERE id IN ('for-all', 'for-rep')"),
    ]);
    expect((await restore(admin, backupId)).status).toBe(202);
    await runQueued(admin);
    const left = await admin.env.DB.prepare("SELECT id FROM activities WHERE id IN ('for-all', 'for-rep', 'kept')").all<{ id: string }>();
    expect(left.results.map((r) => r.id)).toEqual(["kept"]);
    expect(await admin.env.DB.prepare("SELECT 1 FROM synced_emails WHERE message_key = 'k-all' AND removed_at IS NOT NULL").first()).not.toBeNull();
  });

  it("a late failure can't end a restore whose data is back but not yet erased again", async () => {
    const admin = await sessionAs("admin");
    await admin.env.DB.prepare("INSERT INTO backup_restores (id, backup_id, status, started_by, started_at) VALUES ('late', 'b-late', 'restored', ?, ?)").bind(admin.user.id, new Date().toISOString()).run();
    await finish(admin.env.DB, { id: "late", backup_id: "b-late", started_by: admin.user.id }, "failed", { error: "late" });
    const row = await admin.env.DB.prepare("SELECT status FROM backup_restores WHERE id = 'late'").first<{ status: string }>();
    await admin.env.DB.prepare("DELETE FROM backup_restores WHERE id = 'late'").run();
    expect(row?.status).toBe("restored");
    expect(await admin.env.DB.prepare("SELECT 1 FROM audit_log WHERE action = 'backup.restore_failed' AND object_id = 'b-late'").first()).toBeNull();
  });

  it("needs a recent sign-in to download", async () => {
    const admin = await sessionAs("admin");
    const id = await backUpNow(admin);
    await ageSessions(admin.env, admin.user.id);
    const res = await json<Err>(admin.env, admin.cookie, "GET", `/api/backups/${id}/download`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("reauth_required");
  });

  it("needs a recent sign-in to restore", async () => {
    const admin = await sessionAs("admin");
    const id = await backUpNow(admin);
    await ageSessions(admin.env, admin.user.id);
    const res = await restore(admin, id);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("reauth_required");
  });
});
