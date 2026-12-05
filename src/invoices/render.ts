import type { TemplateLayout, TemplateOptions } from "./templates";
import type { TaxAmount } from "./totals";

// One HTML document per invoice, used by the in-app preview, the public view and the PDF, so all three always
// match (design §9). It draws the "paper" of the approved mock (mocks/app-logo.html, renderPaper). Every value
// from the database is escaped; the only raw values are the accent colour (validated as #rrggbb) and image data
// URLs we built ourselves from checked bytes.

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

export interface ApprovedBy {
  name: string;
  /** ISO day of the approval. */
  at: string;
  /** The approver's role as the app names it ("Accounts"). Missing on invoices approved before it was recorded. */
  role?: string;
}

export interface InvoiceView {
  kind: "invoice" | "credit_note";
  /** Null on drafts: the number is given at Send (or on the last approval). */
  number: string | null;
  status: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  seller: PartyBlock & { logo: string | null; icon: string | null };
  billTo: PartyBlock;
  lines: {
    description: string;
    quantityMilli: number;
    unitPriceMinor: number;
    taxes: TaxAmount[];
    subtotalMinor: number;
    /** The picked tax group's label, as the mock's Tax cell prints it. Missing on invoices sent before labels were frozen. */
    taxLabel?: string;
  }[];
  subtotalMinor: number;
  taxes: TaxAmount[];
  totalMinor: number;
  notes: string;
  paymentMethods: { bankAccounts: BankAccountBlock[]; paymentLinks: { name: string; url: string }[] };
  template: { layout: TemplateLayout; title: string; options: TemplateOptions };
  /** For credit notes: the invoice number it credits. */
  creditsNumber: string | null;
  paidAt: string | null;
  /** Who approved it, from the frozen snapshot. Printed beside the seal, or alone when the template shows the approver. */
  approvedBy: ApprovedBy | null;
  /**
   * The seal as a data URL, for a sent invoice whose PDF carries it. Only the authenticated preview, the
   * invoice's own public page (whose PDF already carries the same seal) and the PDF ask for it.
   */
  seal: string | null;
  /** A draft or waiting invoice that will carry the seal: the paper shows the mock's dashed placeholder. */
  sealPending: boolean;
  /** Whether the number (and seal) come with approval rather than with Send: changes the placeholder wording. */
  approvalNeeded: boolean;
  /**
   * Who approves, for the seal placeholder: null is the default any-approver route, which the mock words as
   * "Accounts" (M:1449); otherwise the named approvers of the step that completes approval.
   */
  approverNames: string[] | null;
  /** Stripe Checkout is set up, so the paper says how to pay online from the invoice's page. */
  payOnline: boolean;
}

/**
 * Where the mock's phone rules (M:476, 521-533) apply. "viewport": below 760px of window, for the customer's own
 * page. The app frames the paper at its own width (at most 720px), so its frame can't use the window's width: the
 * app asks for "always" on a phone and "never" otherwise. The PDF is never a phone.
 */
export type PhoneRules = "viewport" | "always" | "never";

/** Options for one render: the PDF embeds its fonts instead of loading them from our origin. */
export interface RenderOptions {
  fontCss?: string;
  phoneRules?: PhoneRules;
}

