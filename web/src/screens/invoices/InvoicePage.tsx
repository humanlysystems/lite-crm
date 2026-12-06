import { type FormEvent, useEffect, useRef, useState } from "react";
import { SaveStatus, useSaveState } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { todayYmd } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { approveAndRefresh } from "../../lib/invoice-approve";
import { emailAgainAndRefresh } from "../../lib/invoice-resend";
import { sendAndRefresh } from "../../lib/invoice-send";
import {
  type BillingLists,
  type Invoice,
  type PaperView,
  invoiceHeading,
  invoiceMoney,
  invoiceTitle,
  loadBillingLists,
  needsApproval,
  statusClass,
  statusLabel,
} from "../../lib/invoices";
import { Link, navigate } from "../../lib/router";
import { canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { type InvoiceDraft, draftFromInvoice, draftRequestBody } from "./invoice-draft";
import { InvoicePaper } from "./InvoicePaper";
import { InvoiceSide } from "./InvoiceSide";

type Dialog = null | "send" | "delete" | "paid" | "link" | "return";

/**
 * One invoice, laid out as the approved mock's invoice view (v-invoice): a toolbar with the actions for its
 * state, the paper on a desk, and the side panel. The paper is the server's own HTML (the same as the public
 * link and the PDF) except while editing a draft, when it becomes the in-paper editor.
 */
export function InvoicePage({ me, id }: { me: Me; id: string }) {
  const loaded = useLoad(() => api<{ invoice: Invoice }>("GET", `/api/invoices/${id}`), [id]);
  const [lists, setLists] = useState<BillingLists | null>(null);
  const [editing, setEditing] = useState(false);
  const [editBuffer, setEditBuffer] = useState<InvoiceDraft | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [viewUrl, setViewUrl] = useState("");
  // Side-panel changes on a draft save at once: Saving… / Saved in the toolbar, as every autosaving screen.
  const saveState = useSaveState();
  const canWrite = canWriteInvoices(me.user);
  const invoice = loaded.data?.invoice ?? null;

  useEffect(() => {
    void loadBillingLists().then(setLists, (e) => setError(errorMessage(e)));
  }, []);

  useEffect(() => {
    if (invoice) document.title = invoiceTitle(invoice);
  }, [invoice]);

  const replace = (next: Invoice) => loaded.setData({ invoice: next });

  /** Runs one action, shows its error in the side panel, and closes the dialog when it worked. */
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

  const current = invoice;
  const isDraft = current.status === "draft";
  const draft = editing && editBuffer ? editBuffer : draftFromInvoice(current);

  async function saveDraft(next: InvoiceDraft) {
    const built = draftRequestBody(next, current);
    if ("error" in built) throw new Error(built.error);
    replace((await api<{ invoice: Invoice }>("PUT", `/api/invoices/${current.id}`, built.body)).invoice);
  }

  /** Side-panel changes: part of the edit while editing, saved at once otherwise (the mock applies them live). */
  function onDraft(next: InvoiceDraft) {
    if (editing) setEditBuffer(next);
    else void act(() => saveState.track(saveDraft(next)));
  }

  const startEditing = () => {
    setEditBuffer(draftFromInvoice(current));
    setEditing(true);
    setError("");
  };
  const saveEditing = () =>
    void act(async () => {
      await saveDraft(editBuffer ?? draftFromInvoice(current));
      setEditing(false);
    });

  const sideActions = {
    busy,
    onApprove: () => void act(() => approveAndRefresh<Invoice>(current.id, replace, api)),
    onReturn: () => setDialog("return"),
    onCopyLink: () =>
      void act(async () => {
        setViewUrl((await api<{ url: string }>("POST", `/api/invoices/${current.id}/view-link`)).url);
        setDialog("link");
        // A new link replaces a pending email's job; if that replacement could not be queued the server marked the
        // delivery failed. Reload so "Email not delivered" and Email again show now. Best effort: the link stands.
        try {
          replace((await api<{ invoice: Invoice }>("GET", `/api/invoices/${current.id}`)).invoice);
        } catch {
          // The link was made; a failed reload leaves the page as it was until the next one.
        }
      }),
    onCreditNote: () => void act(async () => navigate(`/invoices/${(await api<{ invoice: Invoice }>("POST", `/api/invoices/${current.id}/credit-note`)).invoice.id}`)),
    onEmailAgain: () =>
      void act(async () => {
        // Throws when the email could not be queued, so the notice below is shown only for a queued email.
        await emailAgainAndRefresh<Invoice>(current.id, replace, api);
        setNotice("Sent again. The previous link no longer works.");
      }),
    onDelete: () => setDialog("delete"),
  };

  return (
    <>
      <div className="toolbar">
        <Link to={current.deal ? `/deals/${current.deal.id}` : "/invoices"} className="btn quiet">
          {current.deal ? "Deal" : "Invoices"}
        </Link>
        <h2 className="hide-m">{invoiceHeading(current)}</h2>
        <span className={statusClass(current)}>{statusLabel(current)}</span>
        <div className="spacer" />
        <SaveStatus state={saveState.state} />
        <span style={{ display: "flex", gap: 8 }}>
          <ToolbarActions
            invoice={current}
            me={me}
            canWrite={canWrite}
            editing={editing}
            busy={busy}
            forApproval={lists !== null && needsApproval(lists.approval, current)}
            onEdit={startEditing}
            onCancel={() => setEditing(false)}
            onSave={saveEditing}
            onSend={() => setDialog("send")}
            onWithdraw={() => void act(async () => replace((await api<{ invoice: Invoice }>("POST", `/api/invoices/${current.id}/withdraw`)).invoice))}
            onPaid={() => setDialog("paid")}
          />
        </span>
      </div>
      <div className="content">
        <div className="docview">
          <div className="desk">
            {editing && isDraft && lists ? (
              <EditingPaper invoice={current} lists={lists} draft={draft} onChange={setEditBuffer} />
            ) : (
              <PaperFrame invoice={current} />
            )}
          </div>
          {lists && <InvoiceSide invoice={current} lists={lists} canWrite={canWrite} editing={editing} draft={draft} onDraft={onDraft} actions={sideActions} error={error} notice={notice} />}
        </div>
      </div>

      <SendSheet open={dialog === "send"} invoice={current} lists={lists} busy={busy} error={error} onClose={() => setDialog(null)} onSent={replace} act={act} />
      <ReturnSheet open={dialog === "return"} invoice={current} busy={busy} error={error} onClose={() => setDialog(null)} onReturned={replace} act={act} />
      <PaidSheet open={dialog === "paid"} invoice={current} busy={busy} error={error} onClose={() => setDialog(null)} onPaid={replace} act={act} />

      <Sheet open={dialog === "delete"} title="Delete this draft?" onClose={() => setDialog(null)}>
        <p className="muted" style={{ fontSize: ".8125rem" }}>It has no number yet, so nothing is skipped.</p>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            type="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api("DELETE", `/api/invoices/${current.id}`);
                navigate(current.deal ? `/deals/${current.deal.id}` : "/invoices");
              })
            }
          >
            Delete
          </button>
        </div>
      </Sheet>

      <Sheet open={dialog === "link"} title="Link to this invoice" sub="Anyone with the link can view it. Any earlier link has stopped working." onClose={() => setDialog(null)}>
        <div className="copy-field">
          <input readOnly value={viewUrl} aria-label="Link" onFocus={(e) => e.target.select()} />
          <button className="btn primary" type="button" onClick={() => void navigator.clipboard?.writeText(viewUrl).then(() => setNotice("Link copied."))}>
            Copy
          </button>
        </div>
        <div className="dlg-actions">
          <button
            className="btn quiet"
            type="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api("DELETE", `/api/invoices/${current.id}/view-link`);
                setViewUrl("");
                setDialog(null);
                setNotice("The link is off. Nobody can open this invoice without signing in.");
              })
            }
          >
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

