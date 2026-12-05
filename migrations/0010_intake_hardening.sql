-- Intake hardening: an email activity is logged at most once per stored message.
-- The JOBS queue delivers at least once, so a redelivered email.received job used to insert the same
-- activity again. source_ref names where an activity came from ("email:<r2 key>"); hand-made activities
-- leave it null, so the unique index covers only the rows that have one.
ALTER TABLE activities ADD COLUMN source_ref TEXT;
CREATE UNIQUE INDEX activities_source_ref ON activities(source_ref) WHERE source_ref IS NOT NULL;
