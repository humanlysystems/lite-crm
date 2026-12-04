import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import type { BankAccount, PaymentLink } from "../../lib/invoices";

type BankFields = Omit<BankAccount, "id" | "isDefault" | "enabled">;
const EMPTY_BANK: BankFields = { currency: "", label: "", holder: "", bankName: "", bankAddress: "", iban: "", swift: "", accountNumber: "", routingCode: "" };
const BANK_FIELDS: { key: Exclude<keyof BankFields, "currency">; label: string; required?: boolean }[] = [
  { key: "label", label: "Name in the app", required: true },
  { key: "holder", label: "Account holder" },
  { key: "bankName", label: "Bank" },
  { key: "bankAddress", label: "Bank address" },
  { key: "iban", label: "IBAN" },
  { key: "swift", label: "SWIFT / BIC" },
  { key: "accountNumber", label: "Account number" },
  { key: "routingCode", label: "Routing or sort code" },
];

/** Admin and Accounts: bank accounts (one default per currency) and payment links that invoices can show. */
export function PaymentDetailsPane() {
  const currencies = useCurrencies();
  const [banks, setBanks] = useState<BankAccount[] | null>(null);
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; fields: BankFields } | null>(null);
  const [linkName, setLinkName] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [error, setError] = useState("");

  const load = async () => {
    const [b, l] = await Promise.all([api<{ bankAccounts: BankAccount[] }>("GET", "/api/billing/bank-accounts"), api<{ paymentLinks: PaymentLink[] }>("GET", "/api/billing/payment-links")]);
    setBanks(b.bankAccounts);
    setLinks(l.paymentLinks);
  };

  useEffect(() => {
    load().catch((e) => setError(errorMessage(e)));
  }, []);

  async function run(change: () => Promise<unknown>) {
    setError("");
    try {
      await change();
      await load();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  }

  async function saveBank(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const { id, fields } = editing;
    // Currency is fixed once an account exists: invoices already point at it.
    const ok = await run(() => (id ? api("PATCH", `/api/billing/bank-accounts/${id}`, { ...fields, currency: undefined }) : api("POST", "/api/billing/bank-accounts", fields)));
    if (ok) setEditing(null);
  }

  function addLink(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await api("POST", "/api/billing/payment-links", { name: linkName.trim(), url: linkUrl.trim() });
      setLinkName("");
      setLinkUrl("");
    });
  }

  if (!banks || !links) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Payment details</h3>
        <button className="btn" type="button" onClick={() => setEditing({ id: null, fields: { ...EMPTY_BANK, currency: currencies?.default ?? "USD" } })}>
          Add bank account
        </button>
      </div>
      <p>How customers pay you. Each invoice shows the accounts in its currency that you tick on it; the default is ticked for you.</p>
      <div className="list" aria-label="Bank accounts">
        {banks.length === 0 && (
          <div className="item">
            <span className="grow faint">No bank accounts yet.</span>
          </div>
        )}
        {banks.map((b) => (
          <div className="item" key={b.id}>
            <span className="code">{b.currency}</span>
            <span className="grow">
              <b>{b.label}</b>
              <span>{[b.bankName, b.iban || b.accountNumber].filter(Boolean).join(", ")}</span>
            </span>
            <label className="pill defpick">
              <input type="radio" name={`default-${b.currency}`} checked={b.isDefault} onChange={() => void run(() => api("PATCH", `/api/billing/bank-accounts/${b.id}`, { isDefault: true }))} />
              Default
            </label>
            <button className="btn quiet" type="button" onClick={() => setEditing({ id: b.id, fields: { currency: b.currency, label: b.label, holder: b.holder, bankName: b.bankName, bankAddress: b.bankAddress, iban: b.iban, swift: b.swift, accountNumber: b.accountNumber, routingCode: b.routingCode } })}>
              Edit
            </button>
            <input
              type="checkbox"
              className="switch"
              checked={b.enabled}
              aria-label={`Offer ${b.label}`}
              onChange={(e) => void run(() => api("PATCH", `/api/billing/bank-accounts/${b.id}`, { enabled: e.target.checked }))}
            />
          </div>
        ))}
      </div>

      <p className="section-title" style={{ marginTop: 28 }}>
        Payment links
      </p>
      <div className="list" aria-label="Payment links">
        {links.length === 0 && (
          <div className="item">
            <span className="grow faint">No payment links. Add a checkout page from your payment provider to show it on invoices.</span>
          </div>
        )}
        {links.map((l) => (
          <div className="item" key={l.id}>
            <span className="grow">
              <b>{l.name}</b>
              <span>{l.url}</span>
            </span>
            <button className="btn quiet" type="button" aria-label={`Remove ${l.name}`} onClick={() => void run(() => api("DELETE", `/api/billing/payment-links/${l.id}`))}>
              Remove
            </button>
            <input type="checkbox" className="switch" checked={l.enabled} aria-label={`Offer ${l.name}`} onChange={(e) => void run(() => api("PATCH", `/api/billing/payment-links/${l.id}`, { enabled: e.target.checked }))} />
          </div>
        ))}
      </div>
      <form onSubmit={addLink} style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        <input aria-label="Link name" placeholder="Name, like Pay by card" value={linkName} maxLength={80} required onChange={(e) => setLinkName(e.target.value)} className="inline-input" style={{ width: 180 }} />
        <input aria-label="Link address" type="url" placeholder="https://" value={linkUrl} maxLength={500} required onChange={(e) => setLinkUrl(e.target.value)} className="inline-input" style={{ width: 280 }} />
        <button className="btn" type="submit">
          Add link
        </button>
      </form>
      {error && !editing && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}

      <Sheet open={editing !== null} title={editing?.id ? "Edit bank account" : "Add bank account"} sub="Printed on invoices exactly as typed." onClose={() => setEditing(null)}>
        {editing && (
          <form onSubmit={saveBank}>
            <div className="dlg-field">
              <label htmlFor="bank-currency">Currency</label>
              <select id="bank-currency" value={editing.fields.currency} disabled={editing.id !== null} onChange={(e) => setEditing({ ...editing, fields: { ...editing.fields, currency: e.target.value } })}>
                {[...new Set([editing.fields.currency, ...(currencies?.enabled ?? [])])].map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
            {BANK_FIELDS.map((f) => (
              <label className="dlg-field" key={f.key}>
                {f.label}
                <input value={editing.fields[f.key]} required={f.required} maxLength={f.key === "bankAddress" ? 500 : 200} onChange={(e) => setEditing({ ...editing, fields: { ...editing.fields, [f.key]: e.target.value } })} />
              </label>
            ))}
            {error && <p className="err">{error}</p>}
            <div className="dlg-actions">
              <button className="btn" type="button" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="btn primary" type="submit">
                Save
              </button>
            </div>
          </form>
        )}
      </Sheet>
    </div>
  );
}