interface ToolbarActionsProps {
  invoice: Invoice;
  me: Me;
  canWrite: boolean;
  editing: boolean;
  busy: boolean;
  forApproval: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: () => void;
  onSend: () => void;
  onWithdraw: () => void;
  onPaid: () => void;
}

/** The mock's actions per state: draft Edit + Send (or Cancel + Save changes), waiting Withdraw, sent Download + Mark paid, paid Download. */
function ToolbarActions({ invoice, me, canWrite, editing, busy, forApproval, onEdit, onCancel, onSave, onSend, onWithdraw, onPaid }: ToolbarActionsProps) {
  const isCredit = invoice.kind === "credit_note";
  if (invoice.status === "draft") {
    if (!canWrite) return null;
    if (editing) {
      return (
        <>
          <button className="btn" type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={onSave}>
            Save changes
          </button>
        </>
      );
    }
    return (
      <>
        <button className="btn" type="button" onClick={onEdit}>
          Edit
        </button>
        <button className="btn primary" type="button" disabled={busy} onClick={onSend}>
          {forApproval ? "Send for approval" : isCredit ? "Issue credit note" : "Send invoice"}
        </button>
      </>
    );
  }
  if (invoice.status === "awaiting_approval") {
    // Only the sender may take it back; the server checks the same.
    return invoice.submittedBy?.id === me.user.id ? (
      <button className="btn" type="button" disabled={busy} onClick={onWithdraw}>
        Withdraw
      </button>
    ) : null;
  }
  const download = invoice.pdfSha256 ? (
    <a className={`btn${invoice.status === "sent" ? " hide-m" : ""}`} href={`/api/invoices/${invoice.id}/pdf`} download>
      Download PDF
    </a>
  ) : (
    // The PDF is made with the first email; until then the button is there but can't be used.
    <button className={`btn${invoice.status === "sent" ? " hide-m" : ""}`} type="button" disabled title="The PDF is made when the invoice is emailed.">
      Download PDF
    </button>
  );
  return (
    <>
      {download}
      {invoice.status === "sent" && !isCredit && canWrite && (
        <button className="btn primary" type="button" onClick={onPaid}>
          Mark paid
        </button>
      )}
    </>
  );
}

