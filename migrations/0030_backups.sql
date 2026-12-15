-- Backups (mock backups): a copy of the database in the private R2 bucket, made every night, on request, and just
-- before a restore. The file holds the data; this row says what it is and whether it finished.
CREATE TABLE backups (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('nightly', 'manual', 'before_restore')),
  status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  created_at    TEXT NOT NULL,
  created_by    TEXT,                -- no foreign key: the row outlives the person, and a restore never rewrites it
  local_date    TEXT,                -- nightly only: the workspace's date, so two cron runs can't both make one
  finished_at   TEXT,
  r2_key        TEXT,
  size_bytes    INTEGER,
  record_count  INTEGER,
  db_version    TEXT                 -- the newest migration applied when it was made
);
-- A failed nightly backup doesn't count, so the next cron run that night tries again.
CREATE UNIQUE INDEX backups_nightly ON backups(local_date) WHERE kind = 'nightly' AND status != 'failed';
CREATE INDEX backups_created ON backups(created_at);

-- One row per restore. While one is running or restored (data back, erasures not yet applied again) the CRM is
-- read-only. `detail` is the result line as JSON: records, unassigned, kept leads, erased again.
CREATE TABLE backup_restores (
  id                 TEXT PRIMARY KEY,
  backup_id          TEXT NOT NULL,
  before_backup_id   TEXT,
  status             TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'restored', 'done', 'failed')),
  started_by         TEXT NOT NULL,
  started_at         TEXT NOT NULL,
  finished_at        TEXT,
  detail             TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX backup_restores_started ON backup_restores(started_at);

-- Rows held for the length of one restore batch and put back after it: anything that arrived after the restore
-- began (web forms and the API keep taking leads), and the security settings a restore never rewinds.
CREATE TABLE restore_carry (
  tbl       TEXT NOT NULL,
  row_json  TEXT NOT NULL
);

-- One row per restore whose data went back, written inside the restore batch. A second delivery of the same job
-- can't apply it twice: its insert fails and the whole second batch rolls back.
CREATE TABLE restore_applied (
  restore_id  TEXT PRIMARY KEY
);
