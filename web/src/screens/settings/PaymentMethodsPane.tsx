import { type FormEvent, Fragment, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import type { BankAccount, PaymentLink } from "../../lib/invoices";
import { DefaultPick, FaintNote, PaneHead, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions, withoutScheme } from "./pane-bits";

type BankFields = Omit<BankAccount, "id" | "isDefault">;
const EMPTY_BANK: BankFields = {
  currency: "",
  label: "",
  holder: "",
  bankName: "",
  bankAddress: "",
  iban: "",
  swift: "",
  accountNumber: "",
  routingCode: "",
  enabled: true,
};
const BANK_FIELDS: { key: Exclude<keyof BankFields, "currency" | "enabled">; label: string; required?: boolean }[] = [
  { key: "label", label: "Name in the app", required: true },
  { key: "holder", label: "Account holder" },
  { key: "bankName", label: "Bank" },
  { key: "bankAddress", label: "Bank address" },
  { key: "iban", label: "IBAN" },
  { key: "swift", label: "SWIFT / BIC" },
  { key: "accountNumber", label: "Account number" },
  { key: "routingCode", label: "Routing or sort code" },
];

interface StripeState {
  configured: boolean;
  enabled: boolean;
}

/** "AE070331234567890123456" → "AE07 •••• 3456", as the mock shows a number in a list row. */
export function maskedNumber(value: string): string {
  const compact = value.replace(/\s+/g, "");
  return compact.length <= 8 ? compact : `${compact.slice(0, 4)} •••• ${compact.slice(-4)}`;
}

/** "IBAN AE07 •••• 3456, SWIFT GCBKAEAD". Full numbers are in the Edit sheet. */
function bankDetail(b: BankAccount): string {
  const number = b.iban ? `IBAN ${maskedNumber(b.iban)}` : b.accountNumber ? `Account ${maskedNumber(b.accountNumber)}` : "";
  return [b.bankName && b.label !== b.bankName ? b.bankName : "", number, b.swift && `SWIFT ${b.swift}`].filter(Boolean).join(", ") || "No account details yet";
}

const fieldsOf = ({ id: _id, isDefault: _default, ...fields }: BankAccount): BankFields => fields;

export type PaymentTab = "bank-accounts" | "online";

/**
 * Settings › Payment methods (Admin and Accounts; the server checks): Bank accounts, one default per currency,
 * and Online payment (M:1726-1741), a tab each.
 */
export function PaymentMethodsPane({ tab }: { tab: PaymentTab }) {
  const currencies = useCurrencies();
  const [banks, setBanks] = useState<BankAccount[] | null>(null);
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [stripe, setStripe] = useState<StripeState | null>(null);
  const [editingBank, setEditingBank] = useState<{ id: string | null; fields: BankFields } | null>(null);
  const [editingLink, setEditingLink] = useState<PaymentLink | "new" | null>(null);

  const load = useCallback(async () => {
    const [b, l, s] = await Promise.all([
      api<{ bankAccounts: BankAccount[] }>("GET", "/api/billing/bank-accounts"),
      api<{ paymentLinks: PaymentLink[] }>("GET", "/api/billing/payment-links"),
      api<StripeState>("GET", "/api/billing/stripe"),
    ]);
    setBanks(b.bankAccounts);
    setLinks(l.paymentLinks);
    setStripe(s);
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  if (!banks || !links || !stripe) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  const addBank = (currency: string) => setEditingBank({ id: null, fields: { ...EMPTY_BANK, currency } });
  // Currencies that are on but have no account: their invoices show only online payment.
  const withoutAccount = (currencies?.enabled ?? []).filter((code) => !banks.some((b) => b.currency === code));

  return (
    <div className="pane">
      <PaneHead />
      {tab === "bank-accounts" && (
        <p>Each bank account belongs to one currency. An invoice shows the default account for its currency, plus every online method that's on.</p>
      )}
      {errorNote}
      {/* A:1728, 1736: each list has its content heading with a quiet Add in it, not a primary in the page head. */}
      {tab === "bank-accounts" && (
        <>
          <SectionTitle addLabel="Add bank account" onAdd={() => addBank(currencies?.default ?? "USD")}>
            Bank accounts
          </SectionTitle>
          <div className="list gap-s" aria-label="Bank accounts">
            {banks.map((b) => (
              <div className="item" key={b.id}>
                <span className={b.enabled ? "code" : "code faint"}>{b.currency}</span>
                <span className="grow">
                  <b>{b.label}</b>
                  <span>
                    {bankDetail(b)}
                    {b.enabled ? "" : ". Off: not offered on invoices"}
                  </span>
                </span>
                <DefaultPick
                  group={`default-bank-${b.currency}`}
                  label={`Default for ${b.currency}`}
                  checked={b.isDefault}
                  onPick={() => void run(() => api("PATCH", `/api/billing/bank-accounts/${b.id}`, { isDefault: true }))}
                />
                <button className="btn quiet" type="button" aria-label={`Edit ${b.label}`} onClick={() => setEditingBank({ id: b.id, fields: fieldsOf(b) })}>
                  Edit
                </button>
              </div>
            ))}
            {withoutAccount.map((code) => (
              <div className="item" key={code}>
                <span className="code faint">{code}</span>
                <span className="grow">
                  <b className="faint" style={{ fontWeight: 500 }}>
                    No account
                  </b>
                  <span>{code} invoices show only online payment</span>
                </span>
                <button className="btn quiet" type="button" aria-label={`Add ${code} bank account`} onClick={() => addBank(code)}>
                  Add
                </button>
              </div>
            ))}
          </div>
          {/* Owner decision 2026-12-05: Accounts keep full access too, so the mock's "Only Admins" is reworded. */}
          <FaintNote>Only Admins and Accounts can see full account numbers or change them. Changes are logged.</FaintNote>
        </>
      )}

      {tab === "online" && (
        <>
          <SectionTitle addLabel="Add online method" onAdd={() => setEditingLink("new")}>
            Online payment
          </SectionTitle>
          <div className="list" aria-label="Online payment">
            <label className="item">
              <span className="grow">
                <b>Stripe</b>
                <span>
                  {stripe.configured
                    ? "Card and bank debit. Paid invoices are marked paid automatically."
                    : "Not set up. Card payment needs the Stripe keys, set as Worker secrets when deploying."}
                </span>
              </span>
              <span className="pill">{stripe.configured ? "Connected" : "Not connected"}</span>
              {stripe.configured && (
                <input
                  type="checkbox"
                  className="switch"
                  checked={stripe.enabled}
                  aria-label="Stripe"
                  onChange={(e) => void run(() => api("PUT", "/api/billing/stripe", { enabled: e.target.checked }))}
                />
              )}
            </label>
            {links.map((l) => (
              <div className="item" key={l.id}>
                <span className="grow">
                  <b>{l.name}</b>
                  <span className="num">{withoutScheme(l.url)}. Printed as a "Pay online" link; mark paid by hand.</span>
                </span>
                <button className="btn quiet" type="button" aria-label={`Edit ${l.name}`} onClick={() => setEditingLink(l)}>
                  Edit
                </button>
                <button
                  className="btn quiet"
                  type="button"
                  aria-label={`Remove ${l.name}`}
                  onClick={() => void run(() => api("DELETE", `/api/billing/payment-links/${l.id}`))}
                >
                  Remove
                </button>
                <input
                  type="checkbox"
                  className="switch"
                  checked={l.enabled}
                  aria-label={l.name}
                  onChange={(e) => void run(() => api("PATCH", `/api/billing/payment-links/${l.id}`, { enabled: e.target.checked }))}
                />
              </div>
            ))}
          </div>
          <FaintNote>
            Stripe keys are Worker secrets set when deploying; they're never shown or stored here. A payment link is any URL from your provider (PayPal,
            Razorpay, Wise and others); Lite CRM can't see whether it was paid.
          </FaintNote>
        </>
      )}

      <BankSheet
        editing={editingBank}
        currencies={currencies?.enabled ?? []}
        onClose={() => setEditingBank(null)}
        onSave={(id, fields) =>
          // Currency is fixed once an account exists: invoices already point at it.
          run(() =>
            id ? api("PATCH", `/api/billing/bank-accounts/${id}`, { ...fields, currency: undefined }) : api("POST", "/api/billing/bank-accounts", fields),
          )
        }
        onRemove={(id) => void run(() => api("DELETE", `/api/billing/bank-accounts/${id}`))}
      />
      <OnlineMethodSheet
        target={editingLink}
        stripeConfigured={stripe.configured}
        onClose={() => setEditingLink(null)}
        onSave={(target, body) =>
          run(() => (target === "new" ? api("POST", "/api/billing/payment-links", body) : api("PATCH", `/api/billing/payment-links/${target.id}`, body)))
        }
      />
    </div>
  );
}

function BankSheet({
  editing,
  currencies,
  onClose,
  onSave,
  onRemove,
}: {
  editing: { id: string | null; fields: BankFields } | null;
  currencies: string[];
  onClose: () => void;
  onSave: (id: string | null, fields: BankFields) => Promise<boolean>;
  onRemove: (id: string) => void;
}) {
  const [fields, setFields] = useState<BankFields | null>(editing?.fields ?? null);
  useEffect(() => setFields(editing?.fields ?? null), [editing]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (editing && fields && (await onSave(editing.id, fields))) onClose();
  }

  return (
    <Sheet open={editing !== null} title={editing?.id ? "Edit bank account" : "Add bank account"} sub="Printed on invoices exactly as typed." onClose={onClose}>
      {editing && fields && (
        <form onSubmit={submit}>
          {/* The mock's add sheet (A:1905-1909): label left, compact field right, as the online method sheet. */}
          <div className="field-row sheet-rows">
            <label htmlFor="bank-currency">Currency</label>
            <select
              id="bank-currency"
              value={fields.currency}
              disabled={editing.id !== null}
              onChange={(e) => setFields({ ...fields, currency: e.target.value })}
            >
              {[...new Set([fields.currency, ...currencies])].map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
            {BANK_FIELDS.map((f) => (
              <Fragment key={f.key}>
                <label htmlFor={`bank-${f.key}`}>{f.label}</label>
                <input
                  id={`bank-${f.key}`}
                  value={fields[f.key]}
                  required={f.required}
                  maxLength={f.key === "bankAddress" ? 500 : 200}
                  onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })}
                />
              </Fragment>
            ))}
          </div>
          <label className="check-row" style={{ marginBottom: 14 }}>
            <input type="checkbox" checked={fields.enabled} onChange={(e) => setFields({ ...fields, enabled: e.target.checked })} />
            Offer on invoices
          </label>
          {editing.id && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button
                className="btn quiet"
                type="button"
                onClick={() => {
                  onRemove(editing.id!);
                  onClose();
                }}
              >
                Remove account
              </button>{" "}
              <span className="faint">Invoices already sent keep it.</span>
            </p>
          )}
          <SheetActions submitLabel={editing.id ? "Save account" : "Add account"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

/** "Add online method" (M:1906-1916): a payment link from any provider. Stripe is listed, but comes from deployment. */
function OnlineMethodSheet({
  target,
  stripeConfigured,
  onClose,
  onSave,
}: {
  target: PaymentLink | "new" | null;
  stripeConfigured: boolean;
  onClose: () => void;
  onSave: (target: PaymentLink | "new", body: { name: string; url: string }) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!target) return;
    setName(target === "new" ? "" : target.name);
    setUrl(target === "new" ? "" : target.url);
  }, [target]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (target && (await onSave(target, { name: name.trim(), url: url.trim() }))) onClose();
  }

  const adding = target === "new";
  return (
    <Sheet
      open={target !== null}
      title={adding ? "Add online method" : "Edit online method"}
      sub="Any link from your provider, such as PayPal, Razorpay or Wise. Shown on invoices beside the bank details."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        {/* The mock's two-column label and field rows (M:1905-1909). */}
        <div className="field-row sheet-rows">
          <label htmlFor="om-kind">Type</label>
          <select id="om-kind" value="link" disabled={!adding} onChange={() => undefined}>
            <option value="link">Payment link</option>
            <option value="stripe" disabled>
              {stripeConfigured ? "Stripe (connected)" : "Stripe (set up when deploying)"}
            </option>
          </select>
          <label htmlFor="om-name">Name on invoice</label>
          <input id="om-name" value={name} maxLength={80} required autoFocus placeholder="Razorpay payment link" onChange={(e) => setName(e.target.value)} />
          <label htmlFor="om-url">Link</label>
          <input id="om-url" type="url" value={url} maxLength={500} required placeholder="https://" onChange={(e) => setUrl(e.target.value)} />
        </div>
        <SheetActions submitLabel={adding ? "Add method" : "Save method"} onCancel={onClose} />
      </form>
    </Sheet>
  );
}
