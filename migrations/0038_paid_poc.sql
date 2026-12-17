-- Paid proof of concept (mock poc-invoice). A PoC may carry a fee, invoiced on its own before the deal is won, and
-- the deal's invoice may take that fee off its total with a negative line.

-- NULL: a free PoC, as before. fee_off_deal_invoice: the won deal's invoice starts with a line taking the fee off.
ALTER TABLE deal_pocs ADD COLUMN fee_minor INTEGER CHECK (fee_minor IS NULL OR fee_minor > 0);
ALTER TABLE deal_pocs ADD COLUMN fee_off_deal_invoice INTEGER NOT NULL DEFAULT 1 CHECK (fee_off_deal_invoice IN (0, 1));

-- The deal whose PoC fee an invoice bills. A deal has at most one live PoC invoice; a voided one frees the slot.
ALTER TABLE invoices ADD COLUMN poc_deal_id TEXT REFERENCES deals(id);
CREATE UNIQUE INDEX invoices_poc_deal ON invoices(poc_deal_id) WHERE poc_deal_id IS NOT NULL AND status != 'void';

-- Lines may now be negative ("Less proof of concept fee"), so the unit price check goes. SQLite can't drop a CHECK,
-- so the table is rebuilt with the same columns, rows and index. Nothing references invoice_lines.
CREATE TABLE invoice_lines_new (
  id                 TEXT PRIMARY KEY,
  invoice_id         TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position           INTEGER NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  quantity_milli     INTEGER NOT NULL CHECK (quantity_milli >= 0),   -- 1.5 = 1500
  unit_price_minor   INTEGER NOT NULL,                               -- negative takes an amount off; credit notes mirror the invoice's sign
  tax_rate_ids       TEXT NOT NULL DEFAULT '[]',                     -- JSON, draft-time choice
  taxes              TEXT NOT NULL DEFAULT '[]',                     -- JSON [{name, rateBp, amountMinor}]
  subtotal_minor     INTEGER NOT NULL DEFAULT 0,
  tax_minor          INTEGER NOT NULL DEFAULT 0,
  total_minor        INTEGER NOT NULL DEFAULT 0,
  tax_labels         TEXT
);
INSERT INTO invoice_lines_new (id, invoice_id, position, description, quantity_milli, unit_price_minor, tax_rate_ids, taxes, subtotal_minor, tax_minor, total_minor, tax_labels)
  SELECT id, invoice_id, position, description, quantity_milli, unit_price_minor, tax_rate_ids, taxes, subtotal_minor, tax_minor, total_minor, tax_labels FROM invoice_lines;
DROP TABLE invoice_lines;
ALTER TABLE invoice_lines_new RENAME TO invoice_lines;
CREATE INDEX invoice_lines_invoice ON invoice_lines(invoice_id, position);

-- The sent PoC invoice a deal invoice takes off. Only one live invoice takes a PoC invoice off, so a second invoice
-- for the same won deal doesn't take the fee off again.
ALTER TABLE invoices ADD COLUMN poc_credit_invoice_id TEXT REFERENCES invoices(id);
CREATE UNIQUE INDEX invoices_poc_credit ON invoices(poc_credit_invoice_id) WHERE poc_credit_invoice_id IS NOT NULL AND status != 'void';
-- On a deal invoice, the PoC invoice line a credit line takes off. Every save and Send checks the credit still
-- matches that line's amount and tax, so a tax rate changed since never takes off a different tax than was charged.
ALTER TABLE invoice_lines ADD COLUMN poc_credit_line_id TEXT;
-- Set by each draft save, and the only thing its line writes are guarded on: two saves by one person in the same
-- millisecond share updated_at and updated_by, and the refused one must not write its lines.
ALTER TABLE invoices ADD COLUMN save_id TEXT;
