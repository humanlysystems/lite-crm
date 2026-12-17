import type { ReactNode } from "react";
import { Icon, type IconName } from "../../components/Icon";
import { formatNumber, profileName } from "../../lib/business-profiles";
import { dayOnly, joinNames, longWhen, shortWhen } from "../../lib/format";
import {
  type ApprovalEntry,
  type BillTo,
  type BillingLists,
  type HistoryEntry,
  type Invoice,
  approverWords,
  invoiceMoney,
  namedApprovers,
  paperDate,
  thresholdMoney,
} from "../../lib/invoices";
import { Link } from "../../lib/router";
import type { InvoiceDraft } from "./invoice-draft";

// The mock's `.side` panel beside the paper (renderInvSide): what happens next and what happened, by state.
// Draft: customer, template, returned notice, route, "Show on invoice", copies. Waiting: who it waits for, and
// the approver's box. Sent and paid: number, route ticks and History. App-only parts sit in the same patterns.

export interface SideActions {
  busy: boolean;
  onApprove: () => void;
  onReturn: () => void;
  onCopyLink: () => void;
  onCreditNote: () => void;
  onEmailAgain: () => void;
  onDelete: () => void;
}

interface InvoiceSideProps {
  invoice: Invoice;
  lists: BillingLists;
  canWrite: boolean;
  editing: boolean;
  draft: InvoiceDraft;
  onDraft: (next: InvoiceDraft) => void;
  actions: SideActions;
  error: string;
  notice: string;
}

export function InvoiceSide(props: InvoiceSideProps) {
  const { invoice } = props;
  return (
    <aside className="side" aria-label="Invoice details">
      {invoice.status === "draft" && <DraftSide {...props} />}
      {invoice.status === "awaiting_approval" && <WaitingSide {...props} />}
      {(invoice.status === "sent" || invoice.status === "paid" || invoice.status === "void") && <SentSide {...props} />}
      {props.notice && (
        <p className="muted" role="status" style={{ fontSize: ".8125rem" }}>
          {props.notice}
        </p>
      )}
      {props.error && (
        <p className="err" role="alert" style={{ margin: "10px 0 0" }}>
          {props.error}
        </p>
      )}
    </aside>
  );
}

// --- Route ------------------------------------------------------------------------------------------------

type StepState = "" | "now" | "ok";

function RouteStep({ n, name, sub, pill, state }: { n: number; name: string; sub: string; pill: string; state: StepState }) {
  return (
    <li className={state}>
      <span className="step">{state === "ok" ? "✓" : n}</span>
      <span className="who2">
        <b>{name}</b>
        <span>{sub}</span>
      </span>
      <span className="pill">{pill}</span>
    </li>
  );
}

/** The last time something happened to it, from History: "Emailed 10:14", "opened 10:31". */
const lastAt = (history: HistoryEntry[] | undefined, action: string) => history?.find((h) => h.action === action)?.at ?? null;

/** The recipient card's second line, by where delivery stands. */
function recipientSub(invoice: Invoice): string {
  const emailedAt = lastAt(invoice.history, "invoice.emailed");
  const openedAt = lastAt(invoice.history, "invoice.opened");
  if (invoice.status === "draft" || invoice.status === "awaiting_approval") {
    return invoice.billTo.contactName && invoice.billTo.name ? `${invoice.billTo.name}, gets the invoice` : invoice.billTo.email || "Gets the invoice";
  }
  if (invoice.deliveryStatus === "failed") return "Email not delivered";
  if (invoice.deliveryStatus === "pending") return "Email queued";
  if (!emailedAt) return invoice.billTo.email || "Not emailed";
  return `Emailed ${shortWhen(emailedAt)}${openedAt ? `, opened ${shortWhen(openedAt)}` : ""}`;
}

