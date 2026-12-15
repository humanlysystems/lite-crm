import { type FormEvent, useEffect, useState } from "react";
import { errorMessage } from "../lib/errors";
import { type TaxRate, invoiceMoney } from "../lib/invoices";
import { parseMoney } from "../lib/money";
import { type Product, priceInputValue, fetchProducts, fetchTaxRates, lineAmountMinor, parseQuantityText, productLineIn, quantityAtPrice, quantityText } from "../lib/products";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

/** A line being changed: its product's name, quantity and price, without the pick list. */
export interface EditedLine {
  name: string;
  quantityMilli: number;
  unitPriceMinor: number;
}

/**
 * Add product (mock products, frame 4), for a deal and for an invoice: search, the price list as pick rows priced
 * in `currency`, then quantity and price, filled from the list price and free to change. With `line` it changes
 * one product already added: no list, and Remove when `onRemove` is given.
 */
export function ProductSheet({
  open,
  currency,
  line,
  submitLabel,
  onClose,
  onPick,
  onRemove,
}: {
  open: boolean;
  currency: string;
  line?: EditedLine | null;
  submitLabel: string;
  onClose: () => void;
  onPick: (picked: { product: Product | null; quantityMilli: number; unitPriceMinor: number }) => Promise<void>;
  onRemove?: () => Promise<void>;
}) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [rates, setRates] = useState<TaxRate[]>([]);
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState<Product | null>(null);
  const [quantity, setQuantity] = useState("1");
  const [price, setPrice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setChosen(null);
    setError("");
    setQuantity(line ? quantityText(line.quantityMilli) : "1");
    setPrice(line ? priceInputValue(line.unitPriceMinor, currency) : "");
    if (line) return;
    let live = true;
    Promise.all([fetchProducts(), fetchTaxRates()])
      .then(([list, taxRates]) => live && (setProducts(list.products), setRates(taxRates)))
      .catch(() => live && setError("The price list didn't load. Close this and try again."));
    return () => {
      live = false;
    };
  }, [open, line, currency]);

  const pick = (product: Product) => {
    setChosen(product);
    setPrice(priceInputValue(product.prices[currency]!, currency));
  };

  const quantityMilli = parseQuantityText(quantity);
  const unitPriceMinor = parseMoney(price, currency);
  // Nothing to add up until a product is picked (or a line is being changed) and a price is in.
  const amountLine =
    (line || chosen) && price.trim() !== "" && quantityMilli && unitPriceMinor !== null ? `${quantityAtPrice(quantityMilli, unitPriceMinor, currency)} is ${invoiceMoney(lineAmountMinor(quantityMilli, unitPriceMinor), currency)}, before tax.` : "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!line && !chosen) return setError("Pick a product.");
    if (!quantityMilli) return setError("Enter how many, like 1 or 2.5.");
    if (unitPriceMinor === null) return setError(`Enter the price in ${currency}, like 480 or 1,200.50.`);
    setBusy(true);
    try {
      await onPick({ product: chosen, quantityMilli, unitPriceMinor });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const needle = search.trim().toLowerCase();
  const shown = (products ?? []).filter((p) => p.name.toLowerCase().includes(needle));

  return (
    <Sheet open={open} title={line ? line.name : "Add product"} onClose={onClose}>
      <form onSubmit={submit}>
        {!line && (
          <>
            <label className="dlg-field">
              <span className="sr-only">Search products</span>
              <input type="search" placeholder="Search products" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
            </label>
            <div className="list pick-list" role="radiogroup" aria-label="Products">
              {products?.length === 0 && (
                <div className="item empty-row">
                  <span className="grow">No products yet. An Admin or Accounts can add them in Settings › Products.</span>
                </div>
              )}
              {products && products.length > 0 && shown.length === 0 && (
                <div className="item empty-row">
                  <span className="grow">No product matches “{search.trim()}”.</span>
                </div>
              )}
              {shown.map((p) => {
                const priced = p.prices[currency] !== undefined;
                return (
                  <label className={chosen?.id === p.id ? "item selected" : "item"} key={p.id} style={priced ? undefined : { opacity: 0.5 }}>
                    <input type="radio" name="product" value={p.id} checked={chosen?.id === p.id} disabled={!priced} onChange={() => pick(p)} />
                    <span className="grow">
                      <b>{p.name}</b>
                      <span>{productLineIn(p, currency, rates)}</span>
                    </span>
                    {chosen?.id === p.id && <Icon name="check" />}
                  </label>
                );
              })}
            </div>
          </>
        )}
        <div className="field-row sheet-rows" style={line ? undefined : { marginTop: 14 }}>
          <label className="dlg-field">
            Quantity
            <input className="num" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} autoFocus={Boolean(line)} />
          </label>
          <label className="dlg-field">
            Price in {currency}
            <input className="num" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
          </label>
        </div>
        <p className="hint" aria-live="polite">
          {amountLine}
        </p>
        <p className="err" aria-live="polite">
          {error}
        </p>
        {line && onRemove && (
          <p className="sub" style={{ margin: "0 0 14px" }}>
            <button className="btn quiet" type="button" disabled={busy} onClick={() => void onRemove().catch((e: unknown) => setError(errorMessage(e)))}>
              Remove
            </button>
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
