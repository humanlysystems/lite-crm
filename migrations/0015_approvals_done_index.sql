-- The Approvals page's "Done" tab reads the newest approve steps acted on in the last 30 days, per kind
-- (src/routes/approvals.ts doneInvoices / doneDocuments). Partial: rows nobody has acted on are left out.
CREATE INDEX route_recipients_acted ON route_recipients(subject_type, role, acted_at) WHERE acted_at IS NOT NULL;