/** An approval card's second line: role while it's ahead, "Waiting since", then "Approved". */
function approverSub(entry: ApprovalEntry, current: number | null): string {
  if (entry.status === "approved" && entry.actedAt) return `Approved ${shortWhen(entry.actedAt)}`;
  if (entry.status === "returned" && entry.actedAt) return `Returned ${shortWhen(entry.actedAt)}`;
  if (entry.status === "waiting" && entry.step === current) return `Waiting since ${shortWhen(entry.since)}`;
  return entry.role ?? "Anyone who can approve invoices";
}

/**
 * Who the rule names, as "Accounts approval" (the default any-approver route, M:1467) or "Jordan Lee's approval".
 * Named steps whose people this invoice doesn't list (a draft under the amount) fall back to plain "approval".
 */
function ruleApproval(lists: BillingLists, invoice: Invoice): string {
  if (lists.approval.steps.every((step) => step.length === 0)) return `${approverWords(null).possessive} approval`;
  const names = namedApprovers(invoice.status === "draft" ? (invoice.plannedApprovers ?? []) : (invoice.approval ?? []));
  return names ? `${approverWords(names).possessive} approval` : "approval";
}

/** The rule in one faint line under the route, as the mock's "Invoices over USD 50,000 need Accounts approval". */
function approvalRuleNote(lists: BillingLists, invoice: Invoice): string {
  const rule = lists.approval;
  const where = "Change it in Settings, Invoices.";
  if (rule.mode === "all") return `Every invoice needs ${ruleApproval(lists, invoice)}. ${where}`;
  const threshold = rule.thresholds[invoice.currency];
  if (rule.mode === "above" && threshold !== undefined) return `Invoices over ${thresholdMoney(threshold, invoice.currency)} need ${ruleApproval(lists, invoice)}. ${where}`;
  return `Invoices go to the customer without approval. ${where}`;
}

function ApprovalRoute({ invoice, lists }: { invoice: Invoice; lists: BillingLists }) {
  const isDraft = invoice.status === "draft";
  const live = (invoice.approval ?? []).filter((a) => a.status !== "cancelled" && a.status !== "returned");
  const waitingSteps = live.filter((a) => a.status === "waiting").map((a) => a.step);
  const current = waitingSteps.length ? Math.min(...waitingSteps) : null;
  const delivered = invoice.status === "sent" || invoice.status === "paid" || invoice.status === "void";
  const approverCards = isDraft
    ? (invoice.plannedApprovers ?? []).map((p, i) => <RouteStep key={`p${i}`} n={p.step} name={p.who} sub={p.role ?? "Anyone who can approve invoices"} pill="Approve" state="" />)
    : live.map((a, i) => (
        <RouteStep key={`a${i}`} n={a.step} name={a.actedBy ?? a.who} sub={approverSub(a, current)} pill="Approve" state={a.status === "approved" ? "ok" : a.step === current ? "now" : ""} />
      ));
  const lastStep = Math.max(0, ...(isDraft ? (invoice.plannedApprovers ?? []).map((p) => p.step) : live.map((a) => a.step)));
  const recipientName = invoice.billTo.contactName || invoice.billTo.name || "No customer yet";
  return (
    <>
      <p className="section-title">{invoice.kind === "credit_note" ? "Delivery" : "Approval and delivery"}</p>
      <ol className="route">
        {approverCards}
        <RouteStep n={lastStep + 1} name={recipientName} sub={recipientSub(invoice)} pill="Receives" state={delivered && invoice.deliveryStatus !== "failed" && invoice.deliveryStatus !== "pending" ? "ok" : ""} />
      </ol>
      {invoice.kind === "invoice" && (
        <p className="faint" style={{ fontSize: ".75rem", margin: "0 0 18px" }}>
          {approvalRuleNote(lists, invoice)}
        </p>
      )}
    </>
  );
}

// --- Draft --------------------------------------------------------------------------------------------------

/** "Sam Sales, deal owner, gets a copy …", or with a team: "Sam Sales, deal owner, and Jordan Lee from the deal team get a copy …". */
function copiesLine(ownerName: string, teamNames: string[]): string {
  if (teamNames.length === 0) return `${ownerName}, deal owner, gets a copy of the sent invoice.`;
  return `${ownerName}, deal owner, and ${joinNames(teamNames)} from the deal team get a copy of the sent invoice.`;
}

