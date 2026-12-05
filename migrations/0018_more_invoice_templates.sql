-- Seven more built-in invoice templates, from the approved mock's template cards (mocks/settings-regroup.html):
-- Minimal, Ledger, Executive, Sidebar, Accent, Amount first and Boxed.
-- SQLite can't change a CHECK in place, so invoice_templates is rebuilt with the ten layouts: create the new
-- table, copy every row as it is, drop, rename, then the one-default index again. invoices.template_id refers to
-- the table by name, so it points at the renamed table; foreign-key checks are deferred to the end.
PRAGMA defer_foreign_keys = true;

CREATE TABLE invoice_templates_new (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name != ''),
  layout       TEXT NOT NULL DEFAULT 'standard' CHECK (layout IN ('standard', 'modern', 'compact', 'minimal', 'ledger', 'executive', 'sidebar', 'accent', 'due', 'boxed')),
  title        TEXT NOT NULL DEFAULT 'Invoice',
  options      TEXT NOT NULL DEFAULT '{}',          -- JSON: which blocks show, accent colour, footer text
  is_default   INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  archived_at  TEXT
);
INSERT INTO invoice_templates_new (id, name, layout, title, options, is_default, created_at, updated_at, archived_at)
  SELECT id, name, layout, title, options, is_default, created_at, updated_at, archived_at FROM invoice_templates;
DROP TABLE invoice_templates;
ALTER TABLE invoice_templates_new RENAME TO invoice_templates;
CREATE UNIQUE INDEX invoice_templates_one_default ON invoice_templates(is_default) WHERE is_default = 1 AND archived_at IS NULL;

-- As 0014: an install that already has a live template of a layout keeps it and gets no second one, and the id
-- guard covers an archived built-in row. Options as the built-ins have them after 0017 (footer, approver shown).
INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-minimal', 'Minimal', 'minimal', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'minimal' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-minimal');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-ledger', 'Ledger', 'ledger', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'ledger' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-ledger');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-executive', 'Executive', 'executive', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'executive' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-executive');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-sidebar', 'Sidebar', 'sidebar', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'sidebar' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-sidebar');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-accent', 'Accent', 'accent', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'accent' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-accent');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-due', 'Amount first', 'due', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'due' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-due');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-boxed', 'Boxed', 'boxed', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":"Thank you for your business. Please pay within 30 days of the issue date."}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'boxed' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-boxed');
