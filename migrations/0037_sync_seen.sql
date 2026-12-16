-- The provider ids read so far of the second at synced_until, when that second holds more emails than one run
-- reads (a JSON array; empty otherwise). It replaces the count of emails read, which a deletion between runs could
-- make skip an email.
ALTER TABLE mailboxes ADD COLUMN synced_seen TEXT NOT NULL DEFAULT '[]';
ALTER TABLE mailboxes DROP COLUMN synced_offset;
