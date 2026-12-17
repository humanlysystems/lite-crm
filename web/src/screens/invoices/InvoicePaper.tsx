import { type ReactNode, useMemo, useState } from "react";
import { paperStyle, scopePaperCss } from "../../../../src/invoices/paper-css";
import { useStyleSheet } from "../../lib/use-style-sheet";
import { Icon } from "../../components/Icon";
import { ProductSheet } from "../../components/ProductPicker";
import { DiscountAllSheet } from "./DiscountAllSheet";
import { minorDigits } from "../../lib/money";
import { quantityText } from "../../lib/products";
import {
  type BillingLists,
  type Invoice,
  type PaperView,
  approverWords,
  amountInputText,
  daysBetween,
  discountInputText,
  discountOff,
  draftTotals,
  invoiceMoney,
  paperDate,
  rateLabel,
  roundHalfUp,
  taxGroupLabel,
} from "../../lib/invoices";
import { type InvoiceDraft, type LineDraft, newLineKey, parsedLines } from "./invoice-draft";

// The mock's `.paper.editing` (renderPaper with inv.editing): the same paper as the preview, with the lines as
// inputs and the totals moving as you type. Everything around the lines is drawn here from the same data the
// server's paper uses (GET /api/invoices/:id/paper), in the same markup as src/invoices/render.ts, and styled by
// the server's own paper rules (src/invoices/paper-css.ts) scoped to this element. So whichever of the ten
// layouts the draft picks, editing looks like the preview and the PDF, and switches as soon as it's picked.

/** Same as the server's MAX_INVOICE_LINES (src/invoices/repo.ts). */
const MAX_LINES = 200;
/** The element the paper's rules are scoped to (see scopePaperCss). */
const PAPER_SCOPE = "invoice-sheet";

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

type Totals = ReturnType<typeof draftTotals>;
type Template = PaperView["template"];

