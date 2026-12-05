-- The approved mock's invoices end with a thank-you and payment-terms footer, and its Standard template prints
-- the approver line (mock: invoice paper footer; Settings, Invoices, "seal and approver line").
-- Only the built-in rows that nobody has edited change (updated_at still equals created_at), and only fields
-- still at their old defaults: an edited template, or one whose footer was already filled in, keeps its own.
-- Fresh installs run this right after 0006 and 0014, so they start the same way.
UPDATE invoice_templates
   SET options = json_set(options, '$.footer', 'Thank you for your business. Please pay within 30 days of the issue date.')
 WHERE id IN ('template-standard', 'template-modern', 'template-compact')
   AND updated_at = created_at
   AND COALESCE(json_extract(options, '$.footer'), '') = '';

UPDATE invoice_templates
   SET options = json_set(options, '$.showApprover', json('true'))
 WHERE id = 'template-standard'
   AND updated_at = created_at
   AND json_extract(options, '$.showApprover') = 0;
