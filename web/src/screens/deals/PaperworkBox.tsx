import { type CSSProperties, useState } from "react";
import { api } from "../../lib/api";
import type { DocumentItem, DocumentStatus } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { type Invoice, statusLabel } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link, navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";
import { SendDocumentSheet } from "../documents/DocumentsBox";

const sectionButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/** Starts a draft invoice for the deal and opens it. Shared by the won banner and this box. */
export async function createInvoiceForDeal(dealId: string): Promise<void> {
  const { invoice } = await api<{ invoice: Invoice }>("POST", "/api/invoices", { dealId });
  navigate(`/invoices/${invoice.id}`);
}

/** The deal page's document words and dots (mock): Completed, Signing, Draft; the rare endings say what happened. */
const DOCUMENT_STATE: Record<DocumentStatus, { label: string; dot: string }> = {
  draft: { label: "Draft", dot: "draft" },
  sent: { label: "Signing", dot: "wait" },
  partially_signed: { label: "Signing", dot: "wait" },
  completed: { label: "Completed", dot: "done" },
  declined: { label: "Declined", dot: "declined" },
  voided: { label: "Voided", dot: "draft" },
  expired: { label: "Expired", dot: "draft" },
};

/** "19 Nov", or "19 Nov 2025" outside this year, in the viewer's time zone. */
function shortDay(iso: string): string {
  const date = new Date(iso);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** "Hank Scorpio", "Hank Scorpio and Dana Director", "A, B and C". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The muted line under a document: "Signed by all, 19 Nov" / "Waiting for Hank Scorpio, step 2 of 3". */
function documentSubLine(doc: DocumentItem): string {
  switch (doc.status) {
    case "completed":
      return doc.completedAt ? `Signed by all, ${shortDay(doc.completedAt)}` : "Signed by all";
    case "sent":
    case "partially_signed": {
      const progress = doc.progress;
      if (!progress) return "Out for signing";
      // An "any approver" step has no name until someone acts.
      const who = progress.waitingFor.length ? joinNames(progress.waitingFor) : "approval";
      return `Waiting for ${who}, step ${progress.step} of ${progress.steps}`;
    }
    case "draft":
      return "Not sent yet";
    case "declined":
      return `Declined, ${shortDay(doc.updatedAt)}`;
    case "voided":
      return `Voided, ${shortDay(doc.updatedAt)}`;
    case "expired":
      return `Expired, ${shortDay(doc.updatedAt)}`;
  }
}

/**
 * The mock's title: "Invoice INV-2026-0042" once numbered, "Invoice, draft" before. A credit note says so.
 * Mock departure: an unnumbered invoice that is waiting for approval reads just "Invoice", since the sub-line
 * already says "waiting for approval" and "draft" would be wrong.
 */
function invoiceRowTitle(invoice: Invoice): string {
  const noun = invoice.kind === "credit_note" ? "Credit note" : "Invoice";
  if (invoice.number) return `${noun} ${invoice.number}`;
  return invoice.status === "draft" ? `${noun}, draft` : noun;
}

interface PaperworkBoxProps {
  dealId: string;
  canSendDocuments: boolean;
  /** App-only: a signed document can open invoicing before the deal is won; Create invoice then sits here. */
  offerCreateInvoice: boolean;
  onDocumentsLoaded: (documents: DocumentItem[]) => void;
}

/** One "Documents and invoices" box (mock): each document and invoice as a title, a muted line and its state. */
export function PaperworkBox({ dealId, canSendDocuments, offerCreateInvoice, onDocumentsLoaded }: PaperworkBoxProps) {
  const documents = useLoad(async () => {
    const result = await api<{ documents: DocumentItem[] }>("GET", `/api/documents?subjectType=deal&subjectId=${encodeURIComponent(dealId)}`);
    onDocumentsLoaded(result.documents);
    return result;
  }, [dealId]);
  const invoices = useLoad(() => api<{ invoices: Invoice[] }>("GET", `/api/invoices?deal=${encodeURIComponent(dealId)}`), [dealId]);
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  async function createInvoice() {
    setCreating(true);
    setError("");
    try {
      await createInvoiceForDeal(dealId);
    } catch (e) {
      setError(errorMessage(e));
      setCreating(false);
    }
  }

  const documentList = documents.data?.documents ?? [];
  const invoiceList = invoices.data?.invoices ?? [];
  const loaded = documents.data !== null && invoices.data !== null;
  const loadError = documents.error || invoices.error;

  return (
    <>
      <p className="section-title">
        Documents and invoices
        <span style={{ flex: 1 }} />
        {offerCreateInvoice && (
          <button className="btn quiet" type="button" style={sectionButton} disabled={creating} onClick={() => void createInvoice()}>
            Create invoice
          </button>
        )}
        {canSendDocuments && (
          <button className="btn quiet" type="button" style={sectionButton} onClick={() => setPicking(true)}>
            Send document
          </button>
        )}
      </p>
      <div className="box paperwork" aria-label="Documents and invoices">
        {loaded && documentList.length === 0 && invoiceList.length === 0 && <div className="item2 faint">No documents or invoices yet.</div>}
        {documentList.map((doc) => (
          <DocumentRow key={doc.id} doc={doc} />
        ))}
        {invoiceList.map((invoice) => (
          <InvoiceRow key={invoice.id} invoice={invoice} />
        ))}
        {(loadError || error) && <div className="item2 err">{error || loadError}</div>}
      </div>
      <SendDocumentSheet open={picking} subjectType="deal" subjectId={dealId} onClose={() => setPicking(false)} />
    </>
  );
}

function DocumentRow({ doc }: { doc: DocumentItem }) {
  const state = DOCUMENT_STATE[doc.status];
  return (
    <div className="item2">
      <div>
        <b>
          <Link to={`/documents/${doc.id}`}>{doc.title}</Link>
        </b>
        <span className="muted">{documentSubLine(doc)}</span>
      </div>
      <span className={`status ${state.dot}`}>{state.label}</span>
    </div>
  );
}

function InvoiceRow({ invoice }: { invoice: Invoice }) {
  const title = invoiceRowTitle(invoice);
  return (
    <div className="item2">
      <div>
        <b>{title}</b>
        <span className="muted">
          {formatMoney(invoice.totalMinor, invoice.currency)}, {statusLabel(invoice).toLowerCase()}
        </span>
      </div>
      <Link to={`/invoices/${invoice.id}`} className="btn" aria-label={`Open ${title}`}>
        Open
      </Link>
    </div>
  );
}
