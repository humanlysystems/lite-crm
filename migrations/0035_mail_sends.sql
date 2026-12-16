-- Emails a person sends from the CRM: one row per send (an email from a record, a document sent or reminded, an
-- invoice sent or emailed again). The daily limit counts these rows, so mail that sync logs never counts against it.
CREATE TABLE mail_sends (
  id      TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind    TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX mail_sends_user_at ON mail_sends(user_id, at);

-- The last day's emails from records, as the limit counted them before this table, so nobody starts afresh at deploy.
INSERT INTO mail_sends (id, user_id, kind, at)
  SELECT id, created_by, 'record_email', created_at FROM activities
   WHERE sent_to IS NOT NULL AND synced_from IS NULL AND created_by IS NOT NULL
     AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day');
