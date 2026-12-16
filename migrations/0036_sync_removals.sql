-- Synced emails one person took off their timelines (Remove from timeline, or Disconnect with Remove them). Their
-- mailboxes never log these again; other people's mailboxes still may. An Admin's removal stays workspace-wide
-- (synced_emails.removed_at).
CREATE TABLE synced_email_removals (
  message_key TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (message_key, user_id)
);

-- The provider ids read so far of the second at synced_until, when that second holds more emails than one run reads
-- (a JSON array; empty otherwise).
ALTER TABLE mailboxes ADD COLUMN synced_seen TEXT NOT NULL DEFAULT '[]';
