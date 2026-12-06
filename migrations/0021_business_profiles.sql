-- Business profiles: one row per legal entity we invoice from (Settings › Business profiles).
-- Until now there was one profile, kept as JSON in settings, with one numbering series and one set of bank
-- accounts. Each entity now has its own details, tax IDs, branding, bank accounts and invoice numbers; a deal
-- picks one and its invoices and documents follow it.
--
-- The single profile becomes the first entity and the default, keeping its details, images, numbering and
-- counters. The old settings rows (business_profile, invoice_settings' prefixes, the counters) are left in
-- place, unread, so a rollback to the previous code still finds them.

CREATE TABLE business_profiles (
  id                TEXT PRIMARY KEY,
  legal_name        TEXT NOT NULL DEFAULT '',
  trading_name      TEXT NOT NULL DEFAULT '',
  address           TEXT NOT NULL DEFAULT '',
  country           TEXT NOT NULL DEFAULT '',
  billing_email     TEXT NOT NULL DEFAULT '',
  phone             TEXT NOT NULL DEFAULT '',
  website           TEXT NOT NULL DEFAULT '',
  -- Where its new deals and invoices start. One of the workspace's enabled currencies.
  default_currency  TEXT NOT NULL CHECK (length(default_currency) = 3),
  -- R2 keys in FILES. Old files are kept when replaced: sent invoices drew the old ones.
  logo_key          TEXT,
  icon_key          TEXT,
  seal_key          TEXT,
  -- Each entity numbers its own invoices and credit notes, gapless per series.
  invoice_prefix    TEXT NOT NULL DEFAULT 'INV-',
  credit_prefix     TEXT NOT NULL DEFAULT 'CN-',
  next_invoice      INTEGER NOT NULL DEFAULT 1 CHECK (next_invoice >= 1),
  next_credit       INTEGER NOT NULL DEFAULT 1 CHECK (next_credit >= 1),
  terms_days        INTEGER NOT NULL DEFAULT 30 CHECK (terms_days BETWEEN 0 AND 365),
  is_default        INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  created_by        TEXT,
  updated_by        TEXT,
  -- Removed profiles are archived, never deleted: invoices and documents may still point at them.
  archived_at       TEXT
);
CREATE UNIQUE INDEX business_profiles_one_default ON business_profiles(is_default) WHERE is_default = 1 AND archived_at IS NULL;

INSERT INTO business_profiles (id, legal_name, trading_name, address, country, billing_email, phone, website, default_currency,
                               logo_key, icon_key, seal_key, invoice_prefix, credit_prefix, next_invoice, next_credit, terms_days,
                               is_default, created_at, updated_at)
SELECT 'business-main',
       COALESCE(json_extract(p, '$.legalName'), ''),
       COALESCE(json_extract(p, '$.tradingName'), ''),
       COALESCE(json_extract(p, '$.address'), ''),
       COALESCE(json_extract(p, '$.country'), ''),
       COALESCE(json_extract(p, '$.billingEmail'), ''),
       COALESCE(json_extract(p, '$.phone'), ''),
       COALESCE(json_extract(p, '$.website'), ''),
       COALESCE(json_extract(c, '$.default'), 'USD'),
       json_extract(p, '$.logoKey'),
       json_extract(p, '$.iconKey'),
       json_extract(p, '$.sealKey'),
       COALESCE(json_extract(n, '$.prefix'), 'INV-'),
       COALESCE(json_extract(n, '$.creditPrefix'), 'CN-'),
       MAX(1, CAST(COALESCE(invoice_counter, '1') AS INTEGER)),
       MAX(1, CAST(COALESCE(credit_counter, '1') AS INTEGER)),
       MIN(365, MAX(0, COALESCE(json_extract(n, '$.termsDays'), 30))),
       1,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT COALESCE((SELECT value FROM settings WHERE key = 'business_profile'), '{}') AS p,
               COALESCE((SELECT value FROM settings WHERE key = 'invoice_settings'), '{}') AS n,
               COALESCE((SELECT value FROM settings WHERE key = 'currencies'), '{}') AS c,
               (SELECT value FROM settings WHERE key = 'invoice_counter') AS invoice_counter,
               (SELECT value FROM settings WHERE key = 'credit_note_counter') AS credit_counter);

-- Who each record belongs to. NULL reads as the default profile (rows written by code from before this column).
ALTER TABLE deals ADD COLUMN business_id TEXT REFERENCES business_profiles(id);
UPDATE deals SET business_id = 'business-main';

ALTER TABLE invoices ADD COLUMN business_id TEXT REFERENCES business_profiles(id);
UPDATE invoices SET business_id = 'business-main';
-- Each entity has its own series, so a number is unique within its entity, not across them.
DROP INDEX invoices_number;
CREATE UNIQUE INDEX invoices_number ON invoices(business_id, kind, number) WHERE number IS NOT NULL;

ALTER TABLE bank_accounts ADD COLUMN business_id TEXT REFERENCES business_profiles(id);
UPDATE bank_accounts SET business_id = 'business-main';
-- One default account per currency, now per entity.
DROP INDEX bank_accounts_default;
CREATE UNIQUE INDEX bank_accounts_default ON bank_accounts(business_id, currency) WHERE is_default = 1 AND archived_at IS NULL;

-- Our own tax IDs (owner_type 'business') belong to one entity; customer companies' keep business_id NULL.
ALTER TABLE tax_ids ADD COLUMN business_id TEXT REFERENCES business_profiles(id);
UPDATE tax_ids SET business_id = 'business-main' WHERE owner_type = 'business';

-- A sent document is frozen with the entity it was sent from, so its seal and header never follow a later change
-- of its deal's profile. NULL while a draft: a draft follows its deal. Every document sent so far was the one
-- business's.
ALTER TABLE documents ADD COLUMN business_id TEXT REFERENCES business_profiles(id);
UPDATE documents SET business_id = 'business-main' WHERE status != 'draft';