/**
 * The server's HTML in a frame as wide as the mock's paper. Same-origin so the frame can be sized to its page
 * (no scrollbar inside the paper); scripts stay off, and the page itself has a no-script CSP.
 */
/** Whether the window is at the mock's phone width (M:476): the framed paper can't measure the window itself. */
function usePhoneWidth(): boolean {
  const query = "(max-width: 760px)";
  const [phone, setPhone] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setPhone(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return phone;
}

function PaperFrame({ invoice }: { invoice: Invoice }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(1000);
  const phone = usePhoneWidth();

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let observer: ResizeObserver | null = null;
    const fit = () => {
      const doc = element.contentDocument;
      if (!doc?.documentElement) return;
      setHeight(doc.documentElement.scrollHeight);
      observer?.disconnect();
      observer = new ResizeObserver(() => setHeight(doc.documentElement.scrollHeight));
      observer.observe(doc.documentElement);
    };
    element.addEventListener("load", fit);
    return () => {
      element.removeEventListener("load", fit);
      observer?.disconnect();
    };
  }, []);

  return (
    <iframe
      ref={frame}
      className="paper-frame"
      title={`${invoiceTitle(invoice)} preview`}
      sandbox="allow-same-origin"
      style={{ height }}
      src={`/api/invoices/${invoice.id}/preview?v=${invoice.version}${phone ? "&phone=1" : ""}`}
    />
  );
}

/** The in-paper editor, once the paper's printed parts have loaded. */
function EditingPaper({ invoice, lists, draft, onChange }: { invoice: Invoice; lists: BillingLists; draft: InvoiceDraft; onChange: (next: InvoiceDraft) => void }) {
  // The seller part follows the From picked while editing, before it's saved.
  const paper = useLoad(
    () => api<{ paper: PaperView }>("GET", `/api/invoices/${invoice.id}/paper?business=${encodeURIComponent(draft.businessId)}`),
    [invoice.id, invoice.version, draft.businessId],
  );
  if (paper.error) return <p className="err" role="alert">{paper.error}</p>;
  if (!paper.data) return null;
  return <InvoicePaper invoice={invoice} paper={paper.data.paper} lists={lists} draft={draft} onChange={onChange} />;
}

// --- Dialogs ------------------------------------------------------------------------------------------------

interface SheetProps {
  open: boolean;
  invoice: Invoice;
  busy: boolean;
  error: string;
  onClose: () => void;
  act: (run: () => Promise<void>) => Promise<void>;
}

