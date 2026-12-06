import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type BusinessProfile, profileName } from "../../lib/business-profiles";
import type { BankAccount } from "../../lib/invoices";
import { ConfirmSheet, DefaultPick, EmptyRow, FaintNote, type PaneRun, SectionTitle, SheetActions } from "./pane-bits";

// A business profile's Bank accounts tab (business-entities mock, frames 2b and 2c): any number of accounts, in
// any turned-on currency, one default per currency. Bank accounts lived in Settings › Payment methods before
// profiles; online payment stays there, for every profile.

interface BankForm {
  currency: string;
  bankName: string;
  label: string;
  holder: string;
  /** The mock's one "IBAN or account number" field; stored as whichever it is (see splitAccountNumber). */
  number: string;
  swift: string;
  /** Offered on invoices. Only the Edit sheet shows it (as the sheet before profiles did): a new account is on. */
  enabled: boolean;
}

const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/;

/** An IBAN goes to the IBAN column, anything else to the account number, so invoices print the right label. */
function splitAccountNumber(number: string): { iban: string; accountNumber: string } {
  const compact = number.replace(/\s+/g, "").toUpperCase();
  return IBAN.test(compact) ? { iban: number.trim(), accountNumber: "" } : { iban: "", accountNumber: number.trim() };
}

/** "First Example Bank, operating": the bank, then our own name for the account (mock frame 2b). */
const accountTitle = (b: BankAccount) => (b.bankName && b.bankName !== b.label ? `${b.bankName}, ${b.label}` : b.label);

/** "000123456789, FEXBUS33": the account number or IBAN, then SWIFT. */
function accountLine(b: BankAccount): string {
  const line = [b.iban || b.accountNumber, b.swift].filter(Boolean).join(", ") || "No account details yet";
  return b.enabled ? line : `${line}. Off: not offered on invoices`;
}

export function ProfileBankAccounts({ profile, currencies, run }: { profile: BusinessProfile; currencies: string[]; run: PaneRun }) {
  const [banks, setBanks] = useState<BankAccount[] | null>(null);
  const [editing, setEditing] = useState<{ account: BankAccount | null; form: BankForm } | null>(null);
  const [deleting, setDeleting] = useState<BankAccount | null>(null);

  const load = useCallback(async () => {
    const res = await api<{ bankAccounts: BankAccount[] }>("GET", `/api/billing/bank-accounts?business=${encodeURIComponent(profile.id)}`);
    setBanks(res.bankAccounts);
  }, [profile.id]);
  useEffect(() => {
    void run(load, { quiet: true });
  }, [run, load]);

  /** Every change here reloads this tab's own list as well as the page. */
  const change = (action: () => Promise<unknown>) =>
    run(async () => {
      try {
        await action();
      } finally {
        await load();
      }
    });

  const add = () =>
    setEditing({
      account: null,
      form: {
        currency: currencies.includes(profile.defaultCurrency) ? profile.defaultCurrency : (currencies[0] ?? ""),
        bankName: "",
        label: "",
        holder: profile.legalName,
        number: "",
        swift: "",
        enabled: true,
      },
    });
  const edit = (b: BankAccount) =>
    setEditing({
      account: b,
      form: {
        currency: b.currency,
        bankName: b.bankName,
        label: b.label,
        holder: b.holder,
        number: b.iban || b.accountNumber,
        swift: b.swift,
        enabled: b.enabled,
      },
    });

  return (
    <>
      <p>An invoice from this entity shows its default account for the invoice's currency. Untick it on the invoice, or tick another, per invoice.</p>
      <SectionTitle addLabel="Add bank account" onAdd={add}>
        Bank accounts
      </SectionTitle>
      <div className="list gap-s" aria-label="Bank accounts">
        {banks?.length === 0 && <EmptyRow>No bank accounts yet. Add one for each currency you invoice in.</EmptyRow>}
        {banks?.map((b) => (
          <div className="item" key={b.id}>
            <span className={b.enabled ? "code" : "code faint"}>{b.currency}</span>
            <span className="grow">
              <b>{accountTitle(b)}</b>
              <span>{accountLine(b)}</span>
            </span>
            <DefaultPick
              group={`default-bank-${b.currency}`}
              label={`Default for ${b.currency}`}
              checked={b.isDefault}
              onPick={() => void change(() => api("PATCH", `/api/billing/bank-accounts/${b.id}`, { isDefault: true }))}
            />
            <button className="btn quiet icon" type="button" aria-label={`Edit ${accountTitle(b)}`} title="Edit" onClick={() => edit(b)}>
              <Icon name="pencil" />
            </button>
            <button
              className="btn quiet icon del"
              type="button"
              aria-label={`Delete ${accountTitle(b)}`}
              title="Delete"
              onClick={() => setDeleting(b)}
            >
              <Icon name="trash" />
            </button>
          </div>
        ))}
      </div>
      <FaintNote gap>Stripe and other online payment links stay in Settings › Payment methods, for every entity.</FaintNote>

      <BankSheet
        editing={editing}
        profile={profile}
        currencies={currencies}
        onClose={() => setEditing(null)}
        onSave={(account, form) => {
          const { number, ...rest } = form;
          // An edit that leaves the number as shown keeps both stored columns (some accounts carry an IBAN and an
          // account number); a changed one is stored as whichever it is.
          const unchanged = account !== null && number === (account.iban || account.accountNumber);
          const fields = unchanged ? rest : { ...rest, ...splitAccountNumber(number) };
          return change(() =>
            account
              ? // Currency is fixed once an account exists: drafts already point at it.
                api("PATCH", `/api/billing/bank-accounts/${account.id}`, { ...fields, currency: undefined })
              : api("POST", "/api/billing/bank-accounts", { ...fields, businessId: profile.id, bankAddress: "", routingCode: "" }),
          );
        }}
      />
      <ConfirmSheet
        open={deleting !== null}
        title={`Delete ${deleting ? accountTitle(deleting) : ""}?`}
        sub="Invoices already sent keep it."
        confirmLabel="Delete account"
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && void change(() => api("DELETE", `/api/billing/bank-accounts/${deleting.id}`))}
      />
    </>
  );
}