export function InvoicePaper({ invoice, paper, lists, draft, onChange }: InvoicePaperProps) {
  const template: Template = lists.templates.find((t) => t.id === draft.templateId) ?? paper.template;
  const layout = template.layout;
  const accent = template.options.accent;
  // The phone rules follow the window at 760px, as the app's own paper rules did: the editor is never framed.
  useStyleSheet(useMemo(() => scopePaperCss(paperStyle(layout, accent, "", "viewport"), `.${PAPER_SCOPE}`), [layout, accent]));
  const title = invoice.kind === "credit_note" ? "Credit note" : template.title;
  const totals = useMemo(() => {
    const parsed = parsedLines(draft, draft.currency).map((p) => ({ quantityMilli: p.quantityMilli ?? 0, unitPriceMinor: p.unitPriceMinor ?? 0, ...p.discount, taxRateIds: p.taxRateIds }));
    // Archived rates a line still carries count, as they do in the totals the server saves.
    return draftTotals(parsed, [...lists.taxRates, ...lists.archivedTaxRates]);
  }, [draft, lists.taxRates, lists.archivedTaxRates]);
  const setLine = (key: number, patch: Partial<LineDraft>) => onChange({ ...draft, lines: draft.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) });
  const defaultRateIds = lists.taxRates.filter((r) => r.isDefault).map((r) => r.id);
  const [pickingProduct, setPickingProduct] = useState(false);
  const [discountingAll, setDiscountingAll] = useState(false);
  // A product adds a line filled from the price list (mock products, frame 6); it edits like any other line.
  const addProductLine = (line: { name: string; quantityMilli: number; unitPriceMinor: number; taxRateId: string | null; discountBp: number | null; discountMinor: number | null }) =>
    onChange({
      ...draft,
      lines: [
        ...draft.lines,
        { key: newLineKey(), description: line.name, quantity: quantityText(line.quantityMilli), price: amountInputText(line.unitPriceMinor, draft.currency),
          discount: discountInputText(line, draft.currency),
          taxRateIds: line.taxRateId ? [line.taxRateId] : [],
          pocCreditLineId: null,
        },
      ],
    });
  const addLine = () => onChange({ ...draft, lines: [...draft.lines, { key: newLineKey(), description: "", quantity: "1", price: "", discount: "", taxRateIds: defaultRateIds.slice(0, 1), pocCreditLineId: null }] });

  const watermark = <div className="watermark">{invoice.status === "awaiting_approval" ? "Waiting for approval. Not sent yet." : "Draft. Not sent yet."}</div>;
  const meta = <PaperMeta invoice={invoice} paper={paper} dueDate={draft.dueDate} />;
  const parties = <PaperParties paper={paper} draft={draft} showTaxIds={template.options.showTaxIds} kind={invoice.kind} />;
  const pay = invoice.kind === "invoice" && template.options.showPaymentMethods ? <PaperPay draft={draft} lists={lists} payOnline={paper.payOnline} currency={draft.currency} /> : null;
  const lineTable = (
    <>
      <table>
        <thead>
          <tr>
            <th>Description</th>
            <th className="r">Qty</th>
            <th className="r">Unit price</th>
            <th className="r">Discount</th>
            <th className="r">Tax</th>
            <th className="r">Amount ({draft.currency})</th>
          </tr>
        </thead>
        <tbody>
          {draft.lines.map((line, index) => (
            <EditLine key={line.key} line={line} index={index} draft={draft} lists={lists} currency={draft.currency} onLine={setLine} onRemove={() => onChange({ ...draft, lines: draft.lines.filter((l) => l.key !== line.key) })} />
          ))}
        </tbody>
      </table>
      {/* A full invoice takes no new lines, but its lines can still be discounted. */}
      <span style={{ display: "flex", gap: 4 }}>
        {draft.lines.length < MAX_LINES && (
          <>
            <button className="btn quiet add-line" type="button" onClick={addLine}>
              <Icon name="plus" />
              Add line
            </button>
            <button className="btn quiet add-line" type="button" onClick={() => setPickingProduct(true)}>
              <Icon name="plus" />
              Add product
            </button>
          </>
        )}
        <button className="btn quiet add-line" type="button" onClick={() => setDiscountingAll(true)}>
          Discount all lines
        </button>
      </span>
      <PaperSums kind={invoice.kind} currency={draft.currency} totals={totals} />
    </>
  );
  const closing = (
    <>
      {template.options.showNotes && draft.notes.trim() && (
        <div className="notes">
          <div className="lbl">Notes</div>
          <span style={{ whiteSpace: "pre-line" }}>{draft.notes}</span>
        </div>
      )}
      {paper.sealPending && <SealPlaceholder approvalNeeded={paper.approvalNeeded} approverNames={paper.approverNames} />}
      {template.options.footer && <div className="foot" style={{ whiteSpace: "pre-line" }}>{template.options.footer}</div>}
    </>
  );

  // The same order of parts as render.ts: sidebarBody for Sidebar, stackedBody for the other nine.
  const body: ReactNode =
    layout === "sidebar" ? (
      <>
        <aside className="sidecol">
          <PaperBrand paper={paper} template={template} />
          {parties}
          {pay}
        </aside>
        <div className="maincol">
          {watermark}
          <div className="ph">
            <h1>{title}</h1>
            {meta}
          </div>
          {lineTable}
          {closing}
        </div>
      </>
    ) : (
      <>
        {watermark}
        {layout === "executive" ? (
          <>
            <div className="ph">
              <div>
                <BrandMark paper={paper} useIcon={template.options.useIcon} />
              </div>
              <div>
                <h1>{title}</h1>
                {meta}
              </div>
            </div>
            <div className="seller-line">
              <BrandText paper={paper} />
            </div>
          </>
        ) : (
          <div className="ph">
            <div>
              <PaperBrand paper={paper} template={template} />
            </div>
            <div>
              <h1>{title}</h1>
              {meta}
            </div>
          </div>
        )}
        {layout === "due" && <DueBand invoice={invoice} currency={draft.currency} dueDate={draft.dueDate} totals={totals} />}
        {parties}
        {lineTable}
        {pay}
        {closing}
      </>
    );

  // The product sheet sits outside the paper: the paper's own rules (scoped to it) would restyle its fields.
  return (
    <>
      <div className={`${PAPER_SCOPE} editing`}>
        <div className={`page tpl-${layout}`} aria-label="Edit draft" role="form">
          {body}
        </div>
      </div>
      <ProductSheet
        open={pickingProduct}
        currency={draft.currency}
        submitLabel="Add to invoice"
        onClose={() => setPickingProduct(false)}
        onPick={async ({ product, quantityMilli, unitPriceMinor, discountBp, discountMinor }) => {
          addProductLine({ name: product!.name, quantityMilli, unitPriceMinor, taxRateId: product!.taxRateId, discountBp, discountMinor });
          setPickingProduct(false);
        }}
      />
      <DiscountAllSheet
        open={discountingAll}
        draft={draft}
        onClose={() => setDiscountingAll(false)}
        onApply={(lines) => (onChange({ ...draft, lines }), setDiscountingAll(false))}
      />
    </>
  );
}