function DraftSide({ invoice, lists, canWrite, editing, draft, onDraft, actions }: InvoiceSideProps) {
  const returned = (invoice.approval ?? []).find((a) => a.status === "returned");
  const isCredit = invoice.kind === "credit_note";
  return (
    <>
      <h3>{invoice.billTo.name || "No customer yet"}</h3>
      <p className="sub">{invoice.deal ? `From ${invoice.forPoc ? "the proof of concept on " : ""}deal ${invoice.deal.name}` : invoice.credits ? `Credits ${invoice.credits.number ?? "an invoice"}` : ""}</p>
      {/* App-only: a credit note says what issuing it does. */}
      {isCredit && invoice.credits && (
        <p className="muted" style={{ fontSize: ".8125rem", margin: "-8px 0 16px" }}>
          Issuing it voids <Link to={`/invoices/${invoice.credits.id}`}>{invoice.credits.number ?? "that invoice"}</Link>.
        </p>
      )}
      <label className="dlg-field" style={{ marginBottom: 18 }}>
        Template
        <select className="inline" style={{ height: 32, width: "100%" }} value={draft.templateId} disabled={!canWrite || actions.busy} onChange={(e) => onDraft({ ...draft, templateId: e.target.value })}>
          {lists.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.isDefault ? `${t.name} (default)` : t.name}
            </option>
          ))}
        </select>
      </label>
      {returned && (
        <div className="notice">
          <Icon name="alert" />
          <div>
            <b>Returned by {returned.actedBy ?? returned.who}</b>
            <br />“{returned.note}”
          </div>
        </div>
      )}
      {editing && <EditFields invoice={invoice} draft={draft} onDraft={onDraft} />}
      <ApprovalRoute invoice={invoice} lists={lists} />
      <IssuerRows invoice={invoice} lists={lists} canWrite={canWrite && !actions.busy} draft={draft} onDraft={onDraft} />
      <ShowOnInvoice invoice={invoice} lists={lists} canWrite={canWrite && !actions.busy} draft={draft} onDraft={onDraft} />
      {invoice.dealOwner && !isCredit && (
        <>
          <p className="section-title">Copies</p>
          <div className="box">
            <div className="task" style={{ border: 0, padding: 0 }}>
              {copiesLine(invoice.dealOwner.name, (invoice.dealTeam ?? []).map((person) => person.name))}
            </div>
          </div>
        </>
      )}
      {/* App-only: a draft has no number yet, so it can be deleted without leaving a gap. */}
      {canWrite && !editing && (
        <button className="btn quiet" type="button" disabled={actions.busy} onClick={actions.onDelete}>
          Delete draft
        </button>
      )}
    </>
  );
}

/** The default enabled account of a profile in a currency, as a new draft starts with it; none: no account. */
function defaultBankIds(lists: BillingLists, businessId: string, currency: string): string[] {
  const offered = lists.bankAccounts.filter((b) => b.enabled && b.businessId === businessId && b.currency === currency);
  const pick = offered.find((b) => b.isDefault) ?? (offered.length === 1 ? offered[0] : undefined);
  return pick ? [pick.id] : [];
}

/**
 * Details (business-entities mock, frame 4): From and Currency start from the deal and can change while it's a
 * draft; the ticked bank account moves with them, to that profile's default in that currency. A credit note keeps
 * its invoice's, so both are text there. The number comes from From's series when it's sent.
 */
