import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type TaxId, type TaxRate, rateLabel } from "../../lib/invoices";

const inputStyle = { height: 30, border: "1px solid var(--line-strong)", borderRadius: 6, padding: "0 10px" } as const;

/** Admin and Accounts: the tax rates lines can carry, and our own tax registrations printed on invoices. */
export function TaxPane() {
  const [rates, setRates] = useState<TaxRate[] | null>(null);
  const [taxIds, setTaxIds] = useState<TaxId[] | null>(null);
  const [rateName, setRateName] = useState("");
  const [ratePercent, setRatePercent] = useState("");
  const [idLabel, setIdLabel] = useState("");
  const [idValue, setIdValue] = useState("");
  const [error, setError] = useState("");

  const load = async () => {
    const [r, t] = await Promise.all([api<{ taxRates: TaxRate[] }>("GET", "/api/billing/tax-rates"), api<{ taxIds: TaxId[] }>("GET", "/api/billing/tax-ids")]);
    setRates(r.taxRates);
    setTaxIds(t.taxIds);
  };

  useEffect(() => {
    load().catch((e) => setError(errorMessage(e)));
  }, []);

  async function run(change: () => Promise<unknown>) {
    setError("");
    try {
      await change();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function addRate(event: FormEvent) {
    event.preventDefault();
    const percent = Number(ratePercent.replace(",", "."));
    if (!rateName.trim() || !Number.isFinite(percent) || percent < 0 || percent > 100) return setError("Give the rate a name and a percent between 0 and 100, like VAT and 5.");
    void run(async () => {
      await api("POST", "/api/billing/tax-rates", { name: rateName.trim(), ratePercent: percent, isDefault: rates?.length === 0 });
      setRateName("");
      setRatePercent("");
    });
  }

  function addTaxId(event: FormEvent) {
    event.preventDefault();
    if (!idLabel.trim() || !idValue.trim()) return setError("Enter both the label, like TRN, and the number.");
    void run(async () => {
      await api("POST", "/api/billing/tax-ids", { label: idLabel.trim(), value: idValue.trim(), showOnInvoice: true });
      setIdLabel("");
      setIdValue("");
    });
  }

  if (!rates || !taxIds) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Tax</h3>
      </div>
      <p>The rates an invoice line can carry. The default is ticked on new lines. Each tax is worked out per line and rounded to the cent.</p>
      <div className="list" aria-label="Tax rates">
        {rates.length === 0 && (
          <div className="item">
            <span className="grow faint">No tax rates. Invoices go out without tax until you add one.</span>
          </div>
        )}
        {rates.map((r) => (
          <div className="item" key={r.id}>
            <span className="grow">
              <b>{rateLabel(r)}</b>
            </span>
            <label className="pill defpick">
              <input type="radio" name="default-rate" checked={r.isDefault} onChange={() => void run(() => api("PATCH", `/api/billing/tax-rates/${r.id}`, { isDefault: true }))} />
              Default
            </label>
            <button className="btn quiet" type="button" aria-label={`Remove ${rateLabel(r)}`} onClick={() => void run(() => api("DELETE", `/api/billing/tax-rates/${r.id}`))}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <form onSubmit={addRate} style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        <input aria-label="Rate name" placeholder="Name, like VAT" value={rateName} maxLength={40} onChange={(e) => setRateName(e.target.value)} style={{ ...inputStyle, width: 160 }} />
        <input aria-label="Percent" placeholder="%" inputMode="decimal" value={ratePercent} onChange={(e) => setRatePercent(e.target.value)} style={{ ...inputStyle, width: 70 }} />
        <button className="btn" type="submit">
          Add rate
        </button>
      </form>
      <p className="faint" style={{ fontSize: ".78rem", marginTop: 10 }}>
        Removing a rate leaves invoices already sent as they are.
      </p>

      <p className="section-title" style={{ marginTop: 28 }}>
        Our tax registrations
      </p>
      <div className="list" aria-label="Our tax IDs">
        {taxIds.length === 0 && (
          <div className="item">
            <span className="grow faint">None yet. Add your VAT, GST or TRN number to print it on invoices.</span>
          </div>
        )}
        {taxIds.map((t) => (
          <div className="item" key={t.id}>
            <span className="code">{t.label}</span>
            <span className="grow">
              <b className="num">{t.value}</b>
            </span>
            <input
              type="checkbox"
              className="switch"
              checked={t.showOnInvoice}
              aria-label={`Print ${t.label} on invoices`}
              onChange={(e) => void run(() => api("PATCH", `/api/billing/tax-ids/${t.id}`, { showOnInvoice: e.target.checked }))}
            />
            <button className="btn quiet" type="button" aria-label={`Remove ${t.label}`} onClick={() => void run(() => api("DELETE", `/api/billing/tax-ids/${t.id}`))}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <form onSubmit={addTaxId} style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        <input aria-label="Tax ID label" placeholder="Label, like TRN" value={idLabel} maxLength={60} onChange={(e) => setIdLabel(e.target.value)} style={{ ...inputStyle, width: 140 }} />
        <input aria-label="Tax ID number" placeholder="Number" value={idValue} maxLength={80} onChange={(e) => setIdValue(e.target.value)} style={{ ...inputStyle, width: 220 }} />
        <button className="btn" type="submit">
          Add
        </button>
      </form>
      {error && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
    </div>
  );
}
