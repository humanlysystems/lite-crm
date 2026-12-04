import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

interface Numbering {
  prefix: string;
  creditPrefix: string;
  termsDays: number;
  nextNumber: number;
  nextCreditNumber: number;
}

/** "INV-" and 7 → "INV-0007", the same padding the Worker uses (src/invoices/billing-settings.ts). */
const sample = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

/** Admin and Accounts: number format, payment terms and where numbering continues from. Numbers only go up. */
export function NumberingPane() {
  const [saved, setSaved] = useState<Numbering | null>(null);
  const [form, setForm] = useState<Numbering | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    api<Numbering>("GET", "/api/billing/numbering").then(
      (n) => {
        setSaved(n);
        setForm(n);
      },
      (e) => setError(errorMessage(e)),
    );
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    setStatus("");
    try {
      const next = await api<Numbering>("PUT", "/api/billing/numbering", form);
      setSaved(next);
      setForm(next);
      setStatus("Saved.");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (!form || !saved) return <div className="pane">{error && <p className="err">{error}</p>}</div>;
  const num = (key: "termsDays" | "nextNumber" | "nextCreditNumber", value: string) => setForm({ ...form, [key]: Math.max(0, Math.floor(Number(value) || 0)) });

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Invoice numbering</h3>
      </div>
      <p>Numbers are given in order when an invoice is sent, with no gaps. Drafts have no number. If you move from another system, start where it left off.</p>
      <form onSubmit={save} style={{ maxWidth: 420 }}>
        <label className="dlg-field">
          Invoice prefix
          <input value={form.prefix} maxLength={20} onChange={(e) => setForm({ ...form, prefix: e.target.value })} />
        </label>
        <label className="dlg-field">
          Next invoice number
          <input type="number" min={saved.nextNumber} value={form.nextNumber} onChange={(e) => num("nextNumber", e.target.value)} />
          <span className="muted" style={{ fontSize: ".75rem" }}>
            The next invoice will be {sample(form.prefix, form.nextNumber)}.
          </span>
        </label>
        <label className="dlg-field">
          Credit note prefix
          <input value={form.creditPrefix} maxLength={20} onChange={(e) => setForm({ ...form, creditPrefix: e.target.value })} />
        </label>
        <label className="dlg-field">
          Next credit note number
          <input type="number" min={saved.nextCreditNumber} value={form.nextCreditNumber} onChange={(e) => num("nextCreditNumber", e.target.value)} />
          <span className="muted" style={{ fontSize: ".75rem" }}>
            The next credit note will be {sample(form.creditPrefix, form.nextCreditNumber)}.
          </span>
        </label>
        <label className="dlg-field">
          Payment terms in days
          <input type="number" min={0} max={365} value={form.termsDays} onChange={(e) => num("termsDays", e.target.value)} />
          <span className="muted" style={{ fontSize: ".75rem" }}>
            New invoices are due this many days after they're created. You can change the date on each one.
          </span>
        </label>
        <button className="btn primary" type="submit">
          Save
        </button>
      </form>
      {status && (
        <p className="muted" role="status" style={{ marginTop: 12 }}>
          {status}
        </p>
      )}
      {error && (
        <p className="err" role="alert" style={{ marginTop: 12 }}>
          {error}
        </p>
      )}
    </div>
  );
}
