import { escapeHtml } from "../invoices/render";
import { type MarkdownOptions, renderMarkdown } from "../legal/markdown";
import { type MergeValues, PLACEHOLDER, isBlockField, isMergeField, markPlaceholders } from "./merge";

// One HTML document per document copy (design §9): the in-app preview, the signer's page and both PDFs use it,
// so they always match. The body is our Markdown subset (everything escaped first); the only raw values are
// image data URLs that pass SIGNATURE_IMAGE or that we built ourselves (the seal).

export interface DocumentView {
  title: string;
  typeLabel: string;
  companyName: string;
  bodyMarkdown: string;
}

export interface SignatureBlock {
  name: string;
  email: string;
  typedName: string;
  signedAt: string;
  /** What the signer drew, as a PNG data URL, or null. */
  image: string | null;
  /** The company seal, only for our countersigner when the template asks for it. */
  seal: string | null;
}

export interface CertificateEntry {
  at: string;
  kind: string;
  email: string;
  ip: string;
  userAgent: string;
  typedName: string;
  documentSha256: string;
}

export interface RenderDocumentOptions {
  /** @font-face rules; the PDF passes them inlined, pages served by us load /fonts/. */
  fontCss?: string;
  /** Preview only: highlight {{…}} still waiting to be filled. */
  markMissing?: boolean;
  /** The final PDF: a signature page and the certificate of completion after the body. */
  final?: { signatures: SignatureBlock[]; certificate: CertificateEntry[]; originalSha256: string; completedAt: string };
}

/** A PNG data URL from a signature pad: base64 only, at most 100 KB. Anything else is never embedded. */
export const SIGNATURE_IMAGE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
export const MAX_SIGNATURE_IMAGE_LENGTH = 100_000;
export const isSignatureImage = (value: string) => value.length <= MAX_SIGNATURE_IMAGE_LENGTH && SIGNATURE_IMAGE.test(value);

const e = escapeHtml;

const plexFaces = (weights: number[]) =>
  weights.map((w) => `@font-face{font-family:"IBM Plex Sans";font-style:normal;font-weight:${w};font-display:swap;src:url("/fonts/ibm-plex-sans-latin-${w}-normal.woff2") format("woff2")}`).join("");

const FONT_FACES = plexFaces([400, 600]);

/** Every weight the app's own pages load (web/src/fonts.css), for Worker-rendered pages styled like the app. */
export const APP_FONT_FACES = plexFaces([400, 500, 600, 700]);

// --- The paper: the document as the app and the signer's page show it (mock .paper .doc-body) -----------

/** Private-use characters stand in for fields while the Markdown renders: it passes them through as text. */
const FIELD_OPEN = "";
const FIELD_CLOSE = "";
const FIELD_MARKER = /(\d+)/g;

/**
 * The renderer starts headings at h2, and the paper's own title is that h2 (the mock's "# Title"), so the
 * body's headings step down one level: "## Scope" reads as the mock's section heading (h3).
 */
const stepHeadingsDown = (html: string) => html.replace(/<(\/?)h([23])>/g, (_, slash: string, level: string) => `<${slash}h${Number(level) + 1}>`);

/** A field inside a line. A block field (the price table) never fills there, so it shows as missing, as Send leaves it. */
function fieldMark(name: string, values: MergeValues): string {
  const value = isMergeField(name) && !isBlockField(name) ? values[name]?.replace(/\r?\n/g, " ").trim() : "";
  return value ? `<mark class="f">${e(value)}</mark>` : `<mark class="f missing">{{${e(name)}}}</mark>`;
}

/**
 * Documents render each ordinary line as its own paragraph, as the mock's paper (M:1545-1546); the PDF too. Their
 * "|" lines are the price table {{deal.products}} fills in.
 */
const DOCUMENT_MARKDOWN: MarkdownOptions = { eachLineAParagraph: true, tables: true };

/** A field alone on its line renders as a paragraph holding only its marker: where a block field's table goes. */
const FIELD_LINE = /<p>\uE000(\d+)\uE001<\/p>/g;

/** A filled block field in the preview: its table, tinted as a whole like any other filled field (mock quotes, frame 2). */
function blockFieldHtml(name: string, values: MergeValues): string | null {
  const value = isBlockField(name) && isMergeField(name) ? values[name]?.trim() : "";
  return value ? renderMarkdown(value, DOCUMENT_MARKDOWN).replace('class="price-table"', 'class="price-table f-block"') : null;
}

/**
 * The body as HTML for the paper, title first. With `fieldValues` (a draft's preview) every {{field}} shows
 * what Send will put there, highlighted, and the ones nothing fills show in red. Without it (a sent copy) the
 * frozen text renders as it is. Everything is escaped as in renderMarkdown; only <mark> wrappers are added.
 */
export function paperBodyHtml(title: string, bodyMarkdown: string, fieldValues: MergeValues | null): string {
  const text = bodyMarkdown.replace(/[]/g, "");
  const fieldNames: string[] = [];
  const shielded = fieldValues ? text.replace(PLACEHOLDER, (_, name: string) => `${FIELD_OPEN}${fieldNames.push(name) - 1}${FIELD_CLOSE}`) : text;
  let html = stepHeadingsDown(renderMarkdown(shielded, DOCUMENT_MARKDOWN));
  if (fieldValues) {
    html = html
      .replace(FIELD_LINE, (whole, index: string) => blockFieldHtml(fieldNames[Number(index)] ?? "", fieldValues) ?? whole)
      .replace(FIELD_MARKER, (_, index: string) => fieldMark(fieldNames[Number(index)] ?? "", fieldValues));
  }
  return `<h2>${e(title)}</h2>${html}`;
}

