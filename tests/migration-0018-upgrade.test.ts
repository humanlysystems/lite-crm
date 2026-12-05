import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// 0018 rebuilds invoice_templates, which invoices.template_id references. A fresh database has no invoices, so
// only a populated one shows whether the rebuild commits. This file migrates its own empty database to 0017, fills
// it the way a live install would be, then applies 0018 the way D1 does: one transaction, foreign keys on.

const proofDb = (): D1Database => env.MIGRATION_PROOF_DB;
const migrationsBefore0018 = () => env.TEST_MIGRATIONS.filter((migration) => migration.name < "0018_");
const migrationsThrough0018 = () => env.TEST_MIGRATIONS.filter((migration) => migration.name < "0019_");

const NOW = "2026-11-01T09:00:00.000Z";

async function seedLiveInstall(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('u-1', 'owner@example.test', 'Owner', 'admin', ?, ?)").bind(NOW, NOW),
    db.prepare("INSERT INTO companies (id, name, owner_id, created_at, updated_at) VALUES ('c-1', 'Acme', 'u-1', ?, ?)").bind(NOW, NOW),
    // A custom template people made, and an archived one an old invoice still uses.
    db.prepare("INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at) VALUES ('tpl-custom', 'Our own', 'modern', 'Tax invoice', '{\"accent\":\"#123456\"}', 0, ?, ?)").bind(NOW, NOW),
    db.prepare("INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at, archived_at) VALUES ('tpl-archived', 'Old one', 'compact', 'Invoice', '{}', 0, ?, ?, ?)").bind(NOW, NOW, NOW),
    sentInvoice(db, "inv-1", "INV-0001", "template-standard"),
    sentInvoice(db, "inv-2", "INV-0002", "tpl-archived"),
    db.prepare("INSERT INTO invoices (id, status, template_id, company_id, currency, issue_date, due_date, created_at, updated_at) VALUES ('inv-draft', 'draft', 'tpl-custom', 'c-1', 'AED', '2026-11-02', '2026-12-02', ?, ?)").bind(NOW, NOW),
    db.prepare("INSERT INTO invoices (id, kind, number, status, template_id, company_id, credits_invoice_id, currency, issue_date, due_date, subtotal_minor, total_minor, sent_at, created_at, updated_at) VALUES ('cn-1', 'credit_note', 'CN-0001', 'sent', 'template-modern', 'c-1', 'inv-1', 'AED', '2026-11-03', '2026-11-03', 5000, 5000, ?, ?, ?)").bind(NOW, NOW, NOW),
    invoiceLine(db, "line-1", "inv-1"),
    invoiceLine(db, "line-2", "inv-2"),
    invoiceLine(db, "line-3", "inv-draft"),
    invoiceLine(db, "line-4", "cn-1"),
  ]);
}

function sentInvoice(db: D1Database, id: string, number: string, templateId: string): D1PreparedStatement {
  return db
    .prepare("INSERT INTO invoices (id, number, status, template_id, company_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor, sent_at, created_at, updated_at) VALUES (?, ?, 'sent', ?, 'c-1', 'AED', '2026-11-01', '2026-12-01', 10000, 500, 10500, ?, ?, ?)")
    .bind(id, number, templateId, NOW, NOW, NOW);
}

function invoiceLine(db: D1Database, id: string, invoiceId: string): D1PreparedStatement {
  return db
    .prepare("INSERT INTO invoice_lines (id, invoice_id, position, description, quantity_milli, unit_price_minor, subtotal_minor, tax_minor, total_minor) VALUES (?, ?, 0, 'Work', 1000, 10000, 10000, 500, 10500)")
    .bind(id, invoiceId);
}

async function rowsOf(db: D1Database, sql: string): Promise<unknown[]> {
  return (await db.prepare(sql).all()).results;
}

describe("0018 on a populated database", () => {
  it("commits with foreign keys on and keeps every template, invoice and line", async () => {
    const db = proofDb();
    await applyD1Migrations(db, migrationsBefore0018());
    expect(await db.prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
    await seedLiveInstall(db);

    const templatesBefore = await rowsOf(db, "SELECT * FROM invoice_templates ORDER BY id");
    const invoicesBefore = await rowsOf(db, "SELECT * FROM invoices ORDER BY id");
    const linesBefore = await rowsOf(db, "SELECT * FROM invoice_lines ORDER BY id");

    // applyD1Migrations sends each migration as one batch, which D1 runs as one transaction, as on deploy.
    await applyD1Migrations(db, migrationsThrough0018());

    const applied = await rowsOf(db, "SELECT name FROM d1_migrations WHERE name LIKE '0018_%'");
    expect(applied).toHaveLength(1);
    expect(await rowsOf(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(await rowsOf(db, "SELECT * FROM invoices ORDER BY id")).toEqual(invoicesBefore);
    expect(await rowsOf(db, "SELECT * FROM invoice_lines ORDER BY id")).toEqual(linesBefore);

    const templatesAfter = (await rowsOf(db, "SELECT * FROM invoice_templates ORDER BY id")) as { id: string }[];
    for (const template of templatesBefore) expect(templatesAfter).toContainEqual(template);
    expect(templatesAfter.map((template) => template.id)).toEqual(
      expect.arrayContaining(["template-minimal", "template-ledger", "template-executive", "template-sidebar", "template-accent", "template-due", "template-boxed"]),
    );
    expect(templatesAfter).toHaveLength(templatesBefore.length + 7);

    // The rebuilt table is the real one: the wider CHECK, the one-default index, no leftover copy.
    const tableSql = await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'invoice_templates'").first<{ sql: string }>();
    expect(tableSql?.sql).toContain("'boxed'");
    expect(await rowsOf(db, "SELECT name FROM sqlite_master WHERE name IN ('invoice_templates_one_default', 'invoice_templates_keep', 'invoice_templates_new') ORDER BY name")).toEqual([
      { name: "invoice_templates_one_default" },
    ]);

    // References still hold after the rebuild: an invoice can't point at a template that isn't there.
    await expect(
      db.prepare("INSERT INTO invoices (id, status, template_id, currency, issue_date, due_date, created_at, updated_at) VALUES ('inv-bad', 'draft', 'no-such-template', 'AED', '2026-11-02', '2026-12-02', ?, ?)").bind(NOW, NOW).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });
});
