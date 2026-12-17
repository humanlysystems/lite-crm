import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { discountOff, invoiceMoney, parseDiscount, percentText, roundHalfUp } from "../../lib/invoices";
import { parseSignedMoney } from "../../lib/money";
import { type InvoiceDraft, type LineDraft, parsedLines } from "./invoice-draft";

/**
 * "All lines" leaves alone a line that takes an amount off, which can't carry a discount, and every PoC fee line:
 * those must stay copies of the PoC invoice's lines, even the positive ones that reverse a negative PoC line.
 */
const takesDiscount = (line: LineDraft, currency: string) => !line.pocCreditLineId && (parseSignedMoney(line.price, currency) ?? 0) >= 0;

/**
 * Discount all lines (mock discounts, frame 4): one percentage on every line, replacing each line's own discount.
 * It only changes the draft; nothing is saved until the editor saves.
 */
export function DiscountAllSheet({
  open,
  draft,
  onClose,
  onApply,
}: {
  open: boolean;
  draft: InvoiceDraft;
  onClose: () => void;
  onApply: (lines: LineDraft[]) => void;
}) {
  const [percent, setPercent] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (open) (setPercent(""), setError(""));
  }, [open]);

  const eligible = parsedLines(draft, draft.currency).filter((_, i) => takesDiscount(draft.lines[i]!, draft.currency));
  const count = eligible.length;
  const lineWord = count === 1 ? "line" : "lines";
  const bp = parseDiscount(percent.trim() === "" ? "" : `${percent.trim().replace(/%$/, "")}%`, draft.currency)?.discountBp ?? null;
  // The lines it changes, each rounded the way the saved totals round it, so the hint matches what Apply gives.
  const lineLists = eligible.map((p) => roundHalfUp(((p.quantityMilli ?? 0) * (p.unitPriceMinor ?? 0)) / 1000));
  const listMinor = lineLists.reduce((sum, list) => sum + list, 0);
  const offMinor = bp ? lineLists.reduce((sum, list) => sum + discountOff(list, { discountBp: bp }), 0) : 0;
  const hint = bp
    ? `Replaces the discount on all ${count} ${lineWord}. List price ${invoiceMoney(listMinor, draft.currency)}, less ${percentText(bp)}: ${invoiceMoney(listMinor - offMinor, draft.currency)}, before tax.`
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
