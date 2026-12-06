import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type RouteRow, adoptRolloutRouteRows, routeApprovedFor } from "../src/invoices/approvals";
import {
  DELIVERY_BACKSTOP_AFTER_MS,
  DELIVERY_STALE_AFTER_MS,
  adoptRolloutDeliveries,
  failExpiredDeliveries,
  failStaleDeliveries,
} from "../src/jobs/invoice-reconciler";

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
      `INSERT INTO invoices (id, number, status, template_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor, delivery_status, view_token_hash, sent_at, created_at, updated_at)
       VALUES (?, ?, 'sent', 'template-standard', 'AED', '2026-11-01', '2026-12-01', 10000, 500, 10500, ?, ?, ?, ?, ?)`,
    )
    .bind(id, number, deliveryStatus, `hash-${id}`, SENT_AT, SENT_AT, SENT_AT);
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

    // Each pending delivery owns its current link, so the reconciler's rollout fix-up leaves it alone.
    const owners = await db.prepare("SELECT id, delivery_pending_for FROM invoices ORDER BY id").all();
    expect(owners.results).toEqual([
      { id: "inv-failed", delivery_pending_for: null },
      { id: "inv-pending", delivery_pending_for: "hash-inv-pending" },
      { id: "inv-sent", delivery_pending_for: null },
    ]);
    expect(await adoptRolloutDeliveries(db, new Date(Date.parse(upgradedAt) + 60_000))).toBe(0);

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


// D1 reports a statement's meta.changes including rows written by triggers, and the previous Worker requires exactly
// 1 from its writes, so 0020 adds no triggers. These tests write what the previous Worker writes while 0020 is
// already applied (its SQL, from before 0020), check that it still sees exactly one row changed, then run the
// fix-ups that adopt its rows.

