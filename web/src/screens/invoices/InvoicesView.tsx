import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { calendarDate } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { type Invoice, invoiceTitle, statusClass, statusLabel } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link } from "../../lib/router";

type Filter = "all" | "draft" | "sent" | "overdue" | "paid" | "void";
const FILTERS: { filter: Filter; label: string }[] = [
  { filter: "all", label: "All" },
  { filter: "draft", label: "Drafts" },
  { filter: "sent", label: "Sent" },
  { filter: "overdue", label: "Overdue" },
  { filter: "paid", label: "Paid" },
  { filter: "void", label: "Void" },
];

/** Every invoice and credit note, drafts first, newest next. Invoices start from a won deal, so there's no New button here. */
export function InvoicesView({ canExport }: { canExport: boolean }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(
    async (offset: number) => {
      setError("");
      try {
        const page = await api<{ invoices: Invoice[]; nextOffset: number | null }>("GET", `/api/invoices?status=${filter}&offset=${offset}`);
        setInvoices((current) => (offset && current ? [...current, ...page.invoices] : page.invoices));
        setNextOffset(page.nextOffset);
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
            <button key={f.filter} type="button" aria-pressed={filter === f.filter} onClick={() => setFilter(f.filter)}>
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
      <div className="content" style={{ padding: "0 20px 20px" }}>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        {invoices?.length === 0 && (
          <div className="empty">
            <b>{filter === "all" ? "No invoices yet" : "Nothing here"}</b>
            <span>Open a won deal and choose Create invoice.</span>
          </div>
        )}
        {invoices && invoices.length > 0 && (
          <div className="list" aria-label="Invoices">
            {invoices.map((inv) => (
              <Link className="item" key={inv.id} to={`/invoices/${inv.id}`}>
                <span className="grow">
                  <b>
                    {invoiceTitle(inv)}
                    {inv.kind === "credit_note" && inv.number ? " (credit note)" : ""}
                  </b>
                  <span>
                    {inv.billTo.name || "No customer yet"}
                    {inv.deal?.name ? `, ${inv.deal.name}` : ""}
                  </span>
                </span>
                <span className={statusClass(inv)}>{statusLabel(inv)}</span>
                <span className="num" style={{ minWidth: 120, textAlign: "right" }}>
                  {formatMoney(inv.totalMinor, inv.currency)}
                  <span className="faint" style={{ display: "block", fontSize: ".75rem" }}>
                    {inv.number ? `Due ${calendarDate(inv.dueDate, true)}` : ""}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        )}
        {nextOffset !== null && (
          <button className="btn" type="button" style={{ marginTop: 12 }} onClick={() => void load(nextOffset)}>
            Show more
          </button>
        )}
      </div>
    </>
  );
}
