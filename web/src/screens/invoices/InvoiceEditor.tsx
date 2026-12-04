import { type FormEvent, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type BillTo, type BillingLists, type Invoice, draftTotals, parseQuantity, rateLabel } from "../../lib/invoices";
import { formatMoney, parseMoney, toInputValue } from "../../lib/money";

/** A line as typed: quantity and price stay text until Save so "1." or "12,5" don't fight the cursor. */
interface LineDraft {
  key: number;
  description: string;
  quantity: string;
  price: string;
  taxRateIds: string[];
}

let nextKey = 1;

function toLineDrafts(invoice: Invoice): LineDraft[] {
  return (invoice.lines ?? []).map((l) => ({
    key: nextKey++,
    description: l.description,
    quantity: String(l.quantityMilli / 1000),
    price: toInputValue(l.unitPriceMinor, invoice.currency),
    taxRateIds: l.taxRateIds,
  }));
}

/** The draft form: who it's for, the lines, how to pay. Save keeps it a draft; the page's Send button issues it. */
export function InvoiceEditor({ invoice, lists, onSaved }: { invoice: Invoice; lists: BillingLists; onSaved: (next: Invoice) => void }) {
  const [billTo, setBillTo] = useState<BillTo>(invoice.billTo);
  const [dueDate, setDueDate] = useState(invoice.dueDate);
  const [templateId, setTemplateId] = useState(invoice.templateId);
  const [notes, setNotes] = useState(invoice.notes);
  const [applySeal, setApplySeal] = useState(invoice.applySeal);
  const [bankIds, setBankIds] = useState(invoice.paymentMethods.bankAccountIds);
  const [linkIds, setLinkIds] = useState(invoice.paymentMethods.paymentLinkIds);
  const [lines, setLines] = useState<LineDraft[]>(() => toLineDrafts(invoice));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const isCredit = invoice.kind === "credit_note";

  const parsed = lines.map((l) => ({
    quantityMilli: parseQuantity(l.quantity),
    unitPriceMinor: parseMoney(l.price, invoice.currency),
    taxRateIds: l.taxRateIds,
  }));
  const totals = draftTotals(
    parsed.map((p) => ({ quantityMilli: p.quantityMilli ?? 0, unitPriceMinor: p.unitPriceMinor ?? 0, taxRateIds: p.taxRateIds })),
    lists.taxRates,
  );
  const banks = lists.bankAccounts.filter((b) => b.enabled && b.currency === invoice.currency);
  const links = lists.paymentLinks.filter((l) => l.enabled);

  const setLine = (key: number, patch: Partial<LineDraft>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  const defaultRates = lists.taxRates.filter((r) => r.isDefault).map((r) => r.id);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    const bad = parsed.findIndex((p) => p.quantityMilli === null || p.unitPriceMinor === null);
    if (bad >= 0) return setError(`Line ${bad + 1}: quantity and price must be numbers, like 2 or 1250.50.`);
    setSaving(true);
    try {
      const body = {
        version: invoice.version,
        templateId,
        dueDate,
        // Half-filled tax ID rows are dropped rather than refused.
        billTo: { ...billTo, taxIds: billTo.taxIds.filter((t) => t.label.trim() && t.value.trim()) },
        paymentMethods: { bankAccountIds: bankIds, paymentLinkIds: linkIds },
        notes,
        applySeal,
        lines: lines.map((l, i) => ({ description: l.description, quantityMilli: parsed[i]!.quantityMilli!, unitPriceMinor: parsed[i]!.unitPriceMinor!, taxRateIds: l.taxRateIds })),
      };
      const { invoice: next } = await api<{ invoice: Invoice }>("PUT", `/api/invoices/${invoice.id}`, body);
      onSaved(next);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} aria-label="Edit draft">
      <div className="editor-grid">
        <div>
          <p className="section-title">Bill to</p>
          <label className="dlg-field">
            Company or person
            <input value={billTo.name} maxLength={200} onChange={(e) => setBillTo({ ...billTo, name: e.target.value })} />
          </label>
          <label className="dlg-field">
            Attention of
            <input value={billTo.contactName} maxLength={200} onChange={(e) => setBillTo({ ...billTo, contactName: e.target.value })} />
          </label>
          <label className="dlg-field">
            Email it goes to
            <input type="email" value={billTo.email} maxLength={254} onChange={(e) => setBillTo({ ...billTo, email: e.target.value })} />
          </label>
          <label className="dlg-field">
            Address
            <textarea value={billTo.address} maxLength={1000} onChange={(e) => setBillTo({ ...billTo, address: e.target.value })} />
          </label>
          <TaxIdsEditor taxIds={billTo.taxIds} onChange={(taxIds) => setBillTo({ ...billTo, taxIds })} />
        </div>
        <div>
          <p className="section-title">Details</p>
          {!isCredit && (
            <label className="dlg-field">
              Due date
              <input type="date" value={dueDate} required onChange={(e) => setDueDate(e.target.value)} />
            </label>
          )}
          <div className="dlg-field">
            <label htmlFor="invoice-template">Template</label>
            <select id="invoice-template" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
              {lists.templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          {!isCredit && (
            <>
              <p className="section-title">How to pay</p>
              {banks.length === 0 && links.length === 0 && (
                <p className="faint" style={{ fontSize: ".8125rem", margin: "0 0 14px" }}>
                  No {invoice.currency} bank account or payment link yet. An Admin or Accounts person adds them in Settings.
                </p>
              )}
              {banks.map((b) => (
                <label key={b.id} className="check-row">
                  <input type="checkbox" checked={bankIds.includes(b.id)} onChange={(e) => setBankIds(toggle(bankIds, b.id, e.target.checked))} />
                  {b.label}
                </label>
              ))}
              {links.map((l) => (
                <label key={l.id} className="check-row">
                  <input type="checkbox" checked={linkIds.includes(l.id)} onChange={(e) => setLinkIds(toggle(linkIds, l.id, e.target.checked))} />
                  {l.name}
                </label>
              ))}
            </>
          )}
          {lists.seal.mode === "choose" && (
            <label className="check-row" style={{ marginTop: 10 }}>
              <input type="checkbox" checked={applySeal} onChange={(e) => setApplySeal(e.target.checked)} />
              Put the company seal on the PDF
            </label>
          )}
          <label className="dlg-field" style={{ marginTop: 14 }}>
            Notes on the invoice
            <textarea value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>
      </div>

      <p className="section-title">Lines</p>
      <table className="line-editor">
        <thead>
          <tr>
            <th>Description</th>
            <th style={{ width: 80 }}>Qty</th>
            <th style={{ width: 120 }}>Unit price</th>
            {lists.taxRates.length > 0 && <th style={{ width: 150 }}>Tax</th>}
            <th style={{ width: 110, textAlign: "right" }}>Amount</th>
            <th style={{ width: 30 }} />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={l.key}>
              <td className="line-desc">
                <textarea aria-label={`Line ${i + 1} description`} placeholder="Description" rows={1} value={l.description} maxLength={2000} onChange={(e) => setLine(l.key, { description: e.target.value })} />
              </td>
              <td className="num line-qty">
                <input aria-label={`Line ${i + 1} quantity`} placeholder="Qty" inputMode="decimal" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
              </td>
              <td className="num line-price">
                <input aria-label={`Line ${i + 1} unit price`} placeholder="Unit price" inputMode="decimal" value={l.price} onChange={(e) => setLine(l.key, { price: e.target.value })} />
              </td>
              {lists.taxRates.length > 0 && (
                <td className="line-taxes">
                  <div className="taxes">
                    {lists.taxRates.map((r) => (
                      <label key={r.id} className="check-row">
                        <input
                          type="checkbox"
                          aria-label={`Line ${i + 1} ${rateLabel(r)}`}
                          checked={l.taxRateIds.includes(r.id)}
                          onChange={(e) => setLine(l.key, { taxRateIds: toggle(l.taxRateIds, r.id, e.target.checked) })}
                        />
                        {rateLabel(r)}
                      </label>
                    ))}
                  </div>
                </td>
              )}
              <td className="num line-amount" style={{ textAlign: "right", paddingTop: 12 }}>
                {formatMoney(Math.round(((parsed[i]!.quantityMilli ?? 0) * (parsed[i]!.unitPriceMinor ?? 0)) / 1000), invoice.currency)}
              </td>
              <td className="line-remove">
                {lines.length > 1 && (
                  <button className="btn quiet" type="button" aria-label={`Remove line ${i + 1}`} style={{ height: 26, padding: "0 8px" }} onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>
                    ✕
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {lines.length < 100 && (
        <button
          className="btn quiet"
          type="button"
          style={{ marginTop: 8 }}
          onClick={() => setLines([...lines, { key: nextKey++, description: "", quantity: "1", price: "", taxRateIds: defaultRates }])}
        >
          Add line
        </button>
      )}

      <div className="totals-box" aria-label="Totals">
        <div>
          <span>Subtotal</span>
          <span className="num">{formatMoney(totals.subtotalMinor, invoice.currency)}</span>
        </div>
        {totals.taxes.map((t) => (
          <div key={`${t.name}${t.rateBp}`}>
            <span>{rateLabel(t)}</span>
            <span className="num">{formatMoney(t.amountMinor, invoice.currency)}</span>
          </div>
        ))}
        <div className="grand">
          <span>Total</span>
          <span className="num">{formatMoney(totals.totalMinor, invoice.currency)}</span>
        </div>
      </div>

      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
        <button className="btn primary" type="submit" disabled={saving}>
          {saving ? "Saving…" : "Save draft"}
        </button>
      </div>
    </form>
  );
}

/** The customer's tax registrations printed under their name. Copied onto the invoice, so later edits to the company don't change it. */
function TaxIdsEditor({ taxIds, onChange }: { taxIds: BillTo["taxIds"]; onChange: (next: BillTo["taxIds"]) => void }) {
  return (
    <div className="dlg-field">
      <span>Their tax IDs</span>
      {taxIds.map((t, i) => (
        <div key={i} style={{ display: "flex", gap: 6, marginTop: 4 }}>
          <input aria-label={`Tax ID ${i + 1} label`} placeholder="VAT" value={t.label} maxLength={60} style={{ width: 90 }} onChange={(e) => onChange(taxIds.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
          <input aria-label={`Tax ID ${i + 1} number`} value={t.value} maxLength={80} style={{ flex: 1 }} onChange={(e) => onChange(taxIds.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
          <button className="btn quiet" type="button" aria-label={`Remove tax ID ${i + 1}`} onClick={() => onChange(taxIds.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      {taxIds.length < 10 && (
        <button className="btn quiet" type="button" style={{ marginTop: 4, alignSelf: "flex-start" }} onClick={() => onChange([...taxIds, { label: "", value: "" }])}>
          Add tax ID
        </button>
      )}
    </div>
  );
}
