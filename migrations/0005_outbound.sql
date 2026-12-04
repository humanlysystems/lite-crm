-- Outbound webhooks, notification email and the cron (Plan 6).

CREATE TABLE webhooks (
  id                TEXT PRIMARY KEY,
  url               TEXT NOT NULL,
  events            TEXT NOT NULL DEFAULT '[]',   -- JSON array of event types
  -- AES-GCM ciphertext of the signing secret (src/lib/secret-box.ts). It has to be readable to sign each
  -- delivery, so it can't be hashed like an API key.
  secret_encrypted  TEXT NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  created_by        TEXT,
  updated_by        TEXT,
  archived_at       TEXT
);

-- One row per event per webhook. A replay is a new row with the same event_id, so receivers can dedupe.
CREATE TABLE webhook_deliveries (
  id               TEXT PRIMARY KEY,
  webhook_id       TEXT NOT NULL REFERENCES webhooks(id),
  event_id         TEXT NOT NULL,
  event            TEXT NOT NULL,
  payload          TEXT NOT NULL,               -- the exact JSON body sent
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'delivered', 'dead')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_status      INTEGER,                     -- receiver's HTTP status, null when it couldn't be reached
  last_error       TEXT NOT NULL DEFAULT '',
  next_attempt_at  TEXT,
  delivered_at     TEXT,
  replay_of        TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries(webhook_id, created_at);
CREATE INDEX webhook_deliveries_created ON webhook_deliveries(created_at);

-- Each person can turn off notification email in their profile. On by default.
ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1 CHECK (notify_email IN (0, 1));

-- Set when the cron has emailed a task's owner that it fell due, so each task is mailed once.
ALTER TABLE activities ADD COLUMN reminded_at TEXT;
CREATE INDEX activities_due ON activities(due_at) WHERE type = 'task' AND done_at IS NULL AND reminded_at IS NULL;
