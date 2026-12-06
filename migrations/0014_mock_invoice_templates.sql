-- The approved mock starts every install with three invoice templates: Standard, Modern and Compact.
-- Installs that already have templates of those layouts keep theirs; nothing existing is changed. The id guard
-- covers an archived template-modern/compact row, whose id would otherwise make the insert fail.
INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-modern', 'Modern', 'modern', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":false,"accent":"#2F86FF","footer":""}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'modern' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-modern');

INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at)
SELECT 'template-compact', 'Compact', 'compact', 'Invoice',
       '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":true,"showSeal":true,"useIcon":true,"accent":"#2F86FF","footer":""}',
       0, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM invoice_templates WHERE layout = 'compact' AND archived_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM invoice_templates WHERE id = 'template-compact');
