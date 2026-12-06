import { useState } from "react";
import { api } from "../../lib/api";
import type { DocumentItem } from "../../lib/documents";
import { shortWhen } from "../../lib/format";
import { type Invoice, invoiceMoney } from "../../lib/invoices";
import { navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

// The mock's Approvals view (v-approvals): a seg filter "Waiting for me / Team / Done" over one table.grid with
// Item, Sent by, Amount, Step and Waiting. Invoices and documents are merged, oldest first.

type Waiting = Invoice & { submittedBy: string | null; waitingSince: string; stepLabel: string };
type WaitingDocument = DocumentItem & { submittedBy: string | null; waitingSince: string | null; stepLabel: string };
interface DoneItem {
  kind: "invoice" | "document";
  id: string;
  title: string;
  sub: string;
  sentBy: string | null;
  amountMinor: number | null;
  currency: string | null;
  outcome: "approved" | "returned";
  actedBy: string | null;
  actedAt: string;
}
interface ApprovalsList {
  mine: Waiting[];
  others: Waiting[];
  documents: { mine: WaitingDocument[]; others: WaitingDocument[] };
  done: DoneItem[];
}

type Filter = "me" | "team" | "done";

/** One table row, whatever it is. */
interface ApprovalRow {
  key: string;
  href: string;
  item: string;
  sub: string;
  sentBy: string;
  amount: string | null;
  step: string;
  /** The Waiting column: how long it has waited, or (Done) when it was decided. */
  waiting: string;
  late: boolean;
  sortAt: string;
}

const HOUR_MS = 3_600_000;
/** Waiting longer than a day reads amber, as the mock's "2 days". */
const LATE_AFTER_MS = 24 * HOUR_MS;

/** "22 min", "1 h", "2 days". */
export function waitedFor(sinceIso: string, now = Date.now()): string {
  const ms = Math.max(0, now - Date.parse(sinceIso));
  if (ms < HOUR_MS) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < 24 * HOUR_MS) return `${Math.round(ms / HOUR_MS)} h`;
  const days = Math.round(ms / (24 * HOUR_MS));
  return `${days} ${days === 1 ? "day" : "days"}`;
}

function invoiceRow(inv: Waiting): ApprovalRow {
  return {
    key: `i-${inv.id}`,
    href: `/invoices/${inv.id}`,
    item: `${inv.kind === "credit_note" ? "Credit note" : "Invoice"}: ${inv.billTo.name || "No customer"}`,
    sub: inv.deal?.name ?? "",
    sentBy: inv.submittedBy ?? "",
    amount: invoiceMoney(inv.totalMinor, inv.currency),
    step: inv.stepLabel,
    waiting: waitedFor(inv.waitingSince),
    late: Date.now() - Date.parse(inv.waitingSince) > LATE_AFTER_MS,
    sortAt: inv.waitingSince,
  };
}

function documentRow(doc: WaitingDocument): ApprovalRow {
  const since = doc.waitingSince ?? doc.updatedAt;
  return {
    key: `d-${doc.id}`,
    href: `/documents/${doc.id}`,
    item: `Document: ${doc.title}`,
    sub: doc.subject.name ?? doc.typeLabel,
    sentBy: doc.submittedBy ?? "",
    amount: null,
    step: doc.stepLabel,
    waiting: waitedFor(since),
    late: Date.now() - Date.parse(since) > LATE_AFTER_MS,
    sortAt: since,
  };
}

function doneRow(done: DoneItem): ApprovalRow {
  const verb = done.outcome === "approved" ? "Approved" : "Returned";
  return {
    key: `x-${done.kind}-${done.id}-${done.actedAt}`,
    href: done.kind === "invoice" ? `/invoices/${done.id}` : `/documents/${done.id}`,
    item: `${done.kind === "invoice" ? "Invoice" : "Document"}: ${done.title}`,
    sub: done.sub,
    sentBy: done.sentBy ?? "",
    amount: done.amountMinor !== null && done.currency ? invoiceMoney(done.amountMinor, done.currency) : null,
    step: done.actedBy ? `${verb} by ${done.actedBy}` : verb,
    waiting: shortWhen(done.actedAt),
    late: false,
    sortAt: done.actedAt,
  };
}

/** The rows for one filter, oldest first. */
export function rowsFor(filter: Filter, data: ApprovalsList): ApprovalRow[] {
  const rows =
    filter === "me"
      ? [...data.mine.map(invoiceRow), ...data.documents.mine.map(documentRow)]
      : filter === "team"
        ? [...data.others.map(invoiceRow), ...data.documents.others.map(documentRow)]
        : data.done.map(doneRow);
  return rows.sort((a, b) => a.sortAt.localeCompare(b.sortAt));
}

export function ApprovalsView() {
  const loaded = useLoad(() => api<ApprovalsList>("GET", "/api/approvals"), []);
  const [filter, setFilter] = useState<Filter>("me");
  const rows = loaded.data ? rowsFor(filter, loaded.data) : [];
  return (
    <>
      <div className="toolbar">
        <h2>Approvals</h2>
        <div className="seg" role="group" aria-label="Filter">
          <button type="button" aria-pressed={filter === "me"} onClick={() => setFilter("me")}>
            Waiting for me
          </button>
          <button type="button" aria-pressed={filter === "team"} onClick={() => setFilter("team")}>
            Team
          </button>
          <button type="button" className="hide-m" aria-pressed={filter === "done"} onClick={() => setFilter("done")}>
            Done
          </button>
        </div>
      </div>
      <div className="content">
        {loaded.error && (
          <p className="err" role="alert" style={{ padding: "12px 20px" }}>
            {loaded.error}
          </p>
        )}
        <table className="grid" aria-label="Approvals">
          <thead>
            <tr>
              <th>Item</th>
              <th className="wide">Sent by</th>
              <th style={{ textAlign: "right" }}>Amount</th>
              <th className="wide">Step</th>
              <th className="wide" style={{ textAlign: "right", paddingRight: 20 }}>
                {filter === "done" ? "When" : "Waiting"}
              </th>
            </tr>
          </thead>
          <tbody>
            {loaded.data && rows.length === 0 && (
              <tr>
                <td colSpan={5} className="faint" style={{ padding: 20 }}>
                  Nothing here. Approved and returned items from the last 30 days show under Done.
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr
                key={row.key}
                className="row"
                tabIndex={0}
                onClick={() => navigate(row.href)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") navigate(row.href);
                }}
              >
                <td className="m-show">
                  <div className="who">
                    <b>{row.item}</b>
                    <span>{row.sub}</span>
                  </div>
                </td>
                <td className="wide">{row.sentBy}</td>
                <td className="m-show num" style={{ textAlign: "right" }}>
                  {row.amount ?? <span className="faint">No amount</span>}
                </td>
                <td className="wide">{row.step}</td>
                <td className="wide num" style={{ textAlign: "right", paddingRight: 20, ...(row.late ? { color: "var(--warn)" } : {}) }}>
                  {row.waiting}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* margin 1em 0: the mock's paragraph keeps the browser's margins (M:938), which Tailwind's preflight removes. */}
        <p className="faint" style={{ fontSize: ".78rem", padding: "12px 20px", margin: "1em 0" }}>
          You see this list because you can approve invoices and documents. Oldest first.
        </p>
      </div>
    </>
  );
}
