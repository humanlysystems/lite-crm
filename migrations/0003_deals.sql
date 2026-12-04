-- Deals and pipeline (Plan 4).
-- SQLite cannot change a CHECK constraint in place, so `users` (new role) and `activities` (deal link)
-- are rebuilt: create the new table, copy, drop, rename. Other tables refer to them by name, so their
-- foreign keys point at the renamed table. Foreign-key checks are deferred to the end of the migration.
PRAGMA defer_foreign_keys = true;

-- users: adds the Manager role and each person's own view currency (null = organisation default).
CREATE TABLE users_new (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name           TEXT NOT NULL DEFAULT '',
  role           TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'sales', 'viewer')),
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  view_currency  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  created_by     TEXT,
  updated_by     TEXT
);
INSERT INTO users_new (id, email, name, role, active, created_at, updated_at, created_by, updated_by)
  SELECT id, email, name, role, active, created_at, updated_at, created_by, updated_by FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

-- Open stages of the one pipeline. Won and lost are a deal's outcome, not stages (see Plan 4).
CREATE TABLE stages (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name != ''),
  position     INTEGER NOT NULL,
  probability  INTEGER NOT NULL DEFAULT 0 CHECK (probability BETWEEN 0 AND 100),
  archived_at  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
INSERT INTO stages (id, name, position, probability, created_at, updated_at) VALUES
  ('stage-discovery',   'Discovery',   1, 10, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
  ('stage-demo',        'Demo',        2, 20, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
  ('stage-evaluation',  'Evaluation',  3, 40, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
  ('stage-proposal',    'Proposal',    4, 60, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
  ('stage-negotiation', 'Negotiation', 5, 80, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z');

CREATE TABLE close_reasons (
  id        TEXT PRIMARY KEY,
  label     TEXT NOT NULL CHECK (label != ''),
  kind      TEXT NOT NULL CHECK (kind IN ('won', 'lost')),
  position  INTEGER NOT NULL,
  active    INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);
INSERT INTO close_reasons (id, label, kind, position) VALUES
  ('lost-price', 'Price', 'lost', 1),
  ('lost-competitor', 'Chose a competitor', 'lost', 2),
  ('lost-budget', 'No budget', 'lost', 3),
  ('lost-decision', 'No decision', 'lost', 4),
  ('lost-poc', 'PoC failed', 'lost', 5),
  ('lost-timing', 'Timing', 'lost', 6),
  ('lost-other', 'Other', 'lost', 7),
  ('won-fit', 'Product fit', 'won', 1),
  ('won-price', 'Price', 'won', 2),
  ('won-relationship', 'Relationship', 'won', 3),
  ('won-poc', 'PoC success', 'won', 4),
  ('won-other', 'Other', 'won', 5);

CREATE TABLE deals (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL CHECK (name != ''),
  company_id          TEXT REFERENCES companies(id),
  primary_contact_id  TEXT REFERENCES contacts(id),
  owner_id            TEXT REFERENCES users(id),
  stage_id            TEXT NOT NULL REFERENCES stages(id),
  stage_entered_at    TEXT NOT NULL,
  amount              INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0), -- minor units of `currency`
  currency            TEXT NOT NULL CHECK (length(currency) = 3),
  expected_close      TEXT,                                          -- YYYY-MM-DD
  next_step           TEXT NOT NULL DEFAULT '',
  source_lead_id      TEXT REFERENCES leads(id),
  source_json         TEXT NOT NULL DEFAULT '{}',                    -- copied from the lead at conversion
  outcome             TEXT NOT NULL DEFAULT 'open' CHECK (outcome IN ('open', 'won', 'lost')),
  closed_at           TEXT,
  close_reason_id     TEXT REFERENCES close_reasons(id),
  close_note          TEXT NOT NULL DEFAULT '',
  lost_to             TEXT NOT NULL DEFAULT '',
  version             INTEGER NOT NULL DEFAULT 1,
  last_write_id       TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  created_by          TEXT,
  updated_by          TEXT,
  archived_at         TEXT,
  CHECK ((outcome = 'open') = (closed_at IS NULL))
);
CREATE INDEX deals_stage ON deals(stage_id);
CREATE INDEX deals_owner ON deals(owner_id);
CREATE INDEX deals_company ON deals(company_id);
CREATE INDEX deals_outcome ON deals(outcome);
-- One deal per lead: a second conversion fails the whole batch.
CREATE UNIQUE INDEX deals_source_lead ON deals(source_lead_id) WHERE source_lead_id IS NOT NULL;

CREATE TABLE deal_contacts (
  deal_id     TEXT NOT NULL REFERENCES deals(id),
  contact_id  TEXT NOT NULL REFERENCES contacts(id),
  role        TEXT NOT NULL DEFAULT 'other' CHECK (role IN ('champion', 'buyer', 'technical', 'other')),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (deal_id, contact_id)
);
CREATE INDEX deal_contacts_contact ON deal_contacts(contact_id);

-- Append-only. write_id is the deal's last_write_id for the move, so a stale move inserts nothing.
CREATE TABLE deal_stage_history (
  write_id       TEXT PRIMARY KEY,
  deal_id        TEXT NOT NULL REFERENCES deals(id),
  from_stage_id  TEXT REFERENCES stages(id),
  to_stage_id    TEXT NOT NULL REFERENCES stages(id),
  actor_id       TEXT,
  at             TEXT NOT NULL
);
CREATE INDEX deal_stage_history_deal ON deal_stage_history(deal_id, at);

-- Every close, kept when the deal is reopened.
CREATE TABLE deal_closures (
  write_id      TEXT PRIMARY KEY,
  deal_id       TEXT NOT NULL REFERENCES deals(id),
  outcome       TEXT NOT NULL CHECK (outcome IN ('won', 'lost')),
  reason_id     TEXT REFERENCES close_reasons(id),
  note          TEXT NOT NULL DEFAULT '',
  lost_to       TEXT NOT NULL DEFAULT '',
  amount        INTEGER NOT NULL,
  currency      TEXT NOT NULL,
  closed_at     TEXT NOT NULL,
  closed_by     TEXT,
  reopened_at   TEXT,
  reopened_by   TEXT,
  reopen_note   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX deal_closures_deal ON deal_closures(deal_id, closed_at);

CREATE TABLE deal_pocs (
  deal_id      TEXT PRIMARY KEY REFERENCES deals(id),
  start_date   TEXT NOT NULL,           -- YYYY-MM-DD
  planned_end  TEXT NOT NULL,
  actual_end   TEXT,
  outcome      TEXT NOT NULL DEFAULT 'running' CHECK (outcome IN ('running', 'passed', 'failed', 'extended')),
  criteria     TEXT NOT NULL DEFAULT '[]', -- JSON [{ text, met }]
  notes        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT,
  CHECK (planned_end >= start_date)
);

CREATE TABLE deal_costs (
  id          TEXT PRIMARY KEY,
  deal_id     TEXT NOT NULL REFERENCES deals(id),
  date        TEXT NOT NULL,            -- YYYY-MM-DD
  category    TEXT NOT NULL CHECK (category IN ('travel', 'infrastructure', 'people', 'other')),
  amount      INTEGER NOT NULL CHECK (amount > 0),
  currency    TEXT NOT NULL CHECK (length(currency) = 3),
  note        TEXT NOT NULL DEFAULT '',
  created_by  TEXT,
  created_at  TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX deal_costs_deal ON deal_costs(deal_id);

-- activities: may now hang off a deal as well.
CREATE TABLE activities_new (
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
  deal_id     TEXT REFERENCES deals(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  created_by  TEXT,
  updated_by  TEXT,
  archived_at TEXT,
  CHECK (lead_id IS NOT NULL OR contact_id IS NOT NULL OR company_id IS NOT NULL OR deal_id IS NOT NULL)
);
INSERT INTO activities_new (id, type, subject, body, due_at, done_at, owner_id, lead_id, contact_id, company_id, created_at, updated_at, created_by, updated_by, archived_at)
  SELECT id, type, subject, body, due_at, done_at, owner_id, lead_id, contact_id, company_id, created_at, updated_at, created_by, updated_by, archived_at FROM activities;
DROP TABLE activities;
ALTER TABLE activities_new RENAME TO activities;
CREATE INDEX activities_lead ON activities(lead_id);
CREATE INDEX activities_contact ON activities(contact_id);
CREATE INDEX activities_company ON activities(company_id);
CREATE INDEX activities_deal ON activities(deal_id);
CREATE INDEX activities_owner_due ON activities(owner_id, done_at, due_at);