function IssuerRows({ invoice, lists, canWrite, draft, onDraft }: { invoice: Invoice; lists: BillingLists; canWrite: boolean; draft: InvoiceDraft; onDraft: (next: InvoiceDraft) => void }) {
  const profile = lists.profiles.find((p) => p.id === draft.businessId);
  const isCredit = invoice.kind === "credit_note";
  const change = (businessId: string, currency: string) => onDraft({ ...draft, businessId, currency, bankAccountIds: defaultBankIds(lists, businessId, currency) });
  const currencies = [...new Set([draft.currency, ...lists.currencies])].sort();
  const next = profile && (isCredit ? formatNumber(profile.creditPrefix, profile.nextCredit) : formatNumber(profile.invoicePrefix, profile.nextInvoice));
  return (
    <>
      <p className="section-title">Details</p>
      <dl className="props">
        <dt>From</dt>
        <dd>
          {isCredit ? (
            profile && profileName(profile)
          ) : (
            <select className="inline" aria-label="From" value={draft.businessId} disabled={!canWrite} onChange={(e) => change(e.target.value, draft.currency)}>
              {lists.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {profileName(p)}
                </option>
              ))}
            </select>
          )}
        </dd>
        <dt>Currency</dt>
        <dd>
          {isCredit ? (
            draft.currency
          ) : (
            <select className="inline" aria-label="Currency" value={draft.currency} disabled={!canWrite} onChange={(e) => change(draft.businessId, e.target.value)}>
              {currencies.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          )}
        </dd>
        {next && (
          <>
            <dt>Number</dt>
            <dd className="faint">{next} when sent</dd>
          </>
        )}
      </dl>
    </>
  );
}

/** "Show on invoice": which bank accounts and payment links print, and the seal. */
function ShowOnInvoice({ invoice, lists, canWrite, draft, onDraft }: { invoice: Invoice; lists: BillingLists; canWrite: boolean; draft: InvoiceDraft; onDraft: (next: InvoiceDraft) => void }) {
  const isInvoice = invoice.kind === "invoice";
  // Only the From profile's accounts in the draft's currency (mock frame 4): they follow both dropdowns.
  const banks = isInvoice ? lists.bankAccounts.filter((b) => b.enabled && b.businessId === draft.businessId && b.currency === draft.currency) : [];
  const profile = lists.profiles.find((p) => p.id === draft.businessId);
  const links = isInvoice ? lists.paymentLinks.filter((l) => l.enabled) : [];
  const sealMode = lists.seal.mode;
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  const sealWhen = (invoice.plannedApprovers ?? []).length > 0 ? "added on approval" : "added when sent";
  if (banks.length === 0 && links.length === 0 && sealMode === "never" && !isInvoice) return null;
  return (
    <>
      <p className="section-title">Show on invoice</p>
      <div className="box">
        {banks.map((b) => (
          <label key={b.id} className="check">
            <input type="checkbox" disabled={!canWrite} checked={draft.bankAccountIds.includes(b.id)} onChange={(e) => onDraft({ ...draft, bankAccountIds: toggle(draft.bankAccountIds, b.id, e.target.checked) })} />
            Bank transfer, {b.bankName || b.label} ({b.currency})
          </label>
        ))}
        {/* v3 differs: the mock's per-invoice "Pay online with Stripe" line (M:1477) is left out on the owner's call:
            invoices go to businesses, so the Pay link is one workspace switch in Settings, Payment methods. */}
        {links.map((l) => (
          <label key={l.id} className="check">
            <input type="checkbox" disabled={!canWrite} checked={draft.paymentLinkIds.includes(l.id)} onChange={(e) => onDraft({ ...draft, paymentLinkIds: toggle(draft.paymentLinkIds, l.id, e.target.checked) })} />
            Pay online with {l.name}
          </label>
        ))}
        {isInvoice && banks.length === 0 && (
          <p className="faint" style={{ margin: "0 0 8px" }}>
            No {draft.currency} bank account on {profile ? profileName(profile) : "this business"}. Add one in its Bank accounts tab.
          </p>
        )}
        {sealMode !== "never" && (
          <label className="check" style={{ margin: 0 }}>
            <input
              type="checkbox"
              // "Always" in Settings puts the seal on every invoice: shown ticked and fixed.
              disabled={!canWrite || sealMode === "always"}
              checked={sealMode === "always" || draft.applySeal}
              onChange={(e) => onDraft({ ...draft, applySeal: e.target.checked })}
            />
            Company seal <span className="faint">&nbsp;{sealWhen}</span>
          </label>
        )}
      </div>
    </>
  );
}

