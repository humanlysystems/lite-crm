import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { invoiceMoney, parseDiscount, percentText, roundHalfUp } from "../../lib/invoices";
import { parseSignedMoney } from "../../lib/money";
import type { InvoiceDraft, LineDraft } from "./invoice-draft";

/** A line that takes an amount off (a PoC fee, a credit) can't take a discount, so "all lines" leaves it alone. */
const takesDiscount = (line: LineDraft, currency: string) => (parseSignedMoney(line.price, currency) ?? 0) >= 0;

/**
 * Discount all lines (mock discounts, frame 4): one percentage on every line, replacing each line's own discount.
 * It only changes the draft; nothing is saved until the editor saves.
 */
export function DiscountAllSheet({
  open,
  draft,
  listMinor,
  onClose,
  onApply,
}: {
  open: boolean;
  draft: InvoiceDraft;
  /** The draft's list price, before any discount. */
  listMinor: number;
  onClose: () => void;
  onApply: (lines: LineDraft[]) => void;
}) {
  const [percent, setPercent] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (open) (setPercent(""), setError(""));
  }, [open]);

  const count = draft.lines.filter((l) => takesDiscount(l, draft.currency)).length;
  const lineWord = count === 1 ? "line" : "lines";
  const bp = parseDiscount(percent.trim() === "" ? "" : `${percent.trim().replace(/%$/, "")}%`, draft.currency)?.discountBp ?? null;
  // The hint works the percentage on the list price as a whole; the saved totals round it line by line.
  const hint = bp
    ? `Replaces the discount on all ${count} ${lineWord}. List price ${invoiceMoney(listMinor, draft.currency)}, less ${percentText(bp)}: ${invoiceMoney(listMinor - roundHalfUp((listMinor * bp) / 10_000), draft.currency)}, before tax.`
    : `Replaces the discount on all ${count} ${lineWord}.`;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!bp) return setError("Enter a percentage between 0.01 and 100, like 5.");
    onApply(draft.lines.map((l) => (takesDiscount(l, draft.currency) ? { ...l, discount: percentText(bp) } : l)));
  }

  return (
    <Sheet open={open} title="Discount all lines" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Discount in %
            <input className="num" inputMode="decimal" value={percent} onChange={(e) => setPercent(e.target.value)} autoFocus />
          </label>
        </div>
        <p className="hint" aria-live="polite">
          {hint}
        </p>
        <p className="err" aria-live="polite">
          {error}
        </p>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={count === 0}>
            Apply to {count} {lineWord}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
