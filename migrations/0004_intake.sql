-- Lead intake (Plan 5): websites and their forms, API keys with idempotency, inbound hooks.
-- These are Admin settings, edited by one person at a time, so they carry no version column: last save wins.
-- Nothing is hard-deleted: archived_at turns a form, key or hook off and keeps it for the audit trail.

CREATE TABLE sites (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL CHECK (name != ''),
  -- JSON array of exact origins ("https://acme.example"). A form accepts a POST only from one of these.
  allowed_origins  TEXT NOT NULL DEFAULT '[]',
  turnstile        INTEGER NOT NULL DEFAULT 1 CHECK (turnstile IN (0, 1)),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  created_by       TEXT,
  updated_by       TEXT,
  archived_at      TEXT
);

CREATE TABLE forms (
  id                TEXT PRIMARY KEY,
  site_id           TEXT NOT NULL REFERENCES sites(id),
  name              TEXT NOT NULL CHECK (name != ''),
  -- JSON object { incomingFieldName: leadField } on top of the automatic matching.
  field_mapping     TEXT NOT NULL DEFAULT '{}',
  redirect_url      TEXT NOT NULL DEFAULT '',
  default_owner_id  TEXT REFERENCES users(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  created_by        TEXT,
  updated_by        TEXT,
  archived_at       TEXT
);
CREATE INDEX forms_site ON forms(site_id);

CREATE TABLE api_keys (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL CHECK (name != ''),
  key_hash          TEXT NOT NULL UNIQUE,      -- SHA-256 of the full key; the key itself is shown once
  key_prefix        TEXT NOT NULL,             -- first characters, to tell keys apart in the list
  scopes            TEXT NOT NULL DEFAULT '["leads:write"]',
  default_owner_id  TEXT REFERENCES users(id),
  last_used_at      TEXT,
  created_at        TEXT NOT NULL,
  created_by        TEXT,
  archived_at       TEXT                       -- revoked
);

-- One row per (key, Idempotency-Key). lead_id is null while the first request is still running.
CREATE TABLE idempotency_keys (
  api_key_id    TEXT NOT NULL REFERENCES api_keys(id),
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  lead_id       TEXT,
  deduped       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (api_key_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys(created_at);

CREATE TABLE inbound_hooks (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL CHECK (name != ''),
  preset            TEXT NOT NULL CHECK (preset IN ('generic', 'google_ads')),
  secret_hash       TEXT NOT NULL,             -- SHA-256 of the secret; shown once
  field_mapping     TEXT NOT NULL DEFAULT '{}',
  default_owner_id  TEXT REFERENCES users(id),
  last_used_at      TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  created_by        TEXT,
  updated_by        TEXT,
  archived_at       TEXT
);

-- Which form, API key, hook or mailbox a lead came through, so settings can show "41 leads this month"
-- without matching on names that the Admin may rename.
ALTER TABLE leads ADD COLUMN intake_ref TEXT;
CREATE INDEX leads_intake_ref ON leads(intake_ref, created_at);
