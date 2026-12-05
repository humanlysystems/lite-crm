-- Intake hardening, part 2: a received email becomes a lead at most once.
-- The JOBS queue delivers at least once. 0010 made a redelivered email log its activity only once, but an
-- email from a stranger goes through lead intake instead, where a redelivery found the lead the first run
-- made and added a "Submitted again" note every time. Each stored message (its R2 key) is claimed here first.
CREATE TABLE email_receipts (
  source_ref TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
