import { Icon } from "../../components/Icon";
import { minorDigits } from "../../lib/money";
import {
  type BillingLists,
  type Invoice,
  type PaperView,
  approverWords,
  daysBetween,
  draftTotals,
  invoiceMoney,
  paperDate,
  rateLabel,
  taxGroupLabel,
} from "../../lib/invoices";
import { type InvoiceDraft, type LineDraft, newLineKey, parsedLines } from "./invoice-draft";

// The mock's `.paper.editing` (renderPaper with inv.editing): the same paper as the preview, with the lines as
// inputs and the totals moving as you type. Everything around the lines is drawn here from the same data the
// server's paper uses (GET /api/invoices/:id/paper), so editing doesn't jump to a different-looking page.

const MAX_LINES = 100;

/** A line amount as the paper prints it: the number only, with the currency's decimals ("690,000.00"). */
function formatAmountOnly(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return (minor / 10 ** digits).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

interface InvoicePaperProps {
  invoice: Invoice;
  paper: PaperView;
  lists: BillingLists;
  draft: InvoiceDraft;
  onChange: (next: InvoiceDraft) => void;
}

export function InvoicePaper({ invoice, paper, lists, draft, onChange }: InvoicePaperProps) {
  const template = lists.templates.find((t) => t.id === draft.templateId) ?? paper.template;
  const layout = template.layout;
  const title = invoice.kind === "credit_note" ? "Credit note" : template.title;
  const setLine = (key: number, patch: Partial<LineDraft>) => onChange({ ...draft, lines: draft.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) });
  const defaultRateIds = lists.taxRates.filter((r) => r.isDefault).map((r) => r.id);
  const addLine = () => onChange({ ...draft, lines: [...draft.lines, { key: newLineKey(), description: "", quantity: "1", price: "", taxRateIds: defaultRateIds.slice(0, 1) }] });

  return (
    <div className={`paper tpl-${layout} editing`} aria-label="Edit draft" role="form">
      <div className="watermark">{invoice.status === "awaiting_approval" ? "Waiting for approval. Not sent yet." : "Draft. Not sent yet."}</div>
      <PaperHeader invoice={invoice} paper={paper} layout={layout} title={title} useIcon={template.options.useIcon} dueDate={draft.dueDate} />
      <PaperParties paper={paper} draft={draft} showTaxIds={template.options.showTaxIds} kind={invoice.kind} />
      <table>
        <thead>
          <tr>
            <th>Description</th>
            <th className="r">Qty</th>
            <th className="r">Unit price</th>
            <th className="r">Tax</th>
            <th className="r">Amount ({invoice.currency})</th>
          </tr>
        </thead>
        <tbody>
          {draft.lines.map((line, index) => (
            <EditLine key={line.key} line={line} index={index} draft={draft} lists={lists} currency={invoice.currency} onLine={setLine} onRemove={() => onChange({ ...draft, lines: draft.lines.filter((l) => l.key !== line.key) })} />
          ))}
        </tbody>
      </table>
      {draft.lines.length < MAX_LINES && (
        <button className="btn quiet" type="button" style={{ margin: "-6px 0 14px" }} onClick={addLine}>
          <Icon name="plus" />
          Add line
        </button>
      )}
      <PaperSums invoice={invoice} draft={draft} lists={lists} />
      {invoice.kind === "invoice" && template.options.showPaymentMethods && <PaperPay draft={draft} lists={lists} payOnline={paper.payOnline} currency={invoice.currency} />}
      {template.options.showNotes && draft.notes.trim() && (
        <div className="notes">
          <div className="lbl">Notes</div>
          <span style={{ whiteSpace: "pre-line" }}>{draft.notes}</span>
        </div>
      )}
      {paper.sealPending && <SealPlaceholder approvalNeeded={paper.approvalNeeded} approverNames={paper.approverNames} />}
      {template.options.footer && <div className="foot" style={{ whiteSpace: "pre-line" }}>{template.options.footer}</div>}
    </div>
  );
}

