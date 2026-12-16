-- Emails a person sends from the CRM: one row per send (an email from a record, a document sent or reminded, an
-- invoice sent or emailed again). The daily limit counts these rows, so mail that sync logs never counts against it.
CREATE TABLE mail_sends (
  id      TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind    TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX mail_sends_user_at ON mail_sends(user_id, at);
