-- Products and price list (mock products). A product is something the workspace sells, at a list price in each
-- currency it is sold in: `prices` is a JSON object of currency code to minor units, {"USD": 48000}. A currency
-- missing from it means the product isn't sold in that currency. Products are archived, never deleted, so the deal
-- lines that came from one still point at it.
CREATE TABLE products (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  prices       TEXT NOT NULL DEFAULT '{}',
  tax_rate_id  TEXT REFERENCES tax_rates(id),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  created_by   TEXT,
  archived_at  TEXT
);
CREATE INDEX products_live ON products(archived_at, name);

-- A product on a deal. Name, price and tax rate are copied when it is added, so a later change to the price list
-- never changes a deal; the deal's amount is the sum of its lines while it has any (src/crm/deal-products.ts).
CREATE TABLE deal_products (
  id                TEXT PRIMARY KEY,
  deal_id           TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  product_id        TEXT NOT NULL REFERENCES products(id),
  name              TEXT NOT NULL,
  quantity_milli    INTEGER NOT NULL CHECK (quantity_milli > 0),
  unit_price_minor  INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  tax_rate_id       TEXT REFERENCES tax_rates(id),
  created_at        TEXT NOT NULL,
  created_by        TEXT
);
CREATE INDEX deal_products_deal ON deal_products(deal_id, created_at);
