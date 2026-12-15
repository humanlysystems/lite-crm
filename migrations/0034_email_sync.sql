-- Gmail and Outlook sync (mock email-sync): each person connects one work mailbox, and emails with leads and contacts
-- are added to their timelines.

-- One connected mailbox per person. refresh_token is sealed with AUTH_SECRET (src/lib/secret-box.ts), never stored
-- in the clear. synced_until is how far the sync has read: messages after it are read on the next run.
CREATE TABLE mailboxes (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
  address          TEXT NOT NULL,
  refresh_token    TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'on' CHECK (state IN ('on', 'paused', 'stopped')),
  state_changed_at TEXT,
  synced_until     TEXT NOT NULL,
  last_synced_at   TEXT,
  -- The person's own "Don't log mail with" list: a JSON array of addresses and domains.
  excluded         TEXT NOT NULL DEFAULT '[]',
  connected_at     TEXT NOT NULL
);

-- Every synced email that was logged, keyed by a hash of its Message-ID, so the same email in two mailboxes is logged
-- once. A removed one keeps its row with removed_at set, so the next sync doesn't add it back. mailbox_id is not a
-- foreign key: the row outlives a disconnected mailbox.
CREATE TABLE synced_emails (
  message_key TEXT PRIMARY KEY,
  mailbox_id  TEXT NOT NULL,
  removed_at  TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX synced_emails_mailbox ON synced_emails(mailbox_id);

-- An OAuth sign-in in progress: the hash of its state value, who started it, and the PKCE verifier. Ten minutes long,
-- single use; cleanUp removes expired ones.
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  verifier   TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- A synced email on the timeline: which way it went, which provider it came from, who is on the other side (the
-- sender of a received email, the recipient of a sent one) and its attachments' names (JSON array). sent_to holds the
-- address of the lead or contact it was logged for, so privacy requests find it by that address.
ALTER TABLE activities ADD COLUMN email_direction TEXT;
ALTER TABLE activities ADD COLUMN synced_from TEXT;
ALTER TABLE activities ADD COLUMN email_party TEXT;
ALTER TABLE activities ADD COLUMN attachment_names TEXT;
