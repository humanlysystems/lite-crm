-- Discounts (mock discounts). A deal product or invoice line keeps its list price and may take a discount off:
-- a percentage in basis points (1000 = 10%) or an amount, never both (the app checks that). Tax is worked out on
-- what is left, so investors and auditors see the original price, the discount and the net on the same paper.
ALTER TABLE deal_products ADD COLUMN discount_bp INTEGER CHECK (discount_bp IS NULL OR discount_bp BETWEEN 0 AND 10000);
ALTER TABLE deal_products ADD COLUMN discount_minor INTEGER CHECK (discount_minor IS NULL OR discount_minor >= 0);

ALTER TABLE invoice_lines ADD COLUMN discount_bp INTEGER CHECK (discount_bp IS NULL OR discount_bp BETWEEN 0 AND 10000);
ALTER TABLE invoice_lines ADD COLUMN discount_minor INTEGER CHECK (discount_minor IS NULL OR discount_minor >= 0);
-- What the discount took off, worked out at save like subtotal_minor (which is the line after the discount).
ALTER TABLE invoice_lines ADD COLUMN discount_off_minor INTEGER NOT NULL DEFAULT 0;

-- The invoice's discounts added up; its list price is subtotal_minor + discount_minor.
ALTER TABLE invoices ADD COLUMN discount_minor INTEGER NOT NULL DEFAULT 0;