function PaperHeader({ invoice, paper, layout, title, useIcon, dueDate }: { invoice: Invoice; paper: PaperView; layout: string; title: string; useIcon: boolean; dueDate: string }) {
  const seller = paper.seller;
  const legalName = seller.legalName || seller.name;
  const letter = (seller.name.trim()[0] ?? "·").toUpperCase();
  const days = daysBetween(invoice.issueDate, dueDate);
  const image = useIcon ? seller.icon : seller.logo;
  const brand =
    layout === "compact" ? (
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        {seller.icon ? <img className="icon" src={seller.icon} alt="" /> : <div className="mark">{letter}</div>}
        <div>
          <b>{legalName}</b>
          <br />
          <span className="muted">{[seller.address.split("\n").filter(Boolean).at(-1), seller.country].filter(Boolean).join(", ")}</span>
        </div>
      </div>
    ) : (
      <>
        {image ? <img className="logo-full" src={image} alt={seller.name} /> : <div className="mark">{letter}</div>}
        <div style={{ marginTop: 12 }}>
          <b>{legalName || "—"}</b>
          <br />
          <span className="muted" style={{ whiteSpace: "pre-line" }}>
            {[seller.address, seller.country, seller.email].filter(Boolean).join("\n")}
          </span>
        </div>
      </>
    );
  return (
    <div className="ph">
      <div>{brand}</div>
      <div>
        <h1>{title}</h1>
        <div className="meta">
          Number <b>{paper.approvalNeeded ? "given when approved" : "given when sent"}</b>
          {paper.creditsNumber && (
            <>
              <br />
              For invoice <b>{paper.creditsNumber}</b>
            </>
          )}
          <br />
          Issued <b>{paperDate(invoice.issueDate)}</b>
          {invoice.kind === "invoice" && (
            <>
              <br />
              Due <b>{paperDate(dueDate)}</b> {days > 0 && <span className="faint">({days} {days === 1 ? "day" : "days"})</span>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function PaperParties({ paper, draft, showTaxIds, kind }: { paper: PaperView; draft: InvoiceDraft; showTaxIds: boolean; kind: Invoice["kind"] }) {
  const billTo = draft.billTo;
  const rows = [
    billTo.contactName ? `Attn: ${billTo.contactName}` : "",
    billTo.address,
    showTaxIds ? billTo.taxIds.filter((t) => t.label && t.value).map((t) => `${t.label} ${t.value}`).join("\n") : "",
  ].filter(Boolean);
  return (
    <div className="parties">
      <div>
        <div className="lbl">{kind === "credit_note" ? "Credited to" : "Bill to"}</div>
        <b>{billTo.name || "—"}</b>
        {rows.length > 0 && <div style={{ whiteSpace: "pre-line" }}>{rows.join("\n")}</div>}
      </div>
      <div>
        {showTaxIds && paper.seller.taxIds.length > 0 && (
          <>
            <div className="lbl">Our tax details</div>
            <div style={{ whiteSpace: "pre-line" }}>{paper.seller.taxIds.map((t) => `${t.label} ${t.value}`).join("\n")}</div>
          </>
        )}
      </div>
    </div>
  );
}

interface EditLineProps {
  line: LineDraft;
  index: number;
  draft: InvoiceDraft;
  lists: BillingLists;
  currency: string;
  onLine: (key: number, patch: Partial<LineDraft>) => void;
  onRemove: () => void;
}

/** One line as inputs: description, qty, unit price, one tax group (the mock's 150px select), and the amount. */
function EditLine({ line, index, draft, lists, currency, onLine, onRemove }: EditLineProps) {
  const parsed = parsedLines(draft, currency)[index]!;
  const amountMinor = Math.round(((parsed.quantityMilli ?? 0) * (parsed.unitPriceMinor ?? 0)) / 1000);
  const n = index + 1;
  return (
    <tr>
      <td>
        <input aria-label={`Line ${n} description`} placeholder="Description" value={line.description} maxLength={2000} onChange={(e) => onLine(line.key, { description: e.target.value })} />
      </td>
      <td style={{ width: 64 }}>
        <input className="r" aria-label={`Line ${n} quantity`} inputMode="decimal" value={line.quantity} onChange={(e) => onLine(line.key, { quantity: e.target.value })} />
      </td>
      <td style={{ width: 116 }}>
        <input className="r" aria-label={`Line ${n} unit price`} inputMode="decimal" value={line.price} onChange={(e) => onLine(line.key, { price: e.target.value })} />
      </td>
      <td style={{ width: 150 }}>
        <TaxSelect line={line} lists={lists} label={`Line ${n} tax`} onPick={(taxRateIds) => onLine(line.key, { taxRateIds })} />
      </td>
      <td className="r">
        {formatAmountOnly(amountMinor, currency)}
        {/* App-only: the mock's lines can't be removed; a quiet control keeps that possible. */}
        {draft.lines.length > 1 && (
          <button className="line-remove" type="button" aria-label={`Remove line ${n}`} onClick={onRemove}>
            <Icon name="close" />
          </button>
        )}
      </td>
    </tr>
  );
}

/**
 * One select of tax groups per line, as the mock has it. A line saved with several rates (possible before this
 * select) keeps them as an extra option until someone picks another.
 */
function TaxSelect({ line, lists, label, onPick }: { line: LineDraft; lists: BillingLists; label: string; onPick: (ids: string[]) => void }) {
  const value = line.taxRateIds.join(",");
  const known = new Set(lists.taxRates.map((r) => r.id));
  const isCombination = line.taxRateIds.length > 1 || (line.taxRateIds.length === 1 && !known.has(line.taxRateIds[0]!));
  const combinationLabel = line.taxRateIds
    .map((id) => lists.taxRates.find((r) => r.id === id))
    .map((r) => (r ? rateLabel(r) : "Archived rate"))
    .join(" + ");
  return (
    <select aria-label={label} value={value} onChange={(e) => onPick(e.target.value ? e.target.value.split(",") : [])}>
      <option value="">No tax</option>
      {lists.taxRates.map((rate) => (
        <option key={rate.id} value={rate.id}>
          {taxGroupLabel(rate)}
        </option>
      ))}
      {isCombination && <option value={value}>{combinationLabel}</option>}
    </select>
  );
}

/** The mock's `.sums`: Subtotal, one row per tax name and rate, then "Total due". */
function PaperSums({ invoice, draft, lists }: { invoice: Invoice; draft: InvoiceDraft; lists: BillingLists }) {
  const parsed = parsedLines(draft, invoice.currency).map((p) => ({ quantityMilli: p.quantityMilli ?? 0, unitPriceMinor: p.unitPriceMinor ?? 0, taxRateIds: p.taxRateIds }));
  // Archived rates a line still carries count, as they do in the totals the server saves.
  const totals = draftTotals(parsed, [...lists.taxRates, ...lists.archivedTaxRates]);
  return (
    <div className="sums" aria-label="Totals">
      <span className="muted">Subtotal</span>
      <span className="r">{invoiceMoney(totals.subtotalMinor, invoice.currency)}</span>
      {totals.taxes.map((t) => (
        <span key={`${t.name}${t.rateBp}`} style={{ display: "contents" }}>
          <span className="muted">{rateLabel(t)}</span>
          <span className="r">{invoiceMoney(t.amountMinor, invoice.currency)}</span>
        </span>
      ))}
      <span className="tot">{invoice.kind === "credit_note" ? "Total credit" : "Total due"}</span>
      <span className="tot r">{invoiceMoney(totals.totalMinor, invoice.currency)}</span>
    </div>
  );
}

/** "Pay by bank transfer" | "Pay online", from what "Show on invoice" ticks. */
function PaperPay({ draft, lists, payOnline, currency }: { draft: InvoiceDraft; lists: BillingLists; payOnline: boolean; currency: string }) {
  const banks = lists.bankAccounts.filter((b) => draft.bankAccountIds.includes(b.id) && b.currency === currency);
  const links = lists.paymentLinks.filter((l) => draft.paymentLinkIds.includes(l.id));
  if (banks.length === 0 && links.length === 0 && !payOnline) return null;
  return (
    <div className="pay">
      {banks.length > 0 && (
        <div style={{ whiteSpace: "pre-line" }}>
          <div className="lbl">Pay by bank transfer</div>
          {/* Same lines as src/invoices/render.ts bankAccountLines: one block, accounts spaced apart, reference last. */}
          {banks
            .map((b) =>
              [
                [b.bankName, b.bankAddress.split("\n")[0]].filter(Boolean).join(", "),
                b.holder && `Account name ${b.holder}`,
                b.iban && `IBAN ${b.iban}`,
                b.swift && `SWIFT ${b.swift}`,
                b.accountNumber && `Account number ${b.accountNumber}`,
                b.routingCode && `Routing or sort code ${b.routingCode}`,
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")}
          {"\nReference: the invoice number"}
        </div>
      )}
      {(payOnline || links.length > 0) && (
        <div>
          <div className="lbl">Pay online</div>
          {payOnline && <div>Card or bank debit through Stripe, from the Pay button on this invoice's page.</div>}
          {links.map((l) => (
            <div key={l.id}>{l.name}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Before approval: the dashed "Seal" slot and a faint note, exactly where the seal will go. */
export function SealPlaceholder({ approvalNeeded, approverNames }: { approvalNeeded: boolean; approverNames: string[] | null }) {
  const approver = approverWords(approverNames);
  return (
    <div className="approved">
      <div className="upload">
        <span className="thumb faint" style={{ fontSize: ".7rem", textAlign: "center" }}>
          Seal
        </span>
      </div>
      <div>
        <span className="faint">{approvalNeeded
            ? `The company seal and approver name are added when ${approver.who} ${approver.plural ? "approve" : "approves"}.`
            : "The company seal is added when it is sent."}</span>
      </div>
    </div>
  );
}
