import { type BillTo, type Invoice, amountInputText, discountInputText, parseDiscount, parseQuantity } from "../../lib/invoices";
import { parseSignedMoney } from "../../lib/money";

// A draft's editable state, shared by the in-paper editor (lines) and the side panel (template, what the paper
// shows, and while editing: bill to, due date, notes). Everything saves through one PUT, which replaces the
// whole draft, so the body is always built from a complete state.

/** A line as typed: quantity and price stay text until Save so "1." or "12,5" don't fight the cursor. */
export interface LineDraft {
  key: number;
  description: string;
  quantity: string;
  price: string;
  /** "10%" or an amount off, as typed (mock discounts, frame 3); empty for none. */
  discount: string;
  taxRateIds: string[];
  /** A line taking a PoC fee off names the PoC invoice line it takes off; the server set it, so it goes back as is. */
  pocCreditLineId: string | null;
}

export interface InvoiceDraft {
  /** From and Currency (business-entities mock, frame 4): both can change while it's a draft. */
  businessId: string;
  currency: string;
  templateId: string;
  dueDate: string;
  billTo: BillTo;
  notes: string;
  applySeal: boolean;
  bankAccountIds: string[];
  paymentLinkIds: string[];
  lines: LineDraft[];
}

let nextLineKey = 1;
export const newLineKey = () => nextLineKey++;

export function draftFromInvoice(invoice: Invoice): InvoiceDraft {
  return {
    businessId: invoice.businessId,
    currency: invoice.currency,
    templateId: invoice.templateId,
    dueDate: invoice.dueDate,
    billTo: invoice.billTo,
    notes: invoice.notes,
    applySeal: invoice.applySeal,
    bankAccountIds: invoice.paymentMethods.bankAccountIds,
    paymentLinkIds: invoice.paymentMethods.paymentLinkIds,
    lines: (invoice.lines ?? []).map((l) => ({
      key: newLineKey(),
      description: l.description,
      quantity: String(l.quantityMilli / 1000),
      price: amountInputText(l.unitPriceMinor, invoice.currency),
      discount: discountInputText(l, invoice.currency),
      taxRateIds: l.taxRateIds,
      pocCreditLineId: l.pocCreditLineId ?? null,
    })),
  };
}

/** Each line's typed quantity, price and discount as numbers; null where it isn't one. */
export function parsedLines(draft: InvoiceDraft, currency: string) {
  return draft.lines.map((l) => ({
    quantityMilli: parseQuantity(l.quantity),
    unitPriceMinor: parseSignedMoney(l.price, currency),
    discount: parseDiscount(l.discount, currency),
    taxRateIds: l.taxRateIds,
  }));
}

/** The PUT body for a draft, or the first thing a person has to fix. */
export function draftRequestBody(draft: InvoiceDraft, invoice: Pick<Invoice, "version">): { body: Record<string, unknown> } | { error: string } {
  // Prices keep the figures typed when the currency changes, read in the new currency.
  const parsed = parsedLines(draft, draft.currency);
  const bad = parsed.findIndex((p) => p.quantityMilli === null || p.unitPriceMinor === null);
  if (bad >= 0) return { error: `Line ${bad + 1}: quantity and price must be numbers, like 2 or 1250.50.` };
  const badDiscount = parsed.findIndex((p) => p.discount === null);
  if (badDiscount >= 0) return { error: `Line ${badDiscount + 1}: enter the discount as a percentage, like 10%, or an amount, like 500.` };
  return {
    body: {
      version: invoice.version,
      businessId: draft.businessId,
      currency: draft.currency,
      templateId: draft.templateId,
      dueDate: draft.dueDate,
      // Half-filled tax ID rows are dropped rather than refused.
      billTo: { ...draft.billTo, taxIds: draft.billTo.taxIds.filter((t) => t.label.trim() && t.value.trim()) },
      paymentMethods: { bankAccountIds: draft.bankAccountIds, paymentLinkIds: draft.paymentLinkIds },
      notes: draft.notes,
      applySeal: draft.applySeal,
      lines: draft.lines.map((l, i) => ({ description: l.description, quantityMilli: parsed[i]!.quantityMilli!, unitPriceMinor: parsed[i]!.unitPriceMinor!, ...parsed[i]!.discount!, taxRateIds: l.taxRateIds, pocCreditLineId: l.pocCreditLineId })),
    },
  };
}
