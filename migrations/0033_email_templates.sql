-- Email templates (mock email-templates). Shared with the whole team; the author or an Admin changes or deletes one.
-- A template is text with {{fields}}: filling and sending copy it into the email, so deleting a template never
-- changes an email already sent.
CREATE TABLE email_templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL CHECK (name <> ''),
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  created_by  TEXT REFERENCES users(id)
);
CREATE INDEX email_templates_name ON email_templates(name);

-- An email activity sent from the CRM, not logged by hand, carries who it went to. The address is what the daily
-- sending limit counts and what the timeline names; a hand-logged email leaves both empty.
ALTER TABLE activities ADD COLUMN sent_to TEXT;
ALTER TABLE activities ADD COLUMN sent_to_name TEXT;
CREATE INDEX activities_sent_by ON activities(created_by, created_at) WHERE sent_to IS NOT NULL;