/** As render.ts brandBlock: Compact's icon beside the name, otherwise the logo (or icon, or letter) over the details. */
function PaperBrand({ paper, template }: { paper: PaperView; template: Template }) {
  const seller = paper.seller;
  if (template.layout === "compact") {
    const legalName = seller.legalName || seller.name;
    const shortAddress = [seller.address.split("\n").filter(Boolean).at(-1), seller.country].filter(Boolean).join(", ");
    return (
      <div className="brand-compact">
        {seller.icon ? <img className="icon" src={seller.icon} alt="" /> : <div className="mark">{letterOf(seller.name)}</div>}
        <div>
          <b>{legalName || "—"}</b>
          {shortAddress && (
            <>
              <br />
              <span className="muted">{shortAddress}</span>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <>
      <BrandMark paper={paper} useIcon={template.options.useIcon} />
      <BrandText paper={paper} />
    </>
  );
}

const letterOf = (name: string) => (name.trim()[0] ?? "·").toUpperCase();

/** As render.ts brandMark. */
function BrandMark({ paper, useIcon }: { paper: PaperView; useIcon: boolean }) {
  const image = useIcon ? paper.seller.icon : paper.seller.logo;
  return image ? <img className="logo-full" src={image} alt={paper.seller.name} /> : <div className="mark">{letterOf(paper.seller.name)}</div>;
}

/** As render.ts brandText: legal name, then address, country and billing email. */
function BrandText({ paper }: { paper: PaperView }) {
  const seller = paper.seller;
  const details = [seller.address, seller.country, seller.email].filter(Boolean).join("\n");
  return (
    <div className="brand-text">
      <b>{seller.legalName || seller.name || "—"}</b>
      {details && (
        <>
          <br />
          <span className="muted" style={{ whiteSpace: "pre-line" }}>
            {details}
          </span>
        </>
      )}
    </div>
  );
}

/** As render.ts metaBlock, for a draft: the number comes later. */
function PaperMeta({ invoice, paper, dueDate }: { invoice: Invoice; paper: PaperView; dueDate: string }) {
  const days = daysBetween(invoice.issueDate, dueDate);
  return (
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
  );
}

/** As render.ts dueBand (Amount first): the total as you type it and the due date, in the tinted band. */
function DueBand({ invoice, currency, dueDate, totals }: { invoice: Invoice; currency: string; dueDate: string; totals: Totals }) {
  const credit = invoice.kind === "credit_note";
  return (
    <div className="due-band">
      <div>
        <div className="lbl">{credit ? "Total credit" : `Amount due by ${paperDate(dueDate)}`}</div>
        <strong>{invoiceMoney(totals.totalMinor, currency)}</strong>
      </div>
      {/* A draft has no number yet, as render.ts prints it without one. */}
      <span className="muted">{credit ? "Credit note" : "Invoice"}</span>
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
  const ours = showTaxIds && paper.seller.taxIds.length > 0;
  return (
    <div className="parties">
      <div>
        <div className="lbl">{kind === "credit_note" ? "Credited to" : "Bill to"}</div>
        <b>{billTo.name || "—"}</b>
        {rows.length > 0 && <div style={{ whiteSpace: "pre-line" }}>{rows.join("\n")}</div>}
      </div>
      {/* Left empty when there's nothing to show, so Boxed draws no empty box (its :empty rule). */}
      <div>
        {ours && (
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

/** One line as inputs: description, qty, unit price, discount, one tax group, and the amount (mock discounts, frame 3 widths). */
function EditLine({ line, index, draft, lists, currency, onLine, onRemove }: EditLineProps) {
  const parsed = parsedLines(draft, currency)[index]!;
  const listMinor = roundHalfUp(((parsed.quantityMilli ?? 0) * (parsed.unitPriceMinor ?? 0)) / 1000);
  // What is charged: the list amount less the discount, as the server saves it.
  const amountMinor = listMinor - discountOff(listMinor, parsed.discount ?? {});
  const n = index + 1;
  return (
    <tr>
      <td>
        <input aria-label={`Line ${n} description`} placeholder="Description" value={line.description} maxLength={2000} onChange={(e) => onLine(line.key, { description: e.target.value })} />
      </td>
      <td style={{ width: 56 }}>
        <input className="r" aria-label={`Line ${n} quantity`} inputMode="decimal" value={line.quantity} onChange={(e) => onLine(line.key, { quantity: e.target.value })} />
      </td>
      <td style={{ width: 96 }}>
        <input className="r" aria-label={`Line ${n} unit price`} inputMode="decimal" value={line.price} onChange={(e) => onLine(line.key, { price: e.target.value })} />
      </td>
      <td style={{ width: 88 }}>
        <input className="r" aria-label={`Line ${n} discount`} inputMode="decimal" placeholder="None" value={line.discount} onChange={(e) => onLine(line.key, { discount: e.target.value })} />
      </td>
      <td style={{ width: 128 }}>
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
function PaperSums({ kind, currency, totals }: { kind: Invoice["kind"]; currency: string; totals: Totals }) {
  return (
    <div className="sums" aria-label="Totals">
      {/* The list price and the discounts lead the totals, as on the paper (mock discounts, frame 3). */}
      {totals.discountMinor !== 0 && (
        <>
          <span className="muted">List price</span>
          <span className="r">{invoiceMoney(totals.listMinor, currency)}</span>
          <span className="muted">Discounts</span>
          <span className="r">{invoiceMoney(-totals.discountMinor, currency)}</span>
        </>
      )}
      <span className="muted">Subtotal</span>
      <span className="r">{invoiceMoney(totals.subtotalMinor, currency)}</span>
      {totals.taxes.map((t) => (
        <span key={`${t.name}${t.rateBp}`} style={{ display: "contents" }}>
          <span className="muted">{rateLabel(t)}</span>
          <span className="r">{invoiceMoney(t.amountMinor, currency)}</span>
        </span>
      ))}
      <span className="tot">{kind === "credit_note" ? "Total credit" : "Total due"}</span>
      <span className="tot r">{invoiceMoney(totals.totalMinor, currency)}</span>
    </div>
  );
}

/** "Pay by bank transfer" | "Pay online", from what "Show on invoice" ticks. */
function PaperPay({ draft, lists, payOnline, currency }: { draft: InvoiceDraft; lists: BillingLists; payOnline: boolean; currency: string }) {
  // As render.ts payBlock: only the From profile's accounts in the invoice's currency, whatever else is ticked.
  const banks = lists.bankAccounts.filter((b) => draft.bankAccountIds.includes(b.id) && b.businessId === draft.businessId && b.currency === currency);
  const links = lists.paymentLinks.filter((l) => draft.paymentLinkIds.includes(l.id));
  // With nothing ticked the section stays, empty, keeping its top rule and spacing as the mock does (A:1444) and
  // as render.ts payBlock prints it on the preview, public page and PDF.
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
          {/* Links as render.ts payBlock prints them (accent-coloured, underlined), so editing looks like viewing.
              A new tab keeps the open draft in place. */}
          {links.map((l) => (
            <div key={l.id}>
              <a href={l.url} target="_blank" rel="noopener noreferrer">
                {l.name}
              </a>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Before approval: the dashed "Seal" slot and a faint note, exactly where the seal will go (render.ts approvalBlock). */
export function SealPlaceholder({ approvalNeeded, approverNames }: { approvalNeeded: boolean; approverNames: string[] | null }) {
  const approver = approverWords(approverNames);
  return (
    <div className="approved">
      <span className="seal-slot">Seal</span>
      <div>
        <span className="faint">
          {approvalNeeded ? `The company seal and approver name are added when ${approver.who} ${approver.plural ? "approve" : "approves"}.` : "The company seal is added when it is sent."}
        </span>
      </div>
    </div>
  );
}
