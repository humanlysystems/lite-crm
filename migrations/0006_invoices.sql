-- Invoices (Plan 9, design §7).
-- users is rebuilt (SQLite can't change a CHECK in place) to add the Accounts role, plus the permissions an
-- Admin grants on top of any role. Foreign-key checks are deferred to the end of the migration.
PRAGMA defer_foreign_keys = true;

CREATE TABLE users_new (
  id                     TEXT PRIMARY KEY,
  email                  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name                   TEXT NOT NULL DEFAULT '',
  role                   TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'sales', 'accounts', 'viewer')),
  active                 INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  view_currency          TEXT,
  notify_email           INTEGER NOT NULL DEFAULT 1 CHECK (notify_email IN (0, 1)),
  can_approve_invoices   INTEGER NOT NULL DEFAULT 0 CHECK (can_approve_invoices IN (0, 1)),
  can_approve_documents  INTEGER NOT NULL DEFAULT 0 CHECK (can_approve_documents IN (0, 1)),
  can_apply_seal         INTEGER NOT NULL DEFAULT 0 CHECK (can_apply_seal IN (0, 1)),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  created_by             TEXT,
  updated_by             TEXT
);
INSERT INTO users_new (id, email, name, role, active, view_currency, notify_email, created_at, updated_at, created_by, updated_by)
  SELECT id, email, name, role, active, view_currency, notify_email, created_at, updated_at, created_by, updated_by FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

-- The bill-to block prints the customer's postal address.
ALTER TABLE companies ADD COLUMN address TEXT NOT NULL DEFAULT '';

-- Tax and registration numbers: ours (owner_type 'business', owner_id null) and each customer company's.
-- Labels are free text on purpose: VAT/TRN, GST, D-U-N-S, company registration, anything.
CREATE TABLE tax_ids (
  id               TEXT PRIMARY KEY,
  owner_type       TEXT NOT NULL CHECK (owner_type IN ('business', 'company')),
  owner_id         TEXT REFERENCES companies(id),
  label            TEXT NOT NULL CHECK (label != ''),
  value            TEXT NOT NULL CHECK (value != ''),
  show_on_invoice  INTEGER NOT NULL DEFAULT 1 CHECK (show_on_invoice IN (0, 1)),
  position         INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  CHECK ((owner_type = 'business') = (owner_id IS NULL))
);
CREATE INDEX tax_ids_owner ON tax_ids(owner_type, owner_id);

CREATE TABLE tax_rates (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name != ''),     -- printed as is: VAT, GST, CGST, Sales tax
  rate_bp      INTEGER NOT NULL CHECK (rate_bp BETWEEN 0 AND 10000),
  is_default   INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  archived_at  TEXT
);
CREATE UNIQUE INDEX tax_rates_one_default ON tax_rates(is_default) WHERE is_default = 1 AND archived_at IS NULL;

CREATE TABLE bank_accounts (
  id              TEXT PRIMARY KEY,
  currency        TEXT NOT NULL CHECK (length(currency) = 3),
  label           TEXT NOT NULL CHECK (label != ''),
  holder          TEXT NOT NULL DEFAULT '',
  bank_name       TEXT NOT NULL DEFAULT '',
  bank_address    TEXT NOT NULL DEFAULT '',
  iban            TEXT NOT NULL DEFAULT '',
  swift           TEXT NOT NULL DEFAULT '',
  account_number  TEXT NOT NULL DEFAULT '',
  routing_code    TEXT NOT NULL DEFAULT '',
  is_default      INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  archived_at     TEXT
);
-- One default account per currency.
CREATE UNIQUE INDEX bank_accounts_default ON bank_accounts(currency) WHERE is_default = 1 AND archived_at IS NULL;

-- "Pay online" links from any provider. No integration: paid is marked by hand.
CREATE TABLE payment_links (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name != ''),
  url          TEXT NOT NULL CHECK (url LIKE 'https://%'),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  archived_at  TEXT
);

