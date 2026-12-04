-- Core CRM records (Plan 3). Deals, stages and conversion arrive in Plan 4.
-- Every editable record carries version + last_write_id for optimistic concurrency (design §3).
-- Nothing is hard-deleted: archived_at hides a record from lists and search.

CREATE TABLE companies (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL CHECK (name != ''),
  domain         TEXT,                      -- normalised: lowercase host, no scheme, no www.
  industry       TEXT NOT NULL DEFAULT '',
  size           TEXT NOT NULL DEFAULT '',
  country        TEXT NOT NULL DEFAULT '',
  owner_id       TEXT REFERENCES users(id),
  version        INTEGER NOT NULL DEFAULT 1,
  last_write_id  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  created_by     TEXT,
  updated_by     TEXT,
  archived_at    TEXT
);
-- Unique only while live, so an archived company never blocks a new one with the same domain.
CREATE UNIQUE INDEX companies_domain ON companies(domain) WHERE domain IS NOT NULL AND archived_at IS NULL;
CREATE INDEX companies_owner ON companies(owner_id);

CREATE TABLE contacts (
  id             TEXT PRIMARY KEY,
  first_name     TEXT NOT NULL DEFAULT '',
  last_name      TEXT NOT NULL DEFAULT '',
  email          TEXT,                      -- normalised: trimmed, lowercase
  phone          TEXT NOT NULL DEFAULT '',
  title          TEXT NOT NULL DEFAULT '',
  linkedin_url   TEXT NOT NULL DEFAULT '',
  company_id     TEXT REFERENCES companies(id),
  owner_id       TEXT REFERENCES users(id),
  source_json    TEXT NOT NULL DEFAULT '{}', -- copied from the lead at conversion (Plan 4)
  version        INTEGER NOT NULL DEFAULT 1,
  last_write_id  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  created_by     TEXT,
  updated_by     TEXT,
  archived_at    TEXT,
  CHECK (first_name != '' OR last_name != '' OR email IS NOT NULL)
);
CREATE UNIQUE INDEX contacts_email ON contacts(email) WHERE email IS NOT NULL AND archived_at IS NULL;
CREATE INDEX contacts_company ON contacts(company_id);
CREATE INDEX contacts_owner ON contacts(owner_id);

CREATE TABLE leads (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL DEFAULT '',
  email                 TEXT,               -- normalised: trimmed, lowercase
  phone                 TEXT NOT NULL DEFAULT '',
  company_name          TEXT NOT NULL DEFAULT '',
  title                 TEXT NOT NULL DEFAULT '',
  message               TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'new'
                          CHECK (status IN ('new', 'working', 'qualified', 'disqualified', 'converted')),
  owner_id              TEXT REFERENCES users(id),
  source_site           TEXT NOT NULL DEFAULT '',
  source_form           TEXT NOT NULL DEFAULT '',
  source_channel        TEXT NOT NULL DEFAULT '',
  utm_source            TEXT NOT NULL DEFAULT '',
  utm_medium            TEXT NOT NULL DEFAULT '',
  utm_campaign          TEXT NOT NULL DEFAULT '',
  utm_term              TEXT NOT NULL DEFAULT '',
  utm_content           TEXT NOT NULL DEFAULT '',
  referrer              TEXT NOT NULL DEFAULT '',
  landing_page          TEXT NOT NULL DEFAULT '',
  consent               TEXT NOT NULL DEFAULT '',
  extra                 TEXT NOT NULL DEFAULT '{}', -- unmapped fields from intake (Plan 5)
  raw                   TEXT NOT NULL DEFAULT '{}', -- original payload from intake (Plan 5)
  matched_contact_id    TEXT REFERENCES contacts(id),
  converted_contact_id  TEXT,                -- Plan 4
  converted_company_id  TEXT,                -- Plan 4
  converted_deal_id     TEXT,                -- Plan 4
  converted_at          TEXT,                -- Plan 4
  version               INTEGER NOT NULL DEFAULT 1,
  last_write_id         TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  created_by            TEXT,
  updated_by            TEXT,
  archived_at           TEXT,
  CHECK (name != '' OR email IS NOT NULL)
);
CREATE INDEX leads_email ON leads(email);
CREATE INDEX leads_owner ON leads(owner_id);
CREATE INDEX leads_status ON leads(status);

CREATE TABLE activities (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL CHECK (type IN ('note', 'task', 'call', 'meeting', 'email')),
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  due_at      TEXT,
  done_at     TEXT,
  owner_id    TEXT REFERENCES users(id),
  lead_id     TEXT REFERENCES leads(id),
  contact_id  TEXT REFERENCES contacts(id),
  company_id  TEXT REFERENCES companies(id),
  -- deal_id arrives with deals in Plan 4.
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  created_by  TEXT,
  updated_by  TEXT,
  archived_at TEXT,
  CHECK (lead_id IS NOT NULL OR contact_id IS NOT NULL OR company_id IS NOT NULL)
);
CREATE INDEX activities_lead ON activities(lead_id);
CREATE INDEX activities_contact ON activities(contact_id);
CREATE INDEX activities_company ON activities(company_id);
CREATE INDEX activities_owner_due ON activities(owner_id, done_at, due_at);

-- The record timeline reads a record's audit entries.
CREATE INDEX audit_log_object ON audit_log(object_type, object_id);
