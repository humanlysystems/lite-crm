-- Files kept with a lead (mock user-asks, frame 1): meeting minutes, proposals, spreadsheets. The bytes live in R2
-- under r2_key; `kind` is the type read from the file's own bytes (src/crm/lead-files.ts), never the browser's word.
-- Removing a file deletes the row and the object: there is no archive, the remove sheet says so.
CREATE TABLE lead_files (
  id          TEXT PRIMARY KEY,
  lead_id     TEXT NOT NULL REFERENCES leads(id),
  name        TEXT NOT NULL CHECK (name != ''),
  kind        TEXT NOT NULL,
  size        INTEGER NOT NULL CHECK (size > 0),
  r2_key      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  created_by  TEXT
);
CREATE INDEX lead_files_lead ON lead_files(lead_id, created_at);

-- Leads now opens on All. A saved leads view made while Open was the default stored no `seg`; pin it to Open so it
-- still shows what it showed when it was saved.
UPDATE saved_views SET filters = json_set(filters, '$.seg', 'open')
 WHERE list = 'leads' AND json_valid(filters) AND json_extract(filters, '$.seg') IS NULL;
