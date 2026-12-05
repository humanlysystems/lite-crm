import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type RouteRow, routeApprovedFor } from "../src/invoices/approvals";
import { DELIVERY_BACKSTOP_AFTER_MS, DELIVERY_STALE_AFTER_MS, failExpiredDeliveries, failStaleDeliveries } from "../src/jobs/invoice-reconciler";

// 0020 adds the queued mark the reconciler relies on. Deliveries already pending on a live install were queued by
// the code before it (in the same request), so they must count as queued: otherwise the first cron run would fail
// deliveries whose jobs are only waiting in a paused or backlogged queue, and those jobs would then skip.

const proofDb = (): D1Database => env.MIGRATION_PROOF_DB;
const migrationsBefore0020 = () => env.TEST_MIGRATIONS.filter((migration) => migration.name < "0020_");
const migrationsThrough0020 = () => env.TEST_MIGRATIONS.filter((migration) => migration.name < "0021_");

const SENT_AT = "2026-11-01T09:00:00.000Z";

function sentInvoice(db: D1Database, id: string, number: string, deliveryStatus: string | null): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO invoices (id, number, status, template_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor, delivery_status, sent_at, created_at, updated_at)
       VALUES (?, ?, 'sent', 'template-standard', 'AED', '2026-11-01', '2026-12-01', 10000, 500, 10500, ?, ?, ?, ?)`,
    )
    .bind(id, number, deliveryStatus, SENT_AT, SENT_AT, SENT_AT);
}

describe("0020 on a populated database", () => {
  it("treats deliveries already pending as queued, so the reconciler never times them out", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsBefore0020());
    await db.batch([sentInvoice(db, "inv-pending", "INV-0001", "pending"), sentInvoice(db, "inv-failed", "INV-0002", "failed"), sentInvoice(db, "inv-sent", "INV-0003", "sent")]);

    const upgradedFrom = Date.now();
    await applyD1Migrations(db, migrationsThrough0020());

    // The window starts at the upgrade, not at sent_at: before 0020 Email again left sent_at and updated_at alone, so
    // a delivery resent just before upgrading would otherwise look weeks old and the backstop would fail it.
    const pending = await db.prepare("SELECT delivery_queued_at, delivery_pending_since FROM invoices WHERE id = 'inv-pending'").first<{ delivery_queued_at: string; delivery_pending_since: string }>();
    const upgradedAt = pending!.delivery_pending_since;
    expect(pending!.delivery_queued_at).toBe(upgradedAt);
    expect(upgradedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(upgradedAt)).toBeGreaterThanOrEqual(upgradedFrom - 1000);
    const marks = await db.prepare("SELECT id, delivery_queued_at, delivery_pending_since FROM invoices ORDER BY id").all();
    expect(marks.results).toEqual([
      { id: "inv-failed", delivery_queued_at: null, delivery_pending_since: null },
      { id: "inv-pending", delivery_queued_at: upgradedAt, delivery_pending_since: upgradedAt },
      { id: "inv-sent", delivery_queued_at: null, delivery_pending_since: null },
    ]);

    // Even with sent_at weeks back, the first cron runs leave it alone, and long past the 30-minute window the queued
    // job is still left to deliver (or to the dead-letter handler if it dies).
    expect(await failExpiredDeliveries(db, new Date(Date.parse(upgradedAt) + 60_000))).toBe(0);
    const muchLater = new Date(Date.parse(upgradedAt) + DELIVERY_STALE_AFTER_MS * 100);
    expect(await failStaleDeliveries(db, muchLater)).toBe(0);
    expect(await failExpiredDeliveries(db, muchLater)).toBe(0);
    expect(await db.prepare("SELECT delivery_status FROM invoices WHERE id = 'inv-pending'").first()).toEqual({ delivery_status: "pending" });

    // Past the queue's message retention no job can still be waiting (one may never have reached the queue, or
    // carries a link rotated before the upgrade): the backstop fails it, so Email again shows.
    const pastRetention = new Date(Date.parse(upgradedAt) + DELIVERY_BACKSTOP_AFTER_MS + 60_000);
    expect(await failExpiredDeliveries(db, pastRetention)).toBe(1);
    expect(await db.prepare("SELECT delivery_status, delivery_claim_id FROM invoices WHERE id = 'inv-pending'").first()).toEqual({ delivery_status: "failed", delivery_claim_id: null });
  });
});

describe("0020 while the previous Worker is still serving", () => {
  it("gives route rows inserted without route_version the invoice's version, so the route still counts", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    const now = new Date().toISOString();
    // As the previous Worker's submitForApproval leaves it: the invoice moved to awaiting_approval at version 3, then
    // its route rows inserted without route_version (the column did not exist for that code).
    await db
      .prepare(
        `INSERT INTO invoices (id, status, template_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor, version, created_at, updated_at)
         VALUES ('inv-window', 'awaiting_approval', 'template-standard', 'AED', '2026-11-01', '2026-12-01', 10000, 500, 10500, 3, ?, ?)`,
      )
      .bind(now, now)
      .run();
    await db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES ('rr-window', 'invoice', 'inv-window', 1, 'approve', NULL, ?)").bind(now).run();
    // A document route is not an invoice's: left as it was inserted.
    await db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES ('rr-document', 'document', 'inv-window', 1, 'sign', ?)").bind(now).run();
    // The current code sets route_version itself; the trigger leaves that value alone.
    await db
      .prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at, route_version) VALUES ('rr-explicit', 'invoice', 'inv-window', 2, 'approve', NULL, ?, 7)")
      .bind(now)
      .run();

    const rows = await db.prepare("SELECT id, route_version FROM route_recipients WHERE subject_id = 'inv-window' ORDER BY id").all<{ id: string; route_version: number | null }>();
    expect(rows.results).toEqual([
      { id: "rr-document", route_version: null },
      { id: "rr-explicit", route_version: 7 },
      { id: "rr-window", route_version: 3 },
    ]);

    // Once approved, the window's route is recognised as the invoice's completed route.
    await db.prepare("UPDATE route_recipients SET status = 'approved', acted_at = ? WHERE id = 'rr-window'").bind(now).run();
    const route = await db
      .prepare("SELECT id, step, role, user_id, status, acted_by, note, acted_at, created_at, route_version FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = 'inv-window' AND id = 'rr-window'")
      .all<RouteRow>();
    expect(routeApprovedFor(route.results, 3)).toBe(true);
  });

  it("starts the delivery window when the previous Worker sends or emails again without writing it", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    await db.batch([sentInvoice(db, "inv-roll-old", "INV-0101", "failed"), sentInvoice(db, "inv-roll-new", "INV-0102", "failed")]);
    const before = Date.now();

    // The previous Worker's Email again: a new link and 'pending', with no delivery_pending_since.
    await db.prepare("UPDATE invoices SET view_token_hash = 'old-worker-hash', delivery_status = 'pending', delivery_error = '' WHERE id = 'inv-roll-old'").run();
    const old = await db.prepare("SELECT delivery_pending_since, delivery_queued_at FROM invoices WHERE id = 'inv-roll-old'").first<{ delivery_pending_since: string; delivery_queued_at: string }>();
    expect(Date.parse(old!.delivery_pending_since)).toBeGreaterThanOrEqual(before - 1000);
    expect(old!.delivery_queued_at).toBe(old!.delivery_pending_since);
    // Queued at the rollout: neither repair fails it straight away.
    expect(await failStaleDeliveries(db, new Date(Date.parse(old!.delivery_pending_since) + DELIVERY_STALE_AFTER_MS * 2))).toBe(0);

    // Turning the link off (view_token_hash NULL) leaves the window alone: no replacement job exists, so the
    // reconciler must still be able to fail it and show Email again.
    const window = old!.delivery_pending_since;
    await db.prepare("UPDATE invoices SET view_token_hash = NULL, delivery_queued_at = NULL WHERE id = 'inv-roll-old'").run();
    expect(await db.prepare("SELECT delivery_pending_since, delivery_queued_at FROM invoices WHERE id = 'inv-roll-old'").first()).toEqual({ delivery_pending_since: window, delivery_queued_at: null });

    // The current code writes its own window in the same UPDATE; the trigger leaves it as written.
    const mine = "2026-12-05T10:00:00.000Z";
    await db
      .prepare("UPDATE invoices SET view_token_hash = 'new-worker-hash', delivery_status = 'pending', delivery_pending_since = ?, delivery_queued_at = NULL WHERE id = 'inv-roll-new'")
      .bind(mine)
      .run();
    expect(await db.prepare("SELECT delivery_pending_since, delivery_queued_at FROM invoices WHERE id = 'inv-roll-new'").first()).toEqual({ delivery_pending_since: mine, delivery_queued_at: null });
  });
});
