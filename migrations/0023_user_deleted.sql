-- Deleting someone who has signed in keeps their row, so their name stays on notes, invoices and the audit log.
-- deleted_at takes them off Settings › People; active = 0 already stops sign-in and hides them from pickers.
ALTER TABLE users ADD COLUMN deleted_at TEXT;