CREATE TABLE invoice_templates (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name != ''),
  layout       TEXT NOT NULL DEFAULT 'standard' CHECK (layout IN ('standard', 'modern', 'compact')),
  title        TEXT NOT NULL DEFAULT 'Invoice',
  options      TEXT NOT NULL DEFAULT '{}',          -- JSON: which blocks show, accent colour, footer text
  is_default   INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  archived_at  TEXT
);
CREATE UNIQUE INDEX invoice_templates_one_default ON invoice_templates(is_default) WHERE is_default = 1 AND archived_at IS NULL;
INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at) VALUES
  ('template-standard', 'Standard', 'standard', 'Invoice',
   '{"showTaxIds":true,"showPaymentMethods":true,"showNotes":true,"showApprover":false,"showSeal":false,"useIcon":false,"accent":"#1f6feb","footer":""}',
   1, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z');

CREATE TABLE invoices (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'credit_note')),
  number               TEXT,                         -- given at Send, never before; gapless per kind
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'awaiting_approval', 'sent', 'paid', 'void')),
  template_id          TEXT NOT NULL REFERENCES invoice_templates(id),
  deal_id              TEXT REFERENCES deals(id),
  company_id           TEXT REFERENCES companies(id),
  contact_id           TEXT REFERENCES contacts(id),
  credits_invoice_id   TEXT REFERENCES invoices(id),
  currency             TEXT NOT NULL CHECK (length(currency) = 3),
  issue_date           TEXT NOT NULL,                -- YYYY-MM-DD; set again to the send day at Send
  due_date             TEXT NOT NULL,
  -- Draft-time bill-to (editable), JSON {name, contactName, email, address, taxIds:[{label,value}]}.
  bill_to              TEXT NOT NULL DEFAULT '{}',
  -- Payment methods the draft shows, JSON {bankAccountIds:[], paymentLinkIds:[]}.
  payment_methods      TEXT NOT NULL DEFAULT '{}',
  notes                TEXT NOT NULL DEFAULT '',
  -- Frozen at Send: seller profile, bill-to, payment methods, template. Never changed afterwards.
  snapshot             TEXT,
  subtotal_minor       INTEGER NOT NULL DEFAULT 0,
  tax_minor            INTEGER NOT NULL DEFAULT 0,
  total_minor          INTEGER NOT NULL DEFAULT 0,
  taxes                TEXT NOT NULL DEFAULT '[]',   -- JSON totals per tax name and rate
  delivery_status      TEXT CHECK (delivery_status IN ('pending', 'sent', 'failed')),
  delivery_error       TEXT NOT NULL DEFAULT '',
  pdf_key              TEXT,                         -- Plan 9b
  pdf_sha256           TEXT,                         -- Plan 9b
  view_token_hash      TEXT,
  sent_at              TEXT,
  paid_at              TEXT,
  paid_note            TEXT NOT NULL DEFAULT '',
  voided_at            TEXT,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  created_by           TEXT,
  updated_by           TEXT,
  CHECK ((status IN ('draft', 'awaiting_approval')) = (number IS NULL))
);
CREATE UNIQUE INDEX invoices_number ON invoices(kind, number) WHERE number IS NOT NULL;
CREATE UNIQUE INDEX invoices_view_token ON invoices(view_token_hash) WHERE view_token_hash IS NOT NULL;
CREATE INDEX invoices_deal ON invoices(deal_id);
CREATE INDEX invoices_status ON invoices(status, due_date);
CREATE INDEX invoices_credits ON invoices(credits_invoice_id);

CREATE TABLE invoice_lines (
  id                 TEXT PRIMARY KEY,
  invoice_id         TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position           INTEGER NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  quantity_milli     INTEGER NOT NULL CHECK (quantity_milli >= 0),   -- 1.5 = 1500
  unit_price_minor   INTEGER NOT NULL CHECK (unit_price_minor >= 0), -- credit notes keep positive amounts; kind says it is a credit
  tax_rate_ids       TEXT NOT NULL DEFAULT '[]',                     -- JSON, draft-time choice
  taxes              TEXT NOT NULL DEFAULT '[]',                     -- JSON [{name, rateBp, amountMinor}]
  subtotal_minor     INTEGER NOT NULL DEFAULT 0,
  tax_minor          INTEGER NOT NULL DEFAULT 0,
  total_minor        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX invoice_lines_invoice ON invoice_lines(invoice_id, position);
