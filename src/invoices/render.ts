import type { TemplateLayout, TemplateOptions } from "./templates";
import type { TaxAmount } from "./totals";

// One HTML document per invoice, used by the in-app preview, the public view and (Plan 9b) the PDF, so all
// three always match (design §9). Every value from the database is escaped; the only raw values are the
// accent colour (validated as #rrggbb) and image data URLs we built ourselves from checked bytes.

export interface PartyBlock {
  name: string;
  legalName?: string;
  contactName?: string;
  email?: string;
  phone?: string;
  website?: string;
  address: string;
  country?: string;
  taxIds: { label: string; value: string }[];
}

export interface BankAccountBlock {
  label: string;
  holder: string;
  bankName: string;
  bankAddress: string;
  iban: string;
  swift: string;
  accountNumber: string;
  routingCode: string;
}

export interface InvoiceView {
  kind: "invoice" | "credit_note";
  /** Null on drafts: the number is given at Send. */
  number: string | null;
  status: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  seller: PartyBlock & { logo: string | null; icon: string | null };
  billTo: PartyBlock;
  lines: { description: string; quantityMilli: number; unitPriceMinor: number; taxes: TaxAmount[]; subtotalMinor: number }[];
  subtotalMinor: number;
  taxes: TaxAmount[];
  totalMinor: number;
  notes: string;
  paymentMethods: { bankAccounts: BankAccountBlock[]; paymentLinks: { name: string; url: string }[] };
  template: { layout: TemplateLayout; title: string; options: TemplateOptions };
  /** For credit notes: the invoice number it credits. */
  creditsNumber: string | null;
  paidAt: string | null;
  /** "Approved by …" when the template shows the approver. */
  approvedBy: { name: string; at: string } | null;
  /** The seal as a data URL, only when rendering the PDF of a sealed invoice. Never in HTML that is served. */
  seal: string | null;
}

