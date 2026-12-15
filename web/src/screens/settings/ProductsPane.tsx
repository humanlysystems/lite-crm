import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import type { TaxRate } from "../../lib/invoices";
import { parseMoney } from "../../lib/money";
import { type Product, priceInputValue, fetchProducts, fetchTaxRates, productLine, taxText } from "../../lib/products";
import { EmptyRow, PaneHead, PrimaryAdd, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface Loaded {
  products: Product[];
  archived: Product[] | null;
  archivedCount: number;
  rates: TaxRate[];
}

/**
 * Settings › Products (mock products, frames 1 and 2): the price list, one row per product with its prices and
 * tax rate, Edit on each. Archived products stay out of the list until Show. Admin and Accounts (the server checks).
 */
export function ProductsPane() {
  const [data, setData] = useState<Loaded | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  // undefined: no sheet; null: a new product.
  const [editing, setEditing] = useState<Product | null | undefined>(undefined);

  const load = useCallback(async () => {
    const [list, rates, archived] = await Promise.all([fetchProducts(), fetchTaxRates(), showArchived ? fetchProducts(true) : null]);
    setData({ products: list.products, archived: archived?.products ?? null, archivedCount: list.archivedCount, rates });
  }, [showArchived]);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const save = (product: Product | null, body: Record<string, unknown>) =>
    run(async () => {
      await (product ? api("PATCH", `/api/products/${product.id}`, body) : api("POST", "/api/products", body));
      setEditing(undefined);
    });

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="Add product" onClick={() => setEditing(null)} />
      </PaneHead>
      <p>
        The things you sell, at their list prices. Add them to a deal and its amount adds itself up; the deal’s invoice starts with the same lines. A price changed here applies from then
        on: deals and invoices that already have the product keep the price they were given.
      </p>
      {errorNote}
      {data && (
        <>
          <div className="list">
            {data.products.length === 0 && !data.archived?.length && <EmptyRow>No products yet. Add what you sell to pick it on deals and invoices.</EmptyRow>}
            {data.products.map((p) => (
              <div className="item" key={p.id}>
                <span className="grow">
                  <b>{p.name}</b>
                  <span>{productLine(p, data.rates)}</span>
                </span>
                <button className="btn quiet" type="button" aria-label={`Edit ${p.name}`} onClick={() => setEditing(p)}>
                  Edit
                </button>
              </div>
            ))}
            {data.archived?.map((p) => (
              <div className="item" key={p.id}>
                <span className="grow">
                  <b>{p.name}</b>
                  <span>Archived. {productLine(p, data.rates)}</span>
                </span>
                <button className="btn quiet" type="button" aria-label={`Restore ${p.name}`} onClick={() => void save(p, { archived: false })}>
                  Restore
                </button>
              </div>
            ))}
          </div>
          {data.archivedCount > 0 && (
            <div className="list-foot more-row">
              <span className="faint">
                {data.archivedCount} archived {data.archivedCount === 1 ? "product" : "products"}
              </span>
              <button className="btn quiet" type="button" onClick={() => setShowArchived((v) => !v)}>
                {showArchived ? "Hide" : "Show"}
              </button>
            </div>
          )}
          <ProductSheet product={editing} rates={data.rates} onClose={() => setEditing(undefined)} onSave={save} />
        </>
      )}
    </div>
  );
}

/** Add product / Edit product (frame 2): name, one price per currency turned on, and the tax rate. */
function ProductSheet({
  product,
  rates,
  onClose,
  onSave,
}: {
  product: Product | null | undefined;
  rates: TaxRate[];
  onClose: () => void;
  onSave: (product: Product | null, body: Record<string, unknown>) => Promise<boolean>;
}) {
  const currencies = useCurrencies();
  const enabled = currencies?.enabled ?? ["USD"];
  const [name, setName] = useState("");
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [taxRateId, setTaxRateId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (product === undefined) return;
    setName(product?.name ?? "");
    setPrices(Object.fromEntries(Object.entries(product?.prices ?? {}).map(([code, minor]) => [code, priceInputValue(minor, code)])));
    // A new product starts at the default tax rate.
    setTaxRateId(product ? (product.taxRateId ?? "") : (rates.find((r) => r.isDefault)?.id ?? ""));
    setError("");
  }, [product, rates]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed: Record<string, number> = {};
    for (const code of enabled) {
      const typed = (prices[code] ?? "").trim();
      // An empty price means the product isn't sold in that currency.
      if (typed === "") continue;
      const minor = parseMoney(typed, code);
      if (minor === null) return setError(`Enter the ${code} price as a number, like 480 or 1,200.50.`);
      parsed[code] = minor;
    }
    void onSave(product ?? null, { name: name.trim(), prices: parsed, taxRateId: taxRateId || null });
  }

  // A product whose tax rate was archived since keeps it as a choice until another is picked.
  const keptRate = product?.taxRateId && !rates.some((r) => r.id === product.taxRateId) ? product.taxRateId : null;

  return (
    <Sheet open={product !== undefined} title={product ? "Edit product" : "Add product"} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required autoFocus placeholder="What the invoice line says" />
          </label>
          {enabled.map((code) => (
            <label className="dlg-field" key={code}>
              Price in {code}
              <input className="num" inputMode="decimal" value={prices[code] ?? ""} onChange={(e) => setPrices({ ...prices, [code]: e.target.value })} placeholder="0" />
            </label>
          ))}
          <label className="dlg-field">
            Tax
            <select value={taxRateId} onChange={(e) => setTaxRateId(e.target.value)}>
              <option value="">No tax</option>
              {rates.map((r) => (
                <option key={r.id} value={r.id}>
                  {taxText(r.id, rates)}
                </option>
              ))}
              {keptRate && <option value={keptRate}>Archived rate</option>}
            </select>
          </label>
        </div>
        <p className="err" aria-live="polite">
          {error}
        </p>
        {product && (
          <p className="sub" style={{ margin: "0 0 14px" }}>
            <button className="btn quiet" type="button" onClick={() => void onSave(product, { archived: true })}>
              Archive product
            </button>
          </p>
        )}
        <SheetActions submitLabel={product ? "Save product" : "Add product"} onCancel={onClose} />
      </form>
    </Sheet>
  );
}
