import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { calendarDate, todayYmd } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { type ApprovalEntry, type BillingLists, type Invoice, invoiceTitle, loadBillingLists, needsApproval, statusClass, statusLabel } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link, navigate } from "../../lib/router";
import { canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { InvoiceEditor } from "./InvoiceEditor";

type Dialog = null | "send" | "delete" | "paid" | "link" | "approve" | "return";

/**
 * One invoice. A draft opens in the editor with a Preview switch; once sent it is frozen and shows exactly what
 * the customer sees (the same HTML as the public link), with the actions that still apply.
 */
export function InvoicePage({ me, id }: { me: Me; id: string }) {
  const loaded = useLoad(() => api<{ invoice: Invoice }>("GET", `/api/invoices/${id}`), [id]);
  const [lists, setLists] = useState<BillingLists | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [viewUrl, setViewUrl] = useState("");
  const [paidOn, setPaidOn] = useState(todayYmd());
  const [paidNote, setPaidNote] = useState("");
  const [approvalNote, setApprovalNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const canWrite = canWriteInvoices(me.user.role);
  const invoice = loaded.data?.invoice ?? null;

  useEffect(() => {
    void loadBillingLists().then(setLists, (e) => setError(errorMessage(e)));
  }, []);

  useEffect(() => {
    if (invoice) document.title = invoiceTitle(invoice);
  }, [invoice]);

  /** Runs one action, shows its error in place, and closes the dialog when it worked. */
  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await run();
      setDialog((d) => (d === "link" ? d : null));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const replace = (next: Invoice) => loaded.setData({ invoice: next });

  if (!invoice) {
    return (
      <>
        <div className="toolbar">
          <Link to="/invoices" className="btn quiet">
            Invoices
          </Link>
        </div>
        <div className="content">{loaded.error && <p className="err" role="alert" style={{ padding: 20 }}>{loaded.error}</p>}</div>
      </>
    );
  }

  const isDraft = invoice.status === "draft";
  const isCredit = invoice.kind === "credit_note";
  const editing = isDraft && canWrite && !previewing;
  const what = isCredit ? "credit note" : "invoice";
  const forApproval = lists !== null && needsApproval(lists.approval, invoice);

  return (
    <>
      <div className="toolbar">
        <Link to={invoice.deal ? `/deals/${invoice.deal.id}` : "/invoices"} className="btn quiet">
          {invoice.deal ? invoice.deal.name || "Deal" : "Invoices"}
        </Link>
      </div>
      <div className="content">
        <div className="invoice-page">
          <div className="invoice-head">
            <h1>{invoiceTitle(invoice)}</h1>
            <span className={statusClass(invoice)}>{statusLabel(invoice)}</span>
            <span className="num muted">{formatMoney(invoice.totalMinor, invoice.currency)}</span>
            <div className="invoice-actions">
              {isDraft && canWrite && (
                <>
                  <button className="btn" type="button" aria-pressed={previewing} onClick={() => setPreviewing(!previewing)}>
                    {previewing ? "Edit" : "Preview"}
                  </button>
                  <button className="btn quiet" type="button" onClick={() => setDialog("delete")}>
                    Delete draft
                  </button>
                  <button className="btn primary" type="button" onClick={() => setDialog("send")}>
                    {forApproval ? "Send for approval" : isCredit ? "Issue credit note" : "Send invoice"}
                  </button>
                </>
              )}
              {invoice.canApprove && (
                <>
                  <button className="btn" type="button" onClick={() => setDialog("return")}>
                    Return
                  </button>
                  <button className="btn primary" type="button" onClick={() => setDialog("approve")}>
                    Approve
                  </button>
                </>
              )}
              {invoice.pdfSha256 && (
                <a className="btn" href={`/api/invoices/${invoice.id}/pdf`} download>
                  Download PDF
                </a>
              )}
              {invoice.number !== null && canWrite && invoice.status !== "void" && (
                <>
                  <button className="btn" type="button" disabled={busy} onClick={() => void act(async () => { setViewUrl((await api<{ url: string }>("POST", `/api/invoices/${invoice.id}/view-link`)).url); setDialog("link"); })}>
                    Copy link
                  </button>
                  {!isCredit && (
                    <button className="btn" type="button" disabled={busy} onClick={() => void act(async () => { replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/resend`)).invoice); setNotice("Sent again. The previous link no longer works."); })}>
                      Email again
                    </button>
                  )}
                  {!isCredit && !invoice.creditedBy && (
                    <button className="btn" type="button" disabled={busy} onClick={() => void act(async () => navigate(`/invoices/${(await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/credit-note`)).invoice.id}`))}>
                      Credit note
                    </button>
                  )}
                  {!isCredit && invoice.status === "sent" && (
                    <button className="btn primary" type="button" onClick={() => setDialog("paid")}>
                      Mark paid
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {invoice.deliveryStatus === "failed" && (
            <p className="err" role="alert">
              The email didn't go out: {invoice.deliveryError || "unknown reason"}. Check the address and choose Email again.
            </p>
          )}
          {invoice.deliveryStatus === "pending" && !isDraft && <p className="muted">The email is queued to {invoice.billTo.email}.</p>}
          {invoice.status === "paid" && invoice.paidAt && (
            <p className="muted">
              Paid {calendarDate(invoice.paidAt.slice(0, 10))}
              {invoice.paidNote ? `. ${invoice.paidNote}` : ""}
            </p>
          )}
          {invoice.credits && (
            <p className="muted">
              Credits <Link to={`/invoices/${invoice.credits.id}`}>{invoice.credits.number ?? "an invoice"}</Link>
              {isDraft ? ". Issuing it voids that invoice." : "."}
            </p>
          )}
          {invoice.creditedBy && (
            <p className="muted">
              Credited by <Link to={`/invoices/${invoice.creditedBy.id}`}>{invoice.creditedBy.number ?? "a draft credit note"}</Link>.
            </p>
          )}
          {invoice.status === "awaiting_approval" && <p className="muted">Waiting for approval. It gets its number and goes out when the last step approves.</p>}
          {invoice.approval && invoice.approval.length > 0 && <ApprovalTrack entries={invoice.approval} />}
          {notice && <p className="muted" role="status">{notice}</p>}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}

          {editing && lists && <InvoiceEditor key={invoice.version} invoice={invoice} lists={lists} onSaved={replace} />}
          {!editing && (
            // No scripts, no forms, no navigation: the preview is a picture of the document.
            <iframe className="invoice-frame" title={`${invoiceTitle(invoice)} preview`} sandbox="" src={`/api/invoices/${invoice.id}/preview?v=${invoice.version}`} />
          )}
        </div>
      </div>

      <Sheet
        open={dialog === "send"}
        title={forApproval ? "Send for approval?" : isCredit ? "Issue this credit note?" : "Send this invoice?"}
        sub={isCredit ? undefined : `It goes to ${invoice.billTo.email || "no address yet"}${forApproval ? " once approved" : ""}.`}
        onClose={() => setDialog(null)}
      >
        <p className="muted" style={{ fontSize: ".8125rem" }}>
          {forApproval ? "An approver checks it first. It can't be edited while it waits, unless they return it. " : ""}
          It gets the next number {forApproval ? "when approved" : "now"} and can't be edited after. To change it later, issue a credit note.
          {isCredit && invoice.credits ? ` ${invoice.credits.number ?? "The invoice"} becomes void.` : ""} Save your edits first.
        </p>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={busy}
            onClick={() => void act(async () => { setPreviewing(false); replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version })).invoice); })}
          >
            {forApproval ? "Send for approval" : isCredit ? "Issue" : "Send"}
          </button>
        </div>
      </Sheet>

      <Sheet open={dialog === "approve"} title={`Approve this ${what}?`} sub="If this is the last step, it gets its number and is emailed now." onClose={() => setDialog(null)}>
        <label className="dlg-field">
          Comment (optional)
          <input value={approvalNote} maxLength={1000} onChange={(e) => setApprovalNote(e.target.value)} />
        </label>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void act(async () => { replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/approve`, { note: approvalNote })).invoice); setApprovalNote(""); })}>
            Approve
          </button>
        </div>
      </Sheet>

      <Sheet open={dialog === "return"} title={`Return this ${what}?`} sub="It goes back to a draft, and the sender gets your comment." onClose={() => setDialog(null)}>
        <label className="dlg-field">
          What needs changing
          <textarea value={approvalNote} maxLength={1000} required onChange={(e) => setApprovalNote(e.target.value)} />
        </label>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn" type="button" disabled={busy || !approvalNote.trim()} onClick={() => void act(async () => { replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/return`, { note: approvalNote })).invoice); setApprovalNote(""); })}>
            Return
          </button>
        </div>
      </Sheet>

      <Sheet open={dialog === "delete"} title="Delete this draft?" onClose={() => setDialog(null)}>
        <p className="muted" style={{ fontSize: ".8125rem" }}>It has no number yet, so nothing is skipped.</p>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn danger" type="button" disabled={busy} onClick={() => void act(async () => { await api("DELETE", `/api/invoices/${invoice.id}`); navigate(invoice.deal ? `/deals/${invoice.deal.id}` : "/invoices"); })}>
            Delete
          </button>
        </div>
      </Sheet>

      <Sheet open={dialog === "paid"} title={`Mark ${invoice.number ?? "invoice"} paid`} onClose={() => setDialog(null)}>
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void act(async () => replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/paid`, { paidOn, note: paidNote })).invoice));
          }}
        >
          <label className="dlg-field">
            Paid on
            <input type="date" value={paidOn} max={todayYmd()} required onChange={(e) => setPaidOn(e.target.value)} />
          </label>
          <label className="dlg-field">
            Note
            <input value={paidNote} maxLength={500} placeholder="Bank reference" onChange={(e) => setPaidNote(e.target.value)} />
          </label>
          {error && <p className="err">{error}</p>}
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button className="btn primary" type="submit" disabled={busy}>
              Mark paid
            </button>
          </div>
        </form>
      </Sheet>

      <Sheet open={dialog === "link"} title="Link to this invoice" sub="Anyone with the link can view it. Any earlier link has stopped working." onClose={() => setDialog(null)}>
        <div className="copy-field">
          <input readOnly value={viewUrl} aria-label="Link" onFocus={(e) => e.target.select()} />
          <button className="btn primary" type="button" onClick={() => void navigator.clipboard?.writeText(viewUrl).then(() => setNotice("Link copied."))}>
            Copy
          </button>
        </div>
        <div className="dlg-actions">
          <button className="btn quiet" type="button" disabled={busy} onClick={() => void act(async () => { await api("DELETE", `/api/invoices/${invoice.id}/view-link`); setViewUrl(""); setDialog(null); setNotice(`The link is off. Nobody can open this ${what} without signing in.`); })}>
            Turn link off
          </button>
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Done
          </button>
        </div>
      </Sheet>
    </>
  );
}

const ENTRY_LABEL: Record<ApprovalEntry["status"], string> = { waiting: "Waiting", approved: "Approved", returned: "Returned", cancelled: "Cancelled" };

/** Who approves, step by step, and where it stands. */
function ApprovalTrack({ entries }: { entries: ApprovalEntry[] }) {
  return (
    <ol className="approval-track" aria-label="Approval">
      {entries.map((entry, i) => (
        <li key={i} className={entry.status}>
          <span className="faint">Step {entry.step}</span>
          <b>{entry.actedBy ?? entry.who}</b>
          <span>{ENTRY_LABEL[entry.status]}</span>
          {entry.note && <span className="muted">“{entry.note}”</span>}
        </li>
      ))}
    </ol>
  );
}
