-- Plan 10: document templates, documents, the signing trail and signer codes (design §8).

CREATE TABLE doc_templates (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL CHECK (name != ''),
  type_label       TEXT NOT NULL DEFAULT '',          -- NDA, SOW, MSA, proposal or any text
  current_version  INTEGER NOT NULL DEFAULT 1,
  -- JSON: { remindEveryDays, needsSeal, onComplete: { stageId?, createTask?, offerInvoice? } }
  options          TEXT NOT NULL DEFAULT '{}',
  -- JSON list of { role, step, who }: who is "primary_contact", "deal_owner" or "user:<id>".
  default_route    TEXT NOT NULL DEFAULT '[]',
  archived_at      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  created_by       TEXT REFERENCES users(id),
  updated_by       TEXT REFERENCES users(id)
);

-- Editing a template's text adds a version; sent documents keep the version they used.
CREATE TABLE doc_template_versions (
  id             TEXT PRIMARY KEY,
  template_id    TEXT NOT NULL REFERENCES doc_templates(id),
  version        INTEGER NOT NULL CHECK (version >= 1),
  body_markdown  TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  created_by     TEXT REFERENCES users(id),
  UNIQUE (template_id, version)
);

CREATE TABLE documents (
  id                   TEXT PRIMARY KEY,
  template_version_id  TEXT REFERENCES doc_template_versions(id),
  subject_type         TEXT NOT NULL CHECK (subject_type IN ('lead', 'contact', 'deal')),
  subject_id           TEXT NOT NULL,
  title                TEXT NOT NULL CHECK (title != ''),
  type_label           TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'sent', 'partially_signed', 'completed', 'declined', 'voided', 'expired')),
  -- This copy's text: edited freely while a draft, frozen at Send.
  body_markdown        TEXT NOT NULL,
  -- The route as the sender set it, kept on the draft until Send copies it into route_recipients.
  route_draft          TEXT NOT NULL DEFAULT '[]',
  options              TEXT NOT NULL DEFAULT '{}',   -- copied from the template at creation
  original_key         TEXT,
  original_sha256      TEXT,
  final_key            TEXT,
  final_sha256         TEXT,
  sender_id            TEXT REFERENCES users(id),
  sent_at              TEXT,
  completed_at         TEXT,
  expires_at           TEXT,
  last_reminded_at     TEXT,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  created_by           TEXT REFERENCES users(id),
  updated_by           TEXT REFERENCES users(id)
);
CREATE INDEX documents_subject ON documents(subject_type, subject_id);
CREATE INDEX documents_status ON documents(status, expires_at);
CREATE INDEX documents_original_sha ON documents(original_sha256) WHERE original_sha256 IS NOT NULL;
CREATE INDEX documents_final_sha ON documents(final_sha256) WHERE final_sha256 IS NOT NULL;

-- Append-only trail: the certificate of completion is built from it. Never updated or deleted.
CREATE TABLE doc_events (
  id               TEXT PRIMARY KEY,
  document_id      TEXT NOT NULL REFERENCES documents(id),
  recipient_id     TEXT REFERENCES route_recipients(id),
  kind             TEXT NOT NULL CHECK (kind IN ('sent', 'viewed', 'code_sent', 'code_verified', 'signed', 'declined',
                                                 'approved', 'returned', 'reminded', 'voided', 'expired', 'completed')),
  email            TEXT NOT NULL DEFAULT '',
  ip               TEXT NOT NULL DEFAULT '',
  user_agent       TEXT NOT NULL DEFAULT '',
  typed_name       TEXT NOT NULL DEFAULT '',
  document_sha256  TEXT NOT NULL DEFAULT '',
  detail           TEXT NOT NULL DEFAULT '{}',
  at               TEXT NOT NULL
);
CREATE INDEX doc_events_document ON doc_events(document_id, at);

-- One live code per signer link. Only hashes are stored; verifying sets a short session on the same row.
CREATE TABLE signer_codes (
  recipient_id        TEXT PRIMARY KEY REFERENCES route_recipients(id),
  code_hash           TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  attempts            INTEGER NOT NULL DEFAULT 0,
  session_hash        TEXT,
  session_expires_at  TEXT,
  created_at          TEXT NOT NULL
);

-- What the signer drew (a PNG data URL, at most 100 KB), shown on the signature page.
ALTER TABLE route_recipients ADD COLUMN signature_image TEXT;
-- The name they typed when signing.
ALTER TABLE route_recipients ADD COLUMN typed_name TEXT NOT NULL DEFAULT '';