/** "Nadia Saleh", "Nadia Saleh and Aisha Khan", "A, B and C". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "Accounts" for the default route, else the approvers' names (mirrors approverWords in web/src/lib/invoices.ts). */
export function approverWords(names: string[] | null): { who: string; plural: boolean } {
  if (!names || names.length === 0) return { who: "Accounts", plural: false };
  return { who: joinNames(names), plural: names.length > 1 };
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

/** Whole days from the issue date to the due date, for the mock's "(30 days)". */
export function daysBetween(fromIsoDay: string, toIsoDay: string): number {
  const from = Date.parse(`${fromIsoDay.slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${toIsoDay.slice(0, 10)}T00:00:00Z`);
  return Math.round((to - from) / 86_400_000);
}

/**
 * The Tax cell of a line when its tax group's label isn't known (invoices sent before labels were frozen in the
 * snapshot): rebuilt from the parts, "CGST 9% + SGST 9%"; an untaxed line says "No tax".
 */
export function lineTaxLabel(taxes: readonly Pick<TaxAmount, "name" | "rateBp">[]): string {
  if (taxes.length === 0) return "No tax";
  return taxes.map((t) => `${t.name} ${formatRate(t.rateBp)}`).join(" + ");
}

// IBM Plex Mono is only drawn by the Ledger layout's figures; a face that no rule uses is never downloaded.
const FONT_FACES = [
  ...[400, 500, 600, 700].map((w) => `@font-face{font-family:"IBM Plex Sans";font-weight:${w};src:url("/fonts/ibm-plex-sans-latin-${w}-normal.woff2") format("woff2")}`),
  ...[400, 500].map((w) => `@font-face{font-family:"IBM Plex Mono";font-weight:${w};src:url("/fonts/ibm-plex-mono-latin-${w}-normal.woff2") format("woff2")}`),
].join("");

/**
 * The seven layouts added with the mock's template cards (mocks/settings-regroup.html, `.t-<id>`), each written
 * as changes to the shared paper rules above them, as the mock writes them. Standard, Modern and Compact keep
 * their own rules in paperStyle. Colours the mock writes out (#F3F5F8 tints, #D5DAE3 rules) are kept as written.
 */
const LAYOUT_CSS: Partial<Record<TemplateLayout, string>> = {
  // Generous white space, hairline rules, a large total.
  minimal: `.page{padding:72px 76px 56px}
.watermark{top:36px;left:76px}
.mark{border-radius:50%}
h1{font-weight:400;color:#6B7385}
th{border-bottom-color:var(--line)}
td{border-bottom:0;padding:10px 6px}
.sums{width:380px}
.sums .tot{border-top:0;font-size:1.875rem;font-weight:500;letter-spacing:-.02em;padding-top:12px;white-space:nowrap}`,
  // Shaded head row, zebra lines and fixed-width figures.
  ledger: `th{background:#F3F5F8;padding:9px 10px;border-bottom:0}
td{padding:10px;border-bottom:0}
tbody tr:nth-child(even) td{background:#F8F9FB}
td.r,.sums .r,.meta b{font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:.95em}`,
  // Centred head over a strong rule, seller details under it. The mock's title is weight 300, which isn't one of
  // the self-hosted weights, so it prints at 400 rather than a synthesised light.
  executive: `.ph{flex-direction:column;align-items:center;text-align:center;gap:12px;border-bottom:2px solid var(--ink);padding-bottom:22px;margin-bottom:16px}
.ph .mark,.ph .logo-full{margin:0 auto}
h1{font-weight:400;font-size:2.125rem;letter-spacing:.02em;text-align:center}
.meta{text-align:center}
.seller-line{text-align:center;margin-bottom:32px;line-height:1.55}
.seller-line .brand-text{margin-top:0}
.sums .tot{border-top:2px solid var(--ink)}`,
  // A tinted side column with the seller, the customer and how to pay; the lines and totals beside it.
  sidebar: `.page{padding:0;display:flex;align-items:stretch}
.side{width:220px;flex:none;background:#F3F5F8;padding:48px 24px 40px;line-height:1.55}
.side .logo-full{max-width:100%}
.side .parties{grid-template-columns:1fr;gap:22px;margin:32px 0 0}
.side .pay{grid-template-columns:1fr;gap:16px;margin-top:22px;padding-top:0;border-top:0}
.mainc{flex:1;min-width:0;position:relative;padding:48px 36px 40px}
.mainc .watermark{left:36px}
.ph{align-items:flex-start}
.ph h1{text-align:left}`,
  // The accent on the top edge, the title and the table head.
  accent: `.page{border-top:8px solid var(--accent)}
h1{color:var(--accent)}
th{color:var(--accent);border-bottom:2px solid var(--accent)}`,
  // The total and due date in a tinted band under the head, for quick paying.
  due: `.ph{margin-bottom:28px}
.due{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:26px;padding:18px 20px;border-radius:10px;background:color-mix(in srgb,var(--accent) 8%,#fff)}
.due strong{display:block;font-size:1.75rem;letter-spacing:-.02em;font-weight:650;font-variant-numeric:tabular-nums}`,
  // Bordered table, party boxes and a totals box, like a printed form.
  boxed: `.parties>div{border:1px solid #D5DAE3;border-radius:6px;padding:12px 14px}
.parties>div:empty{border:0;padding:0}
table{border:1px solid #D5DAE3;margin-bottom:0}
th,td{border:1px solid #D5DAE3;padding:9px 10px}
th{background:#F8F9FB}
.sums{border:1px solid #D5DAE3;border-top:0;padding:8px 10px}`,
};

/** What a layout changes in the phone rules, applied after them. */
const LAYOUT_PHONE_CSS: Partial<Record<TemplateLayout, string>> = {
  minimal: ".sums .tot{font-size:1.375rem}",
  executive: "h1,.meta{text-align:center}",
  sidebar: `.page{flex-direction:column;padding:0}
.side,.mainc{width:auto;padding:28px 20px}
.mainc .watermark{position:static}`,
  due: `.due{flex-direction:column;align-items:flex-start;gap:6px}
.due strong{font-size:1.5rem}`,
};

/**
 * The mock's `.paper` rules with its colour tokens written out. The page is the paper: the app frames it on its
 * desk, the public page adds the desk itself, and the PDF prints it as is.
 */
function paperStyle(layout: TemplateLayout, accent: string, fontCss = FONT_FACES, phoneRules: PhoneRules = "viewport"): string {
  const modern = layout === "modern";
  const compact = layout === "compact";
  const phone = `.page{padding:28px 20px}
.parties,.pay{grid-template-columns:1fr}
table th:nth-child(4),table td:nth-child(4){display:none}
th,td{padding:8px 3px}
.sums{width:100%}
.ph{flex-direction:column;gap:14px}
h1,.meta{text-align:left}
.watermark{position:static;margin-bottom:12px}
${modern ? ".ph{margin:-28px -20px 24px;padding:24px 20px}" : ""}
${LAYOUT_PHONE_CSS[layout] ?? ""}`;
  return `${fontCss}
:root{color-scheme:light only;--accent:${accent};--ink:#0E1726;--ink-2:#5B6577;--ink-3:#8A93A3;--line:rgba(14,23,38,.08);--line-strong:rgba(14,23,38,.14)}
*{box-sizing:border-box}
html,body{margin:0;background:#fff}
body{color:var(--ink);font:13px/1.45 "IBM Plex Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.page{position:relative;width:100%;max-width:720px;margin:0 auto;background:#fff;padding:48px 52px 40px}
.muted{color:var(--ink-2)}.faint{color:var(--ink-3)}
b{font-weight:700}
.watermark{position:absolute;top:22px;left:52px;font-size:.72rem;color:var(--ink-3)}
.ph{display:flex;justify-content:space-between;gap:24px;margin-bottom:36px}
.mark{width:40px;height:40px;border-radius:8px;background:var(--ink);color:#fff;display:grid;place-items:center;font-weight:700;font-size:1.1rem;margin-bottom:10px}
.logo-full{display:block;max-width:200px;max-height:64px}
.brand-text{margin-top:12px}
h1{margin:0;font-size:1.5rem;letter-spacing:-.02em;font-weight:650;text-align:right}
.meta{text-align:right;color:var(--ink-2);line-height:1.6}
.meta b{color:var(--ink);font-weight:550}
.parties{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-bottom:28px;line-height:1.55}
.lbl{font-size:.72rem;color:var(--ink-3);margin-bottom:4px}
table{width:100%;border-collapse:collapse;margin-bottom:16px}
th{text-align:left;font-weight:500;font-size:.72rem;color:var(--ink-3);padding:8px 6px;border-bottom:1px solid var(--line-strong)}
td{padding:10px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.sums{margin-left:auto;width:280px;display:grid;grid-template-columns:1fr auto;gap:6px 16px;font-variant-numeric:tabular-nums}
.sums .tot{font-weight:650;font-size:1rem;border-top:1px solid var(--line-strong);padding-top:8px}
.pay{margin-top:32px;padding-top:16px;border-top:1px solid var(--line);display:grid;grid-template-columns:1fr 1fr;gap:24px;line-height:1.6}
.notes{margin-top:24px;line-height:1.6}
.approved{display:flex;align-items:center;gap:14px;margin-top:24px;color:var(--ink-2)}
.approved .seal{width:92px;height:92px;object-fit:contain;transform:rotate(-10deg);opacity:.9}
.approved b{color:var(--ink)}
.seal-slot{width:64px;height:64px;border-radius:10px;border:1px dashed var(--line-strong);display:grid;place-items:center;font-size:.7rem;color:var(--ink-3);flex:none}
.foot{margin-top:28px;color:var(--ink-3);font-size:.72rem;line-height:1.6}
a{color:var(--accent)}
${
  modern
    ? `.ph{background:var(--ink);color:#fff;margin:-48px -52px 32px;padding:34px 52px 28px}
.ph .muted,.meta,.meta .faint{color:rgba(255,255,255,.72)}
.meta b,h1{color:#fff}
.watermark{color:rgba(255,255,255,.6)}
.ph .logo-full{filter:brightness(0) invert(1)}
.ph .mark{background:#fff;color:var(--ink)}
th{color:var(--accent);border-bottom-color:var(--accent)}
.sums .tot{border-top:0;margin-top:4px;padding:10px 12px;background:var(--accent);color:#fff}
.sums .tot:not(.r){border-radius:6px 0 0 6px}
.sums .tot.r{border-radius:0 6px 6px 0;margin-left:-17px;padding-left:13px}`
    : ""
}
${
  compact
    ? `.page{padding:30px 36px 28px;font-size:12px}
.ph{margin-bottom:18px;align-items:center}
h1{font-size:1.125rem}
td{padding:6px}
.parties{margin-bottom:16px}
.brand-compact{display:flex;gap:10px;align-items:center}
.brand-compact .mark,.brand-compact .icon{margin:0;width:34px;height:34px;border-radius:8px;object-fit:contain}`
    : ""
}
${LAYOUT_CSS[layout] ?? ""}
/* The mock's phone rules, at its 760px breakpoint (see PhoneRules). */
${phoneRules === "always" ? phone : phoneRules === "viewport" ? `@media (max-width:760px){\n${phone}\n}` : ""}
@media print{.page{max-width:none}}`;
}

/** The brand block: the full logo (or a letter mark) with the seller's legal name, address and billing email. */
function brandBlock(view: InvoiceView): string {
  const seller = view.seller;
  const legalName = seller.legalName || seller.name;
  const letter = e((seller.name.trim()[0] ?? "·").toUpperCase());
  if (view.template.layout === "compact") {
    // Compact: the square icon beside the name, one short address line.
    const icon = seller.icon ? `<img class="icon" src="${seller.icon}" alt="">` : `<div class="mark">${letter}</div>`;
    const shortAddress = [seller.address.split("\n").filter(Boolean).at(-1), seller.country].filter(Boolean).join(", ");
    return `<div class="brand-compact">${icon}<div><b>${e(legalName || "—")}</b>${shortAddress ? `<br><span class="muted">${e(shortAddress)}</span>` : ""}</div></div>`;
  }
  return `${brandMark(view)}${brandText(view)}`;
}

/** The full logo, the icon when the template asks for it, or a letter mark when neither was uploaded. */
function brandMark(view: InvoiceView): string {
  const seller = view.seller;
  const image = view.template.options.useIcon ? seller.icon : seller.logo;
  return image ? `<img class="logo-full" src="${image}" alt="${e(seller.name)}">` : `<div class="mark">${e((seller.name.trim()[0] ?? "·").toUpperCase())}</div>`;
}

/** The seller's legal name, address, country and billing email. */
function brandText(view: InvoiceView): string {
  const seller = view.seller;
  const legalName = seller.legalName || seller.name;
  const details = [seller.address ? lines(seller.address) : "", seller.country ? e(seller.country) : "", seller.email ? e(seller.email) : ""].filter(Boolean).join("<br>");
  return `<div class="brand-text"><b>${e(legalName || "—")}</b>${details ? `<br><span class="muted">${details}</span>` : ""}</div>`;
}

/** Number, Issued, Due "(30 days)"; a credit note names the invoice it credits and has no due date. */
function metaBlock(view: InvoiceView): string {
  const pendingNumber = view.approvalNeeded ? "given when approved" : "given when sent";
  const rows = [`Number <b>${view.number ? e(view.number) : pendingNumber}</b>`];
  if (view.creditsNumber) rows.push(`For invoice <b>${e(view.creditsNumber)}</b>`);
  rows.push(`Issued <b>${formatDate(view.issueDate)}</b>`);
  if (view.kind === "invoice") {
    const days = daysBetween(view.issueDate, view.dueDate);
    rows.push(`Due <b>${formatDate(view.dueDate)}</b>${days > 0 ? ` <span class="faint">(${days} ${days === 1 ? "day" : "days"})</span>` : ""}`);
  }
  return `<div class="meta">${rows.join("<br>")}</div>`;
}

/**
 * "Draft. Not sent yet." and the waiting line come from the mock, which marks nothing else (M:1430): a paid
 * invoice prints clean. Void is app-only and written the same way, so a voided copy can't pass as payable.
 */
function watermarkText(view: InvoiceView): string | null {
  if (view.status === "draft") return "Draft. Not sent yet.";
  if (view.status === "awaiting_approval") return "Waiting for approval. Not sent yet.";
  if (view.status === "void") return "Void. Credited in full.";
  return null;
}

/** Bill to (bold name, "Attn:", address, tax IDs) | Our tax details. No email or phone on paper, as in the mock. */
function partiesBlock(view: InvoiceView): string {
  const showTaxIds = view.template.options.showTaxIds;
  const billTo = view.billTo;
  const billLines = [
    `<b>${e(billTo.name || "—")}</b>`,
    billTo.contactName ? `Attn: ${e(billTo.contactName)}` : "",
    billTo.address ? lines(billTo.address) : "",
    showTaxIds ? billTo.taxIds.map((t) => `${e(t.label)} ${e(t.value)}`).join("<br>") : "",
  ].filter(Boolean);
  const label = view.kind === "credit_note" ? "Credited to" : "Bill to";
  const ours = showTaxIds && view.seller.taxIds.length > 0 ? `<div><div class="lbl">Our tax details</div>${view.seller.taxIds.map((t) => `${e(t.label)} ${e(t.value)}`).join("<br>")}</div>` : "<div></div>";
  return `<div class="parties"><div><div class="lbl">${label}</div>${billLines.join("<br>")}</div>${ours}</div>`;
}

function linesTable(view: InvoiceView, money: (minor: number) => string): string {
  const rows = view.lines
    .map(
      (l) =>
        `<tr><td>${lines(l.description)}</td><td class="r">${formatQuantity(l.quantityMilli)}</td><td class="r">${money(l.unitPriceMinor)}</td><td class="r">${e(l.taxLabel ?? lineTaxLabel(l.taxes))}</td><td class="r">${money(l.subtotalMinor)}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r">Tax</th><th class="r">Amount (${e(view.currency)})</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** Subtotal, one row per tax name and rate, then "Total due", each amount with the currency code in front. */
function sumsBlock(view: InvoiceView): string {
  const withCode = (minor: number) => `${e(view.currency)} ${formatAmount(minor, view.currency)}`;
  const taxRows = view.taxes.map((t) => `<span class="muted">${e(t.name)} ${formatRate(t.rateBp)}</span><span class="r">${withCode(t.amountMinor)}</span>`).join("");
  const totalLabel = view.kind === "credit_note" ? "Total credit" : "Total due";
  return `<div class="sums"><span class="muted">Subtotal</span><span class="r">${withCode(view.subtotalMinor)}</span>${taxRows}<span class="tot">${totalLabel}</span><span class="tot r">${withCode(view.totalMinor)}</span></div>`;
}

/** One bank account as the mock prints it: bank, account name, IBAN, SWIFT; app-only fields when filled. */
function bankAccountLines(account: BankAccountBlock): string {
  const rows: string[] = [];
  const bankLine = [account.bankName, account.bankAddress.split("\n")[0]].filter(Boolean).join(", ");
  if (bankLine) rows.push(e(bankLine));
  if (account.holder) rows.push(`Account name ${e(account.holder)}`);
  if (account.iban) rows.push(`IBAN ${e(account.iban)}`);
  if (account.swift) rows.push(`SWIFT ${e(account.swift)}`);
  if (account.accountNumber) rows.push(`Account number ${e(account.accountNumber)}`);
  if (account.routingCode) rows.push(`Routing or sort code ${e(account.routingCode)}`);
  return rows.join("<br>");
}

/** "Pay by bank transfer" | "Pay online", two columns. Credit notes are not paid, so they have neither. */
function payBlock(view: InvoiceView): string {
  const pay = view.paymentMethods;
  if (!view.template.options.showPaymentMethods || view.kind !== "invoice") return "";
  const reference = `Reference: ${view.number ? e(view.number) : "the invoice number"}`;
  // One account reads as one block with the reference last, as in the mock; more accounts are spaced apart.
  const bank = pay.bankAccounts.length ? `<div><div class="lbl">Pay by bank transfer</div>${pay.bankAccounts.map(bankAccountLines).join("<br><br>")}<br>${reference}</div>` : "";
  const onlineParts = [
    view.payOnline ? "Card or bank debit through Stripe, from the Pay button on this invoice's page." : "",
    // App-only: payment links set up under Settings print as links in the same column.
    ...pay.paymentLinks.map((l) => `<a href="${e(l.url)}" rel="noopener noreferrer">${e(l.name)}</a>`),
  ].filter(Boolean);
  const online = onlineParts.length ? `<div><div class="lbl">Pay online</div>${onlineParts.join("<br>")}</div>` : "";
  return bank || online ? `<div class="pay">${bank}${online}</div>` : "";
}

/** Notes are app-only; they print under the payment block in the paper's own label style. */
function notesBlock(view: InvoiceView): string {
  return view.template.options.showNotes && view.notes.trim() ? `<div class="notes"><div class="lbl">Notes</div>${lines(view.notes)}</div>` : "";
}

/**
 * The seal and approver, left-aligned under the totals as in the mock. Before approval a sealed invoice shows
 * the dashed "Seal" slot and a faint note; after, the seal (92px, turned -10°) with "Approved by".
 */
function approvalBlock(view: InvoiceView): string {
  // The short (trading) name, as the mock's "Accounts, Acme Labs, 4 Dec 2026".
  const sellerName = view.seller.name || view.seller.legalName || "";
  // The approver prints only when both the workspace setting (applied at Send: approvedBy is null when it's off)
  // and this template's "Show approver" allow it, sealed or not.
  const approver = view.template.options.showApprover ? view.approvedBy : null;
  if (view.seal) {
    const who = approver
      ? `Approved by <b>${e(approver.name)}</b><br>${[approver.role, sellerName, formatDate(approver.at)].filter(Boolean).map((part) => e(part!)).join(", ")}`
      : `${e(sellerName)}, ${formatDate(view.issueDate)}`;
    return `<div class="approved"><img class="seal" src="${view.seal}" alt="Company seal"><div>${who}</div></div>`;
  }
  if (view.sealPending) {
    const approver = approverWords(view.approverNames);
    const note = view.approvalNeeded
      ? `The company seal and approver name are added when ${e(approver.who)} ${approver.plural ? "approve" : "approves"}.`
      : "The company seal is added when it is sent.";
    return `<div class="approved"><span class="seal-slot">Seal</span><div><span class="faint">${note}</span></div></div>`;
  }
  // App-only: a template can print the approver without a seal.
  if (approver) {
    return `<div class="approved"><div>Approved by <b>${e(approver.name)}</b><br>${[approver.role, sellerName, formatDate(approver.at)].filter(Boolean).map((part) => e(part!)).join(", ")}</div></div>`;
  }
  return "";
}

/**
 * Amount first: the total and when it's due, in a band under the head. A credit note has no due date, so its
 * band says what it is instead.
 */
function dueBand(view: InvoiceView): string {
  const total = `${e(view.currency)} ${formatAmount(view.totalMinor, view.currency)}`;
  const label = view.kind === "credit_note" ? "Total credit" : `Amount due by ${formatDate(view.dueDate)}`;
  const which = view.kind === "credit_note" ? "Credit note" : "Invoice";
  return `<div class="due"><div><div class="lbl">${label}</div><strong>${total}</strong></div><span class="muted">${which}${view.number ? ` ${e(view.number)}` : ""}</span></div>`;
}

/** Notes, seal and approver, footer: the same closing parts, in the same order, on every layout. */
function closingBlocks(view: InvoiceView): string {
  const footer = view.template.options.footer;
  return `${notesBlock(view)}
${approvalBlock(view)}
${footer ? `<div class="foot">${lines(footer)}</div>` : ""}`;
}

type Money = (minor: number) => string;

/** Every layout but Sidebar: the head across the top, then parties, lines, totals and the rest down the page. */
function stackedBody(view: InvoiceView, title: string, watermark: string | null, money: Money): string {
  const layout = view.template.layout;
  // Executive centres the mark, title and dates over its rule; the seller's details follow under the rule.
  const head =
    layout === "executive"
      ? `<div class="ph"><div>${brandMark(view)}</div><div><h1>${e(title)}</h1>${metaBlock(view)}</div></div>
<div class="seller-line">${brandText(view)}</div>`
      : `<div class="ph"><div>${brandBlock(view)}</div><div><h1>${e(title)}</h1>${metaBlock(view)}</div></div>`;
  return [
    watermark ? `<div class="watermark">${watermark}</div>` : "",
    head,
    ...(layout === "due" ? [dueBand(view)] : []),
    partiesBlock(view),
    linesTable(view, money),
    sumsBlock(view),
    payBlock(view),
    closingBlocks(view),
  ].join("\n");
}

/** Sidebar: seller, customer and how to pay in the tinted side column; the title, lines and totals beside it. */
function sidebarBody(view: InvoiceView, title: string, watermark: string | null, money: Money): string {
  return `<aside class="side">${brandBlock(view)}
${partiesBlock(view)}
${payBlock(view)}</aside>
<div class="mainc">${watermark ? `<div class="watermark">${watermark}</div>` : ""}
<div class="ph"><h1>${e(title)}</h1>${metaBlock(view)}</div>
${linesTable(view, money)}
${sumsBlock(view)}
${closingBlocks(view)}</div>`;
}

export function renderInvoiceHtml(view: InvoiceView, options: RenderOptions = {}): string {
  const { template, currency } = view;
  const title = view.kind === "credit_note" ? "Credit note" : template.title;
  const money = (minor: number) => formatAmount(minor, currency);
  const watermark = watermarkText(view);
  const body = template.layout === "sidebar" ? sidebarBody(view, title, watermark, money) : stackedBody(view, title, watermark, money);

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${e(title)}${view.number ? ` ${e(view.number)}` : ""} · ${e(view.seller.name)}</title>
<style>${paperStyle(template.layout, template.options.accent, options.fontCss, options.phoneRules)}</style></head>
<body><main class="page tpl-${template.layout}">
${body}
</main></body></html>`;
}