/**
 * App-only, while editing: who it's billed to, the due date and notes. The mock edits only lines in the paper;
 * these fields have nowhere else to live, so they sit in the side panel in its field style.
 */
function EditFields({ invoice, draft, onDraft }: { invoice: Invoice; draft: InvoiceDraft; onDraft: (next: InvoiceDraft) => void }) {
  const setBillTo = (patch: Partial<BillTo>) => onDraft({ ...draft, billTo: { ...draft.billTo, ...patch } });
  return (
    <>
      <p className="section-title">Bill to</p>
      <div className="box">
        <label className="dlg-field">
          Company or person
          <input value={draft.billTo.name} maxLength={200} onChange={(e) => setBillTo({ name: e.target.value })} />
        </label>
        <label className="dlg-field">
          Attention of
          <input value={draft.billTo.contactName} maxLength={200} onChange={(e) => setBillTo({ contactName: e.target.value })} />
        </label>
        <label className="dlg-field">
          Email it goes to
          <input type="email" value={draft.billTo.email} maxLength={254} onChange={(e) => setBillTo({ email: e.target.value })} />
        </label>
        <label className="dlg-field">
          Address
          <textarea rows={3} value={draft.billTo.address} maxLength={1000} onChange={(e) => setBillTo({ address: e.target.value })} />
        </label>
        <TaxIdsEditor taxIds={draft.billTo.taxIds} onChange={(taxIds) => setBillTo({ taxIds })} />
      </div>
      <p className="section-title">Due date and notes</p>
      <div className="box">
        {invoice.kind === "invoice" && (
          <label className="dlg-field">
            Due date
            <input type="date" value={draft.dueDate} min={invoice.issueDate} required onChange={(e) => onDraft({ ...draft, dueDate: e.target.value })} />
          </label>
        )}
        <label className="dlg-field" style={{ margin: 0 }}>
          Notes on the invoice
          <textarea rows={3} value={draft.notes} maxLength={4000} onChange={(e) => onDraft({ ...draft, notes: e.target.value })} />
        </label>
      </div>
    </>
  );
}

