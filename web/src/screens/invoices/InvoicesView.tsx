import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { dueDay } from "../../lib/format";
import { errorMessage } from "../../lib/errors";
import { type Invoice, invoiceMoney, invoiceTitle, statusClass, statusLabel } from "../../lib/invoices";
import { ListFoot } from "../../components/ListFoot";
import { navigate, queryChoice } from "../../lib/router";

// App-only: the mock has no invoice list. It follows the mock's list pattern (Leads, Approvals): a seg filter in
// the toolbar and a table.grid with Number, Customer (deal under it), Status, Amount and Due.

type Filter = "all" | "draft" | "sent" | "overdue" | "paid" | "void";
// phone: false hides the filter on phones, so the toolbar fits like the mock's phone toolbars (M:486, 724-729).
const FILTERS: { filter: Filter; label: string; phone: boolean }[] = [
  { filter: "all", label: "All", phone: true },
  { filter: "draft", label: "Drafts", phone: false },
  { filter: "sent", label: "Sent", phone: true },
  { filter: "overdue", label: "Overdue", phone: true },
  { filter: "paid", label: "Paid", phone: false },
  { filter: "void", label: "Void", phone: false },
];

/** Every invoice and credit note, drafts first, newest next. Invoices start from a won deal, so there's no New button here. */
export function InvoicesView({ canExport }: { canExport: boolean }) {
  const [filter, setFilter] = useState<Filter>(() => queryChoice("status", FILTERS.map((f) => f.filter), "all"));
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(
    async (offset: number) => {
      setError("");
      try {
        const page = await api<{ invoices: Invoice[]; nextOffset: number | null; total: number | null }>("GET", `/api/invoices?status=${filter}&offset=${offset}`);
        setInvoices((current) => (offset && current ? [...current, ...page.invoices] : page.invoices));
        setNextOffset(page.nextOffset);
        if (!offset) setTotal(page.total);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    [filter],
  );

  useEffect(() => {
    void load(0);
  }, [load]);

  return (
    <>
      <div className="toolbar">
        <h2>Invoices</h2>
        <div className="seg" role="group" aria-label="Filter">
          {FILTERS.map((f) => (
            <button key={f.filter} type="button" className={f.phone ? undefined : "hide-m"} aria-pressed={filter === f.filter} onClick={() => setFilter(f.filter)}>
              {f.label}
            </button>
          ))}
        </div>
        <div className="spacer" />
        {canExport && (
          <a className="btn quiet hide-m" href="/api/invoices/export.csv" download>
            Download CSV
          </a>
        )}
      </div>
      <div className="content">
        {error && (
          <p className="err" role="alert" style={{ padding: "12px 20px" }}>
            {error}
          </p>
        )}
        <table className="grid" aria-label="Invoices">
          <thead>
            <tr>
              <th>Number</th>
              <th>Customer</th>
              <th className="wide">Status</th>
              <th style={{ textAlign: "right" }}>Amount</th>
              <th className="wide" style={{ textAlign: "right", paddingRight: 20 }}>
                Due
              </th>
            </tr>
          </thead>
          <tbody>
            {invoices?.length === 0 && (
              <tr>
                <td colSpan={5} className="faint" style={{ padding: 20 }}>
                  {filter === "all" ? "No invoices yet. Open a won deal and choose Create invoice." : "Nothing here."}
                </td>
              </tr>
            )}
            {invoices?.map((inv) => (
              <InvoiceRow key={inv.id} invoice={inv} />
            ))}
          </tbody>
        </table>
        {invoices && invoices.length > 0 && (
          <ListFoot
            loaded={invoices.length}
            total={total}
            more={nextOffset !== null ? { onMore: () => void load(nextOffset), busy: false } : null}
            style={{ padding: "12px 20px" }}
          />
        )}
      </div>
    </>
  );
}

function InvoiceRow({ invoice }: { invoice: Invoice }) {
  const open = () => navigate(`/invoices/${invoice.id}`);
  return (
    <tr
      className="row"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === "Enter") open();
      }}
    >
      <td className="m-show">
        <div className="who">
          <b>
            {invoiceTitle(invoice)}
            {invoice.kind === "credit_note" && invoice.number ? " (credit note)" : ""}
          </b>
          {/* On a phone the number cell carries the customer and amount under it, as the mock's rows carry a subtitle (M:1090-1097). */}
          <span className="mobile-only">
            {invoice.billTo.name || "No customer yet"}, {invoiceMoney(invoice.totalMinor, invoice.currency)}
          </span>
        </div>
      </td>
      <td>
        <div className="who">
          <span style={{ color: "var(--ink)", fontSize: "inherit" }}>{invoice.billTo.name || "No customer yet"}</span>
          {invoice.deal?.name && <span>{invoice.deal.name}</span>}
        </div>
      </td>
      <td className="wide m-show">
        <span className={statusClass(invoice)}>{statusLabel(invoice)}</span>
      </td>
      <td className="num" style={{ textAlign: "right" }}>
        {invoiceMoney(invoice.totalMinor, invoice.currency)}
      </td>
      <td className="wide num" style={{ textAlign: "right", paddingRight: 20 }}>
        {invoice.kind === "invoice" && invoice.number ? dueDay(invoice.dueDate) : <span className="faint">—</span>}
      </td>
    </tr>
  );
}