function draftInvoice(db: D1Database, id: string, status: string, version: number): D1PreparedStatement {
  const at = new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO invoices (id, status, template_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor, version, created_at, updated_at)
       VALUES (?, ?, 'template-standard', 'AED', '2026-11-01', '2026-12-01', 10000, 500, 10500, ?, ?, ?)`,
    )
    .bind(id, status, version, at, at);
}

async function deliveryState(db: D1Database, id: string) {
  return db
    .prepare("SELECT delivery_status, view_token_hash, delivery_pending_since, delivery_queued_at, delivery_pending_for, delivery_claim_id, delivery_claimed_at FROM invoices WHERE id = ?")
    .bind(id)
    .first<Record<string, string | null>>();
}

describe("0020 while the previous Worker is still serving", () => {
  it("lets the previous Worker's Send number an invoice with exactly one row changed, then starts its delivery window", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    const now = new Date().toISOString();
    await db.batch([
      draftInvoice(db, "inv-old-send", "draft", 1),
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('invoice_counter_rollout', '7', ?)").bind(now),
    ]);

    // The previous Worker's numbering batch (src/invoices/send.ts before 0020): it treats anything but exactly one
    // changed row from the invoice UPDATE as a refused Send, and the counter UPDATE runs only on changes() = 1.
    const results = await db.batch([
      db
        .prepare(
          `UPDATE invoices SET number = ?, status = 'sent', snapshot = ?, issue_date = ?, sent_at = ?, view_token_hash = ?,
                  delivery_status = 'pending', delivery_error = '', version = version + 1, updated_at = ?, updated_by = ?
            WHERE id = ? AND status = ? AND version = ?
              AND (SELECT value FROM settings WHERE key = ?) = ?`,
        )
        .bind("INV-0007", "{}", "2026-12-06", now, "old-send-hash", now, null, "inv-old-send", "draft", 1, "invoice_counter_rollout", "7"),
      db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ? AND changes() = 1").bind("8", now, "invoice_counter_rollout", "7"),
    ]);
    expect(results[0]!.meta.changes).toBe(1);
    expect(results[1]!.meta.changes).toBe(1);
    expect(await deliveryState(db, "inv-old-send")).toMatchObject({ delivery_status: "pending", delivery_pending_since: null, delivery_pending_for: null });
    // Unrepaired, neither stale-delivery repair can measure it (no window), however late.
    const muchLater = new Date(Date.now() + DELIVERY_BACKSTOP_AFTER_MS * 2);
    expect(await failExpiredDeliveries(db, muchLater)).toBe(0);

    // The reconciler's fix-up adopts it as queued now: the previous Worker queued its job in the same request.
    const repairedAt = new Date();
    expect(await adoptRolloutDeliveries(db, repairedAt)).toBe(1);
    const at = repairedAt.toISOString();
    expect(await deliveryState(db, "inv-old-send")).toEqual({
      delivery_status: "pending",
      view_token_hash: "old-send-hash",
      delivery_pending_since: at,
      delivery_queued_at: at,
      delivery_pending_for: "old-send-hash",
      delivery_claim_id: null,
      delivery_claimed_at: null,
    });
    // Adopted once: the next run finds nothing to do, the 30-minute repair leaves the queued job alone, and the
    // backstop still fails it once no job can be left.
    expect(await adoptRolloutDeliveries(db, new Date(repairedAt.getTime() + 60_000))).toBe(0);
    expect(await failStaleDeliveries(db, new Date(repairedAt.getTime() + DELIVERY_STALE_AFTER_MS * 2))).toBe(0);
    expect(await failExpiredDeliveries(db, new Date(repairedAt.getTime() + DELIVERY_BACKSTOP_AFTER_MS + 60_000))).toBe(1);
  });

  it("restarts the window after the previous Worker's Email again, clearing a claim on the old link, but not after a revoke", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    const earlier = "2026-11-20T09:00:00.000Z";
    await db.batch([sentInvoice(db, "inv-old-resend", "INV-0101", "pending"), sentInvoice(db, "inv-revoked", "INV-0102", "pending"), sentInvoice(db, "inv-mine", "INV-0103", "pending")]);
    // As the current code leaves them: each pending for its own link, one with a job's claim on it.
    await db
      .prepare(
        `UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = ?, delivery_pending_for = view_token_hash,
                delivery_claim_id = CASE WHEN id = 'inv-old-resend' THEN 'claim-old-link' END,
                delivery_claimed_at = CASE WHEN id = 'inv-old-resend' THEN ? END`,
      )
      .bind(earlier, earlier, earlier)
      .run();

    // The previous Worker's Email again (src/routes/invoices.ts before 0020): exactly one row changed.
    const resent = await db
      .prepare("UPDATE invoices SET view_token_hash = ?, delivery_status = 'pending', delivery_error = '' WHERE id = ?")
      .bind("old-resend-hash", "inv-old-resend")
      .run();
    expect(resent.meta.changes).toBe(1);
    // Revoking the link (either Worker): no job can deliver it, so it is not adopted and stays for the reconciler to fail.
    const revoked = await db.prepare("UPDATE invoices SET view_token_hash = NULL, delivery_queued_at = NULL WHERE id = ?").bind("inv-revoked").run();
    expect(revoked.meta.changes).toBe(1);

    const repairedAt = new Date();
    expect(await adoptRolloutDeliveries(db, repairedAt)).toBe(1);
    const at = repairedAt.toISOString();
    expect(await deliveryState(db, "inv-old-resend")).toEqual({
      delivery_status: "pending",
      view_token_hash: "old-resend-hash",
      delivery_pending_since: at,
      delivery_queued_at: at,
      delivery_pending_for: "old-resend-hash",
      delivery_claim_id: null,
      delivery_claimed_at: null,
    });
    expect(await deliveryState(db, "inv-revoked")).toMatchObject({ view_token_hash: null, delivery_pending_since: earlier, delivery_queued_at: null, delivery_pending_for: "hash-inv-revoked" });
    expect(await deliveryState(db, "inv-mine")).toMatchObject({ delivery_pending_since: earlier, delivery_queued_at: earlier, delivery_pending_for: "hash-inv-mine" });
  });

  it("leaves a rollout delivery a job is mailing right now, and gives a revoked rollout delivery a window", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    await db.batch([sentInvoice(db, "inv-roll-claimed", "INV-0201", "failed"), sentInvoice(db, "inv-roll-revoked", "INV-0202", "failed")]);
    // The previous Worker's Email again on both (no window written), then: a current job claims the first for its
    // link; the second's link is turned off before any cron run.
    for (const id of ["inv-roll-claimed", "inv-roll-revoked"]) {
      await db.prepare("UPDATE invoices SET view_token_hash = ?, delivery_status = 'pending', delivery_error = '' WHERE id = ?").bind(`roll-${id}`, id).run();
    }
    const claimedAt = new Date().toISOString();
    await db.prepare("UPDATE invoices SET delivery_claim_id = 'live', delivery_claimed_at = ? WHERE id = 'inv-roll-claimed'").bind(claimedAt).run();
    await db.prepare("UPDATE invoices SET view_token_hash = NULL WHERE id = 'inv-roll-revoked'").run();

    const repairedAt = new Date();
    // The proof database is shared with the tests above, so the rows are checked one by one rather than counted.
    await adoptRolloutDeliveries(db, repairedAt);
    // The live claim is untouched: that job finishes and records its outcome.
    expect(await deliveryState(db, "inv-roll-claimed")).toMatchObject({ delivery_claim_id: "live", delivery_claimed_at: claimedAt, delivery_pending_since: null });
    // The revoked one now has an unqueued window, so the 30-minute repair fails it and Email again shows.
    expect(await deliveryState(db, "inv-roll-revoked")).toMatchObject({ delivery_pending_since: repairedAt.toISOString(), delivery_queued_at: null });
    await failStaleDeliveries(db, new Date(repairedAt.getTime() + DELIVERY_STALE_AFTER_MS + 60_000));
    expect(await deliveryState(db, "inv-roll-revoked")).toMatchObject({ delivery_status: "failed" });
  });

  it("lets the previous Worker insert a route with exactly one row changed, then adopts only the invoice's newest route", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    const olderRoute = "2026-11-01T09:00:00.000Z";
    const newestRoute = new Date().toISOString();
    await db.batch([draftInvoice(db, "inv-window", "awaiting_approval", 3), draftInvoice(db, "inv-draft", "draft", 2)]);

    // The previous Worker's route rows: no route_version. An earlier, cancelled route of the same invoice too, and a
    // NULL route of an invoice no longer awaiting approval.
    const inserts = await db.batch([
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, created_at) VALUES ('rr-older', 'invoice', 'inv-window', 1, 'approve', NULL, 'cancelled', ?)").bind(olderRoute),
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES ('rr-window-1', 'invoice', 'inv-window', 1, 'approve', NULL, ?)").bind(newestRoute),
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES ('rr-window-2', 'invoice', 'inv-window', 2, 'approve', NULL, ?)").bind(newestRoute),
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, created_at) VALUES ('rr-draft', 'invoice', 'inv-draft', 1, 'approve', NULL, ?)").bind(newestRoute),
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES ('rr-document', 'document', 'inv-window', 1, 'sign', ?)").bind(newestRoute),
    ]);
    for (const insert of inserts) expect(insert.meta.changes).toBe(1);

    expect(await adoptRolloutRouteRows(db)).toBe(2);
    const rows = await db.prepare("SELECT id, route_version FROM route_recipients ORDER BY id").all<{ id: string; route_version: number | null }>();
    expect(rows.results).toEqual([
      { id: "rr-document", route_version: null },
      { id: "rr-draft", route_version: null },
      { id: "rr-older", route_version: null },
      { id: "rr-window-1", route_version: 3 },
      { id: "rr-window-2", route_version: 3 },
    ]);
    expect(await adoptRolloutRouteRows(db)).toBe(0);

    // Once approved, the adopted route is recognised as the invoice's completed route.
    await db.prepare("UPDATE route_recipients SET status = 'approved', acted_at = ? WHERE id IN ('rr-window-1', 'rr-window-2')").bind(newestRoute).run();
    const route = await db
      .prepare("SELECT id, step, role, user_id, status, acted_by, note, acted_at, created_at, route_version FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = 'inv-window'")
      .all<RouteRow>();
    expect(routeApprovedFor(route.results, 3)).toBe(true);
  });

  it("adopts one invoice's route only when asked for that invoice", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsThrough0020());
    const at = new Date().toISOString();
    await db.batch([draftInvoice(db, "inv-a", "awaiting_approval", 2), draftInvoice(db, "inv-b", "awaiting_approval", 5)]);
    await db.batch([
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES ('rr-a', 'invoice', 'inv-a', 1, 'approve', ?)").bind(at),
      db.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES ('rr-b', 'invoice', 'inv-b', 1, 'approve', ?)").bind(at),
    ]);
    expect(await adoptRolloutRouteRows(db, "inv-a")).toBe(1);
    const rows = await db.prepare("SELECT id, route_version FROM route_recipients WHERE id IN ('rr-a', 'rr-b') ORDER BY id").all();
    expect(rows.results).toEqual([
      { id: "rr-a", route_version: 2 },
      { id: "rr-b", route_version: null },
    ]);
  });
});