/** Options for one render: the PDF embeds its fonts instead of loading them from our origin. */
export interface RenderOptions {
  fontCss?: string;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const e = escapeHtml;
const lines = (value: string) => e(value).replace(/\n/g, "<br>");

function minorDigits(currency: string): number {
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

/** "1,250.50" with the currency's own number of decimals, always shown on documents. */
export function formatAmount(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return (minor / 10 ** digits).toLocaleString("en", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

const formatQuantity = (milli: number) => (milli / 1000).toLocaleString("en", { maximumFractionDigits: 3 });
const formatRate = (bp: number) => `${(bp / 100).toLocaleString("en", { maximumFractionDigits: 2 })}%`;

/** "2026-12-04" → "4 Dec 2026", the same on every machine. */
export function formatDate(isoDay: string): string {
  const [y, m, d] = isoDay.slice(0, 10).split("-").map(Number);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][(m ?? 1) - 1];
  return `${d} ${month} ${y}`;
}

const FONT_FACES = [400, 600]
  .map((w) => `@font-face{font-family:"IBM Plex Sans";font-weight:${w};src:url("/fonts/ibm-plex-sans-latin-${w}-normal.woff2") format("woff2")}`)
  .join("");

function style(layout: TemplateLayout, accent: string, fontCss = FONT_FACES): string {
  const compact = layout === "compact";
  return `${fontCss}
:root{color-scheme:light only;--accent:${accent}}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#0E1726;font:${compact ? "12px/1.45" : "13px/1.55"} "IBM Plex Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.page{max-width:800px;margin:0 auto;padding:${compact ? "32px 36px" : "48px 52px"}}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:24px;margin-bottom:${compact ? 24 : 36}px}
${layout === "modern" ? "header{border-top:6px solid var(--accent);padding-top:20px}" : ""}
.brand img{max-width:200px;max-height:64px;display:block}
.brand .mark{width:48px;height:48px;border-radius:10px;background:var(--accent);color:#fff;display:grid;place-items:center;font-weight:600;font-size:22px}
.brand .seller{font-weight:600;font-size:15px;margin-top:8px}
h1{margin:0;font-size:${compact ? 20 : 26}px;font-weight:600;letter-spacing:-.02em;text-align:right;color:${layout === "standard" ? "#0E1726" : "var(--accent)"}}
.meta{text-align:right;color:#5B6577;margin-top:6px}
.meta b{color:#0E1726;font-weight:600}
.draft{display:inline-block;margin-top:8px;padding:2px 8px;border-radius:99px;background:#FFF4DB;color:#7A5200;font-size:11px;font-weight:600}
.paid{display:inline-block;margin-top:8px;padding:2px 8px;border-radius:99px;background:#E3F6EA;color:#11643A;font-size:11px;font-weight:600}
.parties{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-bottom:${compact ? 20 : 32}px}
.label{color:#8A93A3;font-size:11px;font-weight:600;margin-bottom:4px}
.muted{color:#5B6577}
table{width:100%;border-collapse:collapse}
th{text-align:left;font-size:11px;color:#8A93A3;font-weight:600;padding:8px 0;border-bottom:1px solid #DDE1E8}
td{padding:${compact ? 6 : 10}px 0;border-bottom:1px solid #EEF0F4;vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;padding-left:16px}
.totals{margin-left:auto;width:min(100%,320px);margin-top:16px}
.totals td{border:0;padding:4px 0}
.totals .grand td{border-top:1px solid #0E1726;padding-top:10px;font-weight:600;font-size:${compact ? 14 : 16}px}
.blocks{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:${compact ? 20 : 32}px}
.block p{margin:0 0 8px}
a{color:var(--accent)}
.approval{display:flex;align-items:center;justify-content:flex-end;gap:16px;margin-top:24px;color:#5B6577}
.approval .seal{width:96px;height:96px;object-fit:contain}
footer{margin-top:40px;padding-top:12px;border-top:1px solid #EEF0F4;color:#8A93A3;font-size:11px}
@media (max-width:600px){.page{padding:24px 18px}.parties,.blocks{grid-template-columns:1fr}header{flex-direction:column}h1,.meta{text-align:left}}
@media print{.page{padding:0}}`;
}

function party(p: PartyBlock, showTaxIds: boolean): string {
  const rows = [
    p.legalName && p.legalName !== p.name ? `<div class="muted">${e(p.legalName)}</div>` : "",
    p.contactName ? `<div>${e(p.contactName)}</div>` : "",
    p.address ? `<div class="muted">${lines(p.address)}</div>` : "",
    p.country ? `<div class="muted">${e(p.country)}</div>` : "",
    p.email ? `<div class="muted">${e(p.email)}</div>` : "",
    p.phone ? `<div class="muted">${e(p.phone)}</div>` : "",
    showTaxIds ? p.taxIds.map((t) => `<div class="muted">${e(t.label)}: ${e(t.value)}</div>`).join("") : "",
  ];
  return `<div style="font-weight:600">${e(p.name || "—")}</div>${rows.join("")}`;
}

function bankAccount(b: BankAccountBlock): string {
  const fields: [string, string][] = [
    ["Account holder", b.holder],
    ["Bank", b.bankName],
    ["Bank address", b.bankAddress],
    ["IBAN", b.iban],
    ["SWIFT/BIC", b.swift],
    ["Account number", b.accountNumber],
    ["Routing or sort code", b.routingCode],
  ];
  return `<p><b>${e(b.label)}</b><br>${fields
    .filter(([, v]) => v)
    .map(([k, v]) => `<span class="muted">${k}:</span> ${e(v)}`)
    .join("<br>")}</p>`;
}

export function renderInvoiceHtml(view: InvoiceView, options: RenderOptions = {}): string {
  const { template, currency } = view;
  const o = template.options;
  const title = view.kind === "credit_note" ? "Credit note" : template.title;
  const money = (minor: number) => formatAmount(minor, currency);

  const brand = (() => {
    const image = o.useIcon ? view.seller.icon : view.seller.logo;
    if (image) return `<img src="${image}" alt="${e(view.seller.name)}">`;
    const letter = (view.seller.name.trim()[0] ?? "·").toUpperCase();
    return `<div class="mark">${e(letter)}</div><div class="seller">${e(view.seller.name)}</div>`;
  })();

  const status =
    view.number === null
      ? `<div class="draft">Draft, not sent</div>`
      : view.paidAt
        ? `<div class="paid">Paid ${formatDate(view.paidAt)}</div>`
        : view.status === "void"
          ? `<div class="draft">Void</div>`
          : "";

  const lineRows = view.lines
    .map(
      (l) => `<tr><td>${lines(l.description)}</td><td class="num">${formatQuantity(l.quantityMilli)}</td><td class="num">${money(l.unitPriceMinor)}</td>
<td class="num">${l.taxes.length ? l.taxes.map((t) => `${e(t.name)} ${formatRate(t.rateBp)}`).join("<br>") : "—"}</td><td class="num">${money(l.subtotalMinor)}</td></tr>`,
    )
    .join("");

  const taxRows = view.taxes.map((t) => `<tr><td class="muted">${e(t.name)} ${formatRate(t.rateBp)}</td><td class="num">${money(t.amountMinor)}</td></tr>`).join("");

  const pay = view.paymentMethods;
  const showPay = o.showPaymentMethods && view.kind === "invoice" && (pay.bankAccounts.length > 0 || pay.paymentLinks.length > 0);
  const payBlock = showPay
    ? `<div class="block"><div class="label">How to pay</div>${pay.bankAccounts.map(bankAccount).join("")}${pay.paymentLinks
        .map((l) => `<p><a href="${e(l.url)}" rel="noopener noreferrer">Pay online: ${e(l.name)}</a></p>`)
        .join("")}</div>`
    : "";
  const notesBlock = o.showNotes && view.notes.trim() ? `<div class="block"><div class="label">Notes</div><p>${lines(view.notes)}</p></div>` : "";

  // Approver line and seal sit together under the totals (design §7). The seal is only ever in the PDF.
  const approverLine = o.showApprover && view.approvedBy ? `<div>Approved by <b>${e(view.approvedBy.name)}</b>, ${formatDate(view.approvedBy.at)}</div>` : "";
  const sealImage = view.seal ? `<img class="seal" src="${view.seal}" alt="Company seal">` : "";
  const approval = approverLine || sealImage ? `<section class="approval">${sealImage}${approverLine}</section>` : "";

  const metaRows = [
    view.number ? `<div>${view.kind === "credit_note" ? "Credit note" : "Invoice"} <b>${e(view.number)}</b></div>` : "",
    view.creditsNumber ? `<div>For invoice <b>${e(view.creditsNumber)}</b></div>` : "",
    `<div>Issued <b>${formatDate(view.issueDate)}</b></div>`,
    view.kind === "invoice" ? `<div>Due <b>${formatDate(view.dueDate)}</b></div>` : "",
  ].join("");

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${e(title)}${view.number ? ` ${e(view.number)}` : ""} · ${e(view.seller.name)}</title>
<style>${style(template.layout, o.accent, options.fontCss)}</style></head>
<body><div class="page">
<header><div class="brand">${brand}</div><div><h1>${e(title)}</h1><div class="meta">${metaRows}</div>${status}</div></header>
<section class="parties"><div><div class="label">From</div>${party(view.seller, o.showTaxIds)}</div><div><div class="label">${view.kind === "credit_note" ? "Credited to" : "Bill to"}</div>${party(view.billTo, o.showTaxIds)}</div></section>
<table><thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Tax</th><th class="num">Amount</th></tr></thead><tbody>${lineRows}</tbody></table>
<table class="totals"><tbody><tr><td class="muted">Subtotal</td><td class="num">${money(view.subtotalMinor)}</td></tr>${taxRows}
<tr class="grand"><td>${view.kind === "credit_note" ? "Total credit" : "Total"} ${e(currency)}</td><td class="num">${money(view.totalMinor)}</td></tr></tbody></table>
${payBlock || notesBlock ? `<section class="blocks">${payBlock}${notesBlock}</section>` : ""}
${approval}
${o.footer ? `<footer>${lines(o.footer)}</footer>` : ""}
</div></body></html>`;
}