/** "Send for approval?": the total and customer, who approves and who receives, and when the number comes. */
function SendSheet({ open, invoice, lists, busy, error, onClose, onSent, act }: SheetProps & { lists: BillingLists | null; onSent: (next: Invoice) => void }) {
  const forApproval = lists !== null && needsApproval(lists.approval, invoice);
  const isCredit = invoice.kind === "credit_note";
  const planned = invoice.plannedApprovers ?? [];
  const firstApprover = planned[0]?.who && planned[0].who !== "Any approver" ? planned[0].who : "an approver";
  const lastStep = Math.max(0, ...planned.map((p) => p.step));
  const title = forApproval ? "Send for approval?" : isCredit ? "Issue this credit note?" : "Send this invoice?";
  return (
    <Sheet open={open} title={title} sub={`${invoiceMoney(invoice.totalMinor, invoice.currency)} to ${invoice.billTo.name || "no customer yet"}.`} onClose={onClose}>
      <ol className="route" style={{ marginBottom: 14 }}>
        {forApproval &&
          planned.map((p, i) => (
            <li key={i}>
              <span className="step">{p.step}</span>
              <span className="who2">
                <b>{p.who}</b>
                <span>{p.role ? `${p.role} approves` : "Approves"}</span>
              </span>
              <span className="pill">Approve</span>
            </li>
          ))}
        <li>
          <span className="step">{lastStep + 1}</span>
          <span className="who2">
            <b>{invoice.billTo.contactName || invoice.billTo.name || "No customer yet"}</b>
            <span>{invoice.billTo.email || "No email address yet"}</span>
          </span>
          <span className="pill">Receives</span>
        </li>
      </ol>
      <p className="faint" style={{ fontSize: ".78rem", margin: "0 0 10px" }}>
        {forApproval
          ? `The ${isCredit ? "credit note" : "invoice"} number is given when ${firstApprover} approves. After that it can't be edited, only credited.`
          : `It gets the next number now. After that it can't be edited, only credited.`}
        {isCredit && invoice.credits ? ` ${invoice.credits.number ?? "The invoice"} becomes void.` : ""}
      </p>
      {error && <p className="err" role="alert">{error}</p>}
      <div className="dlg-actions">
        <button className="btn" type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          type="button"
          disabled={busy}
          onClick={() => void act(() => sendAndRefresh<Invoice>(invoice.id, invoice.version, onSent, api))}
        >
          {forApproval ? "Send for approval" : isCredit ? "Issue" : "Send"}
        </button>
      </div>
    </Sheet>
  );
}

/** "Return to <sender>": back to draft with what needs changing. */
function ReturnSheet({ open, invoice, busy, error, onClose, onReturned, act }: SheetProps & { onReturned: (next: Invoice) => void }) {
  const [note, setNote] = useState("");
  const sender = invoice.submittedBy?.name ?? "the sender";
  return (
    <Sheet open={open} title={`Return to ${sender}`} sub={`It goes back to draft. ${invoice.submittedBy?.name ?? "They"} can edit and send it again.`} onClose={onClose}>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void act(async () => {
            onReturned((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/return`, { note })).invoice);
            setNote("");
          });
        }}
      >
        <label className="dlg-field">
          What needs changing?
          <textarea rows={3} value={note} maxLength={1000} required onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || !note.trim()}>
            Return
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** "Mark as paid": number and total, the day it was paid and an optional note. */
function PaidSheet({ open, invoice, busy, error, onClose, onPaid, act }: SheetProps & { onPaid: (next: Invoice) => void }) {
  const [paidOn, setPaidOn] = useState(todayYmd());
  const [note, setNote] = useState("");
  return (
    <Sheet open={open} title="Mark as paid" sub={`${invoice.number ?? "Invoice"}, ${invoiceMoney(invoice.totalMinor, invoice.currency)}.`} onClose={onClose}>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void act(async () => onPaid((await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/paid`, { paidOn, note })).invoice));
        }}
      >
        <label className="dlg-field">
          Paid on
          <input type="date" value={paidOn} max={todayYmd()} required onChange={(e) => setPaidOn(e.target.value)} />
        </label>
        <label className="dlg-field">
          <span>
            Note{" "}
            <span className="faint" style={{ fontSize: ".75rem" }}>
              Optional
            </span>
          </span>
          <input value={note} maxLength={500} placeholder="Bank reference" onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            Mark paid
          </button>
        </div>
      </form>
    </Sheet>
  );
}