/** The customer's tax registrations printed under their name. Copied onto the invoice, so later edits to the company don't change it. */
function TaxIdsEditor({ taxIds, onChange }: { taxIds: BillTo["taxIds"]; onChange: (next: BillTo["taxIds"]) => void }) {
  return (
    <div className="dlg-field" style={{ margin: 0 }}>
      <span>Their tax IDs</span>
      {taxIds.map((t, i) => (
        <div key={i} style={{ display: "flex", gap: 6 }}>
          <input aria-label={`Tax ID ${i + 1} label`} placeholder="EIN" value={t.label} maxLength={60} style={{ width: 80 }} onChange={(e) => onChange(taxIds.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
          <input aria-label={`Tax ID ${i + 1} number`} value={t.value} maxLength={80} style={{ flex: 1, minWidth: 0 }} onChange={(e) => onChange(taxIds.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
          <button className="btn quiet" type="button" aria-label={`Remove tax ID ${i + 1}`} onClick={() => onChange(taxIds.filter((_, j) => j !== i))}>
            <Icon name="close" />
          </button>
        </div>
      ))}
      {taxIds.length < 10 && (
        <button className="btn quiet" type="button" style={{ justifySelf: "start" }} onClick={() => onChange([...taxIds, { label: "", value: "" }])}>
          <Icon name="plus" />
          Add tax ID
        </button>
      )}
    </div>
  );
}

// --- Waiting ------------------------------------------------------------------------------------------------

function WaitingSide({ invoice, lists, actions }: InvoiceSideProps) {
  const waiting = (invoice.approval ?? []).filter((a) => a.status === "waiting");
  const current = waiting.length ? Math.min(...waiting.map((a) => a.step)) : null;
  const currentEntries = waiting.filter((a) => a.step === current);
  const names = currentEntries.map((a) => a.who);
  const named = names.length > 0 && !names.includes("Any approver");
  // "Accounts checks the invoice…" (M:1482) for the default route; named approvers check it by name.
  const checker = approverWords(namedApprovers(currentEntries));
  const lastStep = Math.max(0, ...waiting.map((a) => a.step));
  const finalStep = current !== null && current === lastStep;
  const recipient = invoice.billTo.contactName || invoice.billTo.name || "the customer";
  const approving = finalStep ? `Approving gives it a number${invoice.applySeal || lists.seal.mode === "always" ? ", adds the seal" : ""} and emails it to ${recipient}.` : "Approving passes it to the next step.";
  return (
    <>
      <h3>{named ? `Waiting for ${names.join(", ")}` : "Waiting for an approver"}</h3>
      <p className="sub">
        {checker.who} {checker.plural ? "check" : "checks"} the invoice before it reaches the customer.
      </p>
      <ApprovalRoute invoice={invoice} lists={lists} />
      {invoice.canApprove && (
        <div className="box" style={{ borderStyle: "dashed" }}>
          <p className="section-title" style={{ marginBottom: 6 }}>
            Your approval
          </p>
          <p className="muted" style={{ fontSize: ".8125rem", margin: "0 0 12px" }}>
            Check the preview. {approving}
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" type="button" disabled={actions.busy} onClick={actions.onApprove}>
              {finalStep ? "Approve and send" : "Approve"}
            </button>
            <button className="btn" type="button" disabled={actions.busy} onClick={actions.onReturn}>
              Return
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// --- Sent, paid, void ---------------------------------------------------------------------------------------

function SentSide({ invoice, lists, canWrite, actions }: InvoiceSideProps) {
  const isCredit = invoice.kind === "credit_note";
  const canCredit = !isCredit && !invoice.creditedBy && (invoice.status === "sent" || invoice.status === "paid");
  return (
    <>
      <h3>{invoice.number}</h3>
      <p className="sub">
        {invoiceMoney(invoice.totalMinor, invoice.currency)}
        {isCredit ? `, credits ${invoice.credits?.number ?? "an invoice"}` : `, due ${paperDate(invoice.dueDate)}`}
      </p>
      {invoice.deliveryStatus === "failed" && (
        <div className="notice" role="alert">
          <Icon name="alert" />
          <div>
            <b>Email not delivered</b>
            <br />
            {invoice.deliveryError || "Unknown reason"}. Check the address and choose Email again.
          </div>
        </div>
      )}
      <CreditLinks invoice={invoice} />
      <ApprovalRoute invoice={invoice} lists={lists} />
      <p className="section-title">History</p>
      <InvoiceHistory invoice={invoice} />
      {canWrite && invoice.status !== "void" && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn" type="button" disabled={actions.busy} onClick={actions.onCopyLink}>
            Copy invoice link
          </button>
          {canCredit && (
            <button className="btn" type="button" disabled={actions.busy} onClick={actions.onCreditNote}>
              Issue credit note
            </button>
          )}
          {/* App-only: send the email again (after a failure, or on request). A credit note offers it only after
              a failed delivery, so one whose email could not go out is never left without a way to retry. */}
          {(!isCredit || invoice.deliveryStatus === "failed") && (
            <button className="btn" type="button" disabled={actions.busy} onClick={actions.onEmailAgain}>
              Email again
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** App-only: where a credit note and its invoice point at each other. */
function CreditLinks({ invoice }: { invoice: Invoice }) {
  if (invoice.creditedBy) {
    return (
      <p className="muted" style={{ fontSize: ".8125rem", margin: "-8px 0 16px" }}>
        Credited by <Link to={`/invoices/${invoice.creditedBy.id}`}>{invoice.creditedBy.number ?? "a draft credit note"}</Link>.
      </p>
    );
  }
  if (invoice.kind === "credit_note" && invoice.credits) {
    return (
      <p className="muted" style={{ fontSize: ".8125rem", margin: "-8px 0 16px" }}>
        Credits <Link to={`/invoices/${invoice.credits.id}`}>{invoice.credits.number ?? "an invoice"}</Link>.
      </p>
    );
  }
  return null;
}

interface HistoryLine {
  icon: IconName;
  text: ReactNode;
  when: string;
}

/**
 * History in the mock's wording. Approval and numbering are one step to a reader, so the last approval, the
 * number and the seal read as one line: "Approved by Jordan Lee. Number INV-0042 given, seal applied".
 */
export function historyLines(invoice: Pick<Invoice, "history" | "billTo" | "paidNote">): HistoryLine[] {
  const history = invoice.history ?? [];
  const sealed = history.some((h) => h.action === "invoice.seal_applied");
  const recipient = invoice.billTo.contactName || invoice.billTo.name || "The customer";
  const lines: HistoryLine[] = [];
  for (const entry of history) {
    const who = entry.actor ?? "Someone";
    const numbered = `Number ${entry.detail.number ?? ""} given${sealed ? ", seal applied" : ""}`;
    const approvedSameMoment = (sent: HistoryEntry) =>
      history.find((h) => h.action === "invoice.approved" && h.actor === sent.actor && Math.abs(Date.parse(h.at) - Date.parse(sent.at)) < 60_000);
    switch (entry.action) {
      case "invoice.paid":
        lines.push({ icon: "check", text: `Marked paid by ${who}${invoice.paidNote ? `. ${invoice.paidNote}` : ""}`, when: entry.detail.paidOn ? paperDate(entry.detail.paidOn) : dayOnly(entry.at) });
        break;
      case "invoice.opened":
        lines.push({ icon: "globe", text: `${recipient} opened the invoice page`, when: longWhen(entry.at) });
        break;
      case "invoice.emailed":
        // The mock names the person it went to (M:1491); the address it was sent to stays one hover away.
        lines.push({
          icon: "mail",
          text: (
            <>
              Emailed to <span title={entry.detail.to ?? undefined}>{recipient}</span> with PDF{entry.detail.copyTo ? `, copy to ${entry.detail.copyTo}` : ""}
            </>
          ),
          when: longWhen(entry.at),
        });
        break;
      case "invoice.sent":
      case "credit_note.sent": {
        const approval = approvedSameMoment(entry);
        const verb = entry.action === "credit_note.sent" ? "Issued" : "Sent";
        lines.push({ icon: "check", text: approval ? `Approved by ${approval.actor ?? "Someone"}. ${numbered}` : `${verb} by ${who}. ${numbered}`, when: longWhen(entry.at) });
        break;
      }
      case "invoice.approved": {
        // The final approval is told together with the number (above); earlier steps stand alone.
        const sentWithIt = history.some((h) => (h.action === "invoice.sent" || h.action === "credit_note.sent") && approvedSameMoment(h) === entry);
        if (!sentWithIt) lines.push({ icon: "check", text: `Approved by ${who}`, when: longWhen(entry.at) });
        break;
      }
      case "invoice.returned":
        lines.push({ icon: "alert", text: `Returned by ${who}`, when: longWhen(entry.at) });
        break;
      case "invoice.withdrawn":
        lines.push({ icon: "note", text: `Withdrawn by ${who}`, when: longWhen(entry.at) });
        break;
      case "invoice.submitted":
        lines.push({ icon: "note", text: `Sent for approval by ${who}`, when: longWhen(entry.at) });
        break;
    }
  }
  return lines;
}

function InvoiceHistory({ invoice }: { invoice: Invoice }) {
  const lines = historyLines(invoice);
  if (lines.length === 0) return <p className="faint" style={{ fontSize: ".8125rem" }}>Nothing yet.</p>;
  return (
    <ol className="timeline" aria-label="History">
      {lines.map((line, i) => (
        <li key={i}>
          <span className="dot">
            <Icon name={line.icon} />
          </span>
          <div>
            {line.text}
            <time>{line.when}</time>
          </div>
        </li>
      ))}
    </ol>
  );
}