/** Add bank account (mock frame 2c), and Edit in the same rows. */
function BankSheet({
  editing,
  profile,
  currencies,
  onClose,
  onSave,
}: {
  editing: { account: BankAccount | null; form: BankForm } | null;
  profile: BusinessProfile;
  currencies: string[];
  onClose: () => void;
  onSave: (account: BankAccount | null, form: BankForm) => Promise<boolean>;
}) {
  const [form, setForm] = useState<BankForm | null>(editing?.form ?? null);
  useEffect(() => setForm(editing?.form ?? null), [editing]);
  const set = (patch: Partial<BankForm>) => form && setForm({ ...form, ...patch });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (editing && form && (await onSave(editing.account, { ...form, label: form.label.trim() }))) onClose();
  }

  const adding = editing?.account === null;
  return (
    <Sheet
      open={editing !== null}
      title={adding ? "Add bank account" : "Edit bank account"}
      sub={`Shown on ${profileName(profile)}'s invoices in this currency.`}
      onClose={onClose}
    >
      {editing && form && (
        <form onSubmit={submit}>
          <div className="field-row sheet-rows">
            <label htmlFor="ab-cur">Currency</label>
            <select id="ab-cur" value={form.currency} disabled={!adding} required onChange={(e) => set({ currency: e.target.value })}>
              {/* Only turned-on currencies (Settings › Currencies); an existing account keeps its own. */}
              {[...new Set([...(adding ? [] : [form.currency]), ...currencies])].map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
            <label htmlFor="ab-bank">Bank</label>
            <input id="ab-bank" value={form.bankName} maxLength={200} onChange={(e) => set({ bankName: e.target.value })} />
            <label htmlFor="ab-name">Name on our side</label>
            <input
              id="ab-name"
              value={form.label}
              maxLength={80}
              required
              autoFocus
              placeholder={`${form.currency} account`}
              onChange={(e) => set({ label: e.target.value })}
            />
            <label htmlFor="ab-holder">Account holder</label>
            <input id="ab-holder" value={form.holder} maxLength={200} onChange={(e) => set({ holder: e.target.value })} />
            <label htmlFor="ab-iban">IBAN or account number</label>
            <input id="ab-iban" className="num" value={form.number} maxLength={60} onChange={(e) => set({ number: e.target.value })} />
            <label htmlFor="ab-swift">SWIFT / BIC</label>
            <input id="ab-swift" className="num" value={form.swift} maxLength={20} onChange={(e) => set({ swift: e.target.value })} />
          </div>
          {!adding && (
            <label className="check-row" style={{ marginBottom: 14 }}>
              <input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
              Offer on invoices
            </label>
          )}
          <p className="note">Need another currency? Turn it on in Settings › Currencies first.</p>
          <SheetActions submitLabel={adding ? "Add bank account" : "Save bank account"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}