export const DOCUMENT_CSS = `:root{color-scheme:light only}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#0E1726;font:13px/1.6 "IBM Plex Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.doc{max-width:760px;margin:0 auto;padding:44px 52px}
.doc-head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-bottom:1px solid #E3E6EB;padding-bottom:14px;margin-bottom:22px}
.doc-head h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-.01em}
.doc-head .from{color:#5B6577;font-size:12px;text-align:right}
.body h2{font-size:15px;font-weight:600;margin:22px 0 6px}.body h3{font-size:13px;font-weight:600;margin:18px 0 4px}
.body p{margin:0 0 10px}.body ul{margin:0 0 10px;padding-left:20px}.body a{color:#1F6FE0}
.price-table{margin:4px 0 14px}
.price-table table{width:100%;border-collapse:collapse;margin-bottom:10px}
.price-table th{text-align:left;font-weight:500;font-size:11px;color:#5B6577;padding:6px;border-bottom:1px solid #C9CFD8}
.price-table td{padding:7px 6px;border-bottom:1px solid #E3E6EB;vertical-align:top}
.price-table tr{break-inside:avoid}.price-table thead{display:table-header-group}
.price-table .r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.price-table .sums{margin-left:auto;width:260px;display:grid;grid-template-columns:1fr auto;gap:4px 16px;font-variant-numeric:tabular-nums;break-inside:avoid}
.price-table .sums .muted{color:#5B6577}.price-table .sums .tot{font-weight:600;border-top:1px solid #C9CFD8;padding-top:6px}
mark{background:#FFF1B8;color:inherit;border-radius:3px;padding:0 2px}
.page{break-before:page;padding-top:8px}
.page h2{font-size:15px;font-weight:600;margin:0 0 14px}
.sig{display:grid;grid-template-columns:1fr auto;gap:12px;border:1px solid #E3E6EB;border-radius:8px;padding:14px 16px;margin-bottom:12px}
.sig b{display:block;font-weight:600}.sig span{display:block;color:#5B6577;font-size:12px}
.sig .typed{font-size:18px;margin-top:6px;color:#0E1726}
.sig img{max-height:64px;max-width:200px}.sig .seal{max-height:90px}
table.cert{width:100%;border-collapse:collapse;font-size:11px}
table.cert th,table.cert td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid #EDEFF2}
table.cert th{font-weight:600;color:#5B6577}
.hash{font-family:ui-monospace,Menlo,monospace;font-size:11px;word-break:break-all;color:#334}
.muted{color:#5B6577}
@page{size:A4;margin:14mm 0}`;

const EVENT_LABEL: Record<string, string> = {
  sent: "Sent",
  viewed: "Opened",
  code_sent: "Code emailed",
  code_verified: "Code entered",
  signed: "Signed",
  declined: "Declined",
  approved: "Approved",
  returned: "Returned",
  reminded: "Reminder sent",
  completed: "Completed",
};

function signaturePage(signatures: SignatureBlock[]): string {
  const blocks = signatures
    .map((s) => {
      const drawn = s.image && isSignatureImage(s.image) ? `<img src="${s.image}" alt="Signature of ${e(s.name || s.email)}">` : "";
      const seal = s.seal ? `<img class="seal" src="${s.seal}" alt="Company seal">` : "";
      return `<div class="sig"><div><b>${e(s.name || s.email)}</b><span>${e(s.email)}</span><div class="typed">${e(s.typedName)}</div><span>Signed ${e(s.signedAt)} (UTC)</span></div><div>${drawn}${seal}</div></div>`;
    })
    .join("");
  return `<section class="page"><h2>Signatures</h2>${blocks}</section>`;
}

function certificatePage(final: NonNullable<RenderDocumentOptions["final"]>): string {
  const rows = final.certificate
    .map(
      (c) =>
        `<tr><td>${e(c.at)}</td><td>${e(EVENT_LABEL[c.kind] ?? c.kind)}</td><td>${e(c.email)}${c.typedName ? `<br>Typed name: ${e(c.typedName)}` : ""}</td><td>${e(c.ip)}<br><span class="muted">${e(c.userAgent.slice(0, 120))}</span></td></tr>`,
    )
    .join("");
  return `<section class="page"><h2>Certificate of completion</h2>
<p>Completed ${e(final.completedAt)} (UTC). Signed with a simple electronic signature: each signer opened their own link and entered a code emailed to them.</p>
<p>Original document SHA-256<br><span class="hash">${e(final.originalSha256)}</span></p>
<p class="muted">This final PDF has its own SHA-256, recorded when it was made. Check either at /verify.</p>
<table class="cert"><thead><tr><th>Time (UTC)</th><th>Event</th><th>Who</th><th>IP and browser</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

export function renderDocumentHtml(view: DocumentView, options: RenderDocumentOptions = {}): string {
  let body = renderMarkdown(view.bodyMarkdown, DOCUMENT_MARKDOWN);
  if (options.markMissing) body = markPlaceholders(body);
  const extra = options.final ? signaturePage(options.final.signatures) + certificatePage(options.final) : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(view.title)}</title>
<style>${options.fontCss ?? FONT_FACES}${DOCUMENT_CSS}</style></head><body><main class="doc">
<header class="doc-head"><h1>${e(view.title)}</h1><div class="from">${e(view.companyName)}${view.typeLabel ? `<br>${e(view.typeLabel)}` : ""}</div></header>
<article class="body">${body}</article>${extra}</main></body></html>`;
}
