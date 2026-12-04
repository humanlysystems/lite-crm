import { type CSSProperties, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type Invoice, invoiceTitle, statusClass, statusLabel } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link, navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

const smallButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/** A won deal's invoices and credit notes, with Create invoice. Only won deals can be invoiced (design §7). */
export function DealInvoicesBox({ dealId, canCreate }: { dealId: string; canCreate: boolean }) {
  const loaded = useLoad(() => api<{ invoices: Invoice[] }>("GET", `/api/invoices?deal=${encodeURIComponent(dealId)}`), [dealId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    setBusy(true);
    setError("");
    try {
      const { invoice } = await api<{ invoice: Invoice }>("POST", "/api/invoices", { dealId });
      navigate(`/invoices/${invoice.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  const invoices = loaded.data?.invoices ?? [];
  return (
    <>
      <p className="section-title">
        Invoices
        <span style={{ flex: 1 }} />
        {canCreate && (
          <button className="btn quiet" type="button" style={smallButton} disabled={busy} onClick={() => void create()}>
            Create invoice
          </button>
        )}
      </p>
      <div className="box costs">
        {loaded.data && invoices.length === 0 && <div className="cost faint">No invoices yet.</div>}
        {invoices.map((inv) => (
          <div className="cost" key={inv.id}>
            <Link to={`/invoices/${inv.id}`} style={{ flex: 1 }}>
              {invoiceTitle(inv)}
            </Link>
            <span className={statusClass(inv)}>{statusLabel(inv)}</span>
            <span className="num" style={{ marginLeft: 8 }}>
              {formatMoney(inv.totalMinor, inv.currency)}
            </span>
          </div>
        ))}
        {(error || loaded.error) && <div className="cost err">{error || loaded.error}</div>}
      </div>
    </>
  );
}
