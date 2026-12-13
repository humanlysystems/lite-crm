-- Custom fields: Admins add their own fields to each record type (Settings › CRM › Custom fields). The rules for
-- types and values are in src/crm/custom-fields.ts.
CREATE TABLE custom_fields (
  id          TEXT PRIMARY KEY,
  record_type TEXT NOT NULL CHECK (record_type IN ('leads', 'contacts', 'companies', 'deals')),
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('text', 'long_text', 'number', 'date', 'dropdown', 'checkbox', 'link')),
  -- JSON array of the dropdown's choices, in order; [] for every other type.
  choices     TEXT NOT NULL DEFAULT '[]',
  position    INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  created_by  TEXT REFERENCES users(id),
  updated_at  TEXT NOT NULL
);
-- The lead API and webhooks name a field by its name, so a name is unique within its record type.
CREATE UNIQUE INDEX custom_fields_name ON custom_fields(record_type, lower(name));

-- Each record's values: a JSON object keyed by field id. A field with no value has no key.
ALTER TABLE leads ADD COLUMN custom_values TEXT NOT NULL DEFAULT '{}';
ALTER TABLE contacts ADD COLUMN custom_values TEXT NOT NULL DEFAULT '{}';
ALTER TABLE companies ADD COLUMN custom_values TEXT NOT NULL DEFAULT '{}';
ALTER TABLE deals ADD COLUMN custom_values TEXT NOT NULL DEFAULT '{}';
