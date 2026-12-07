import { renderMarkdown } from "./markdown";

export type LegalPage = "privacy" | "terms";

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// The mock's `.legal` screen (mocks/app-logo.html, .legal rules and #s-legal), with its colour tokens written
// out because this page has no app stylesheet. Same self-hosted font URLs as the web app (scripts/copy-fonts.mjs);
// the 700 face is there because the mock's 650 headings resolve to it, as they do in the app. The focus ring is
// the mock's shared :focus-visible rule (M:42) with --accent written out.
const STYLE = `
@font-face{font-family:"IBM Plex Sans";font-weight:400;font-display:swap;src:url("/fonts/ibm-plex-sans-latin-400-normal.woff2") format("woff2")}
@font-face{font-family:"IBM Plex Sans";font-weight:600;font-display:swap;src:url("/fonts/ibm-plex-sans-latin-600-normal.woff2") format("woff2")}
@font-face{font-family:"IBM Plex Sans";font-weight:700;font-display:swap;src:url("/fonts/ibm-plex-sans-latin-700-normal.woff2") format("woff2")}
:root{color-scheme:light only;font:100%/1.45 "IBM Plex Sans",system-ui,sans-serif;color:#0E1726;background:#F4F6F9}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{-webkit-font-smoothing:antialiased;font-size:.875rem}
:focus-visible{outline:2px solid #096BE2;outline-offset:2px;border-radius:4px}
.legal{height:100%;overflow:auto;background:#FFFFFF}
.legal article{max-width:64ch;margin:0 auto;padding:56px 24px 96px;color:#5B6577;font-size:.9375rem;line-height:1.65}
.legal h1{color:#0E1726;font-size:1.75rem;letter-spacing:-.022em;font-weight:650;margin:0 0 4px}
.legal h2{color:#0E1726;font-size:1rem;font-weight:600;margin:28px 0 6px}
.legal .meta{color:#67707F;font-size:.8125rem;margin:0 0 24px}
.legal .back{display:inline-block;margin-bottom:28px;font-size:.8125rem}
.legal a{color:#67707F;text-decoration:none}
.legal a:hover{color:#0E1726;text-decoration:underline;text-underline-offset:2px}
.legal footer{margin-top:40px;padding-top:16px;border-top:1px solid rgba(14,23,38,.08);font-size:.8125rem;color:#67707F}`;

function sections(page: LegalPage, who: string): string {
  if (page === "privacy") {
    return `<p>This page explains what this CRM stores, where it runs, and who can see it.</p>
<h2>Where it runs</h2>
<p>This CRM runs entirely on Cloudflare: the app on Cloudflare Workers, records in Cloudflare D1, files in a private Cloudflare R2 bucket, background jobs on Cloudflare Queues, and email through Cloudflare Email Service. PDFs are drawn by Cloudflare Browser Run. Cloudflare processes this data on behalf of ${who}. How it is protected is on the <a href="/security">security page</a>.</p>
<h2>Bot protection</h2>
<p>The sign-in page uses Cloudflare Turnstile, which is usually invisible, to check that requests come from a person, not a bot. Turnstile reads signals from your browser for that check only. It doesn't set tracking cookies, and you'll only see it if it needs you to confirm. Cloudflare's <a href="https://www.cloudflare.com/turnstile-privacy-policy/" target="_blank" rel="noopener">Turnstile privacy addendum</a> covers what it does with those signals.</p>
<h2>Cookies</h2>
<p>One cookie keeps you signed in. It's strictly necessary, expires after 15 minutes without use, and lasts 24 hours at most. People signing a document get a second one, for that document's page only, that lasts one hour. There are no analytics, advertising or tracking cookies.</p>
<h2>People who use the CRM</h2>
<p>Your name, work email, role, passkeys you add, and a log of sign-ins and changes. The CRM also holds the leads, contacts, companies, deals, invoices and documents your team enters, and files attached to them. Only people ${who} invites can sign in and see them.</p>
<h2>People asked to sign</h2>
<p>When ${who} sends you a document to sign, the CRM keeps your name and email, the times you opened, approved or signed it, your signature, and the IP address and browser you used. These go into the signed PDF's audit certificate, so the signature can be checked later. Your sign-in code is stored only as a hash.</p>
<h2>Website forms and email</h2>
<p>What you send through ${who}'s website forms, or to an address the CRM reads, becomes a lead with the details you gave. Your IP address is used to limit repeated sends and isn't stored with the lead.</p>
<h2>Payments</h2>
<p>If ${who} takes card payments, the pay button sends you to Stripe. The CRM sends Stripe the invoice number, amount and currency, and never sees your card details.</p>
<h2>Sharing</h2>
<p>Nothing is sold or shared for advertising. Data leaves the CRM only through features ${who} turns on: emails it sends, webhooks to systems ${who} chooses, exports, and Stripe.</p>
<h2>Keeping and removing data</h2>
<p>Data stays until ${who} deletes it. Signed documents and their audit certificates are kept as a record of the signature. To ask what's held about you, to have it corrected or removed, contact ${who}.</p>`;
  }
  return `<h2>Who can use it</h2>
<p>Only people ${who} invites. Keep your sign-in links and passkeys to yourself.</p>
<h2>Acceptable use</h2>
<p>Use it for the work of ${who}. Don't try to reach data you weren't given, overload the service, or get around its security.</p>
<h2>Your data</h2>
<p>${who} owns the records in this CRM and decides who can see, export or delete them.</p>
<h2>The software</h2>
<p>This CRM runs Lite CRM, free and open-source software provided as is, without warranty, under its open-source license.</p>`;
}

/**
 * When the default text below last changed, for the mock's "Last updated" line (M:649). Update it with any
 * change to `sections()`. An Admin's own Markdown carries no date, since we can't know when they last edited it.
 */
export const DEFAULT_TEXT_UPDATED = "5 December 2026";

export const LEGAL_TEXT_KEY: Record<LegalPage, string> = { privacy: "legal_privacy", terms: "legal_terms" };

/**
 * The page around every legal and security text: no scripts, self-hosted fonts, a link back to sign-in and
 * the Lite CRM credit. `bodyHtml` must already be escaped.
 */
export function renderTextPage(title: string, metaLine: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><title>${title}</title><style>${STYLE}</style></head>
<body><main class="legal"><article>
<a class="back" href="/sign-in">Back to sign in</a>
<h1>${title}</h1>
<p class="meta">${metaLine}</p>
${bodyHtml}
<footer><a href="https://litecrm.org" target="_blank" rel="noopener">Lite CRM is free and open source.</a></footer>
</article></main></body></html>`;
}

/** The company name escaped for HTML, or the stand-in used before an Admin has set one. */
export function operatorNames(companyName: string | null): { who: string; whoAtSentenceStart: string } {
  const who = companyName ? escapeHtml(companyName) : "the operator of this site";
  return { who, whoAtSentenceStart: companyName ? who : "The operator of this site" };
}

/**
 * The legal page: the Admin's own Markdown when they've written some (Settings → General), otherwise the
 * default text, a starting point and not legal advice (design §4).
 */
export function renderLegalPage(page: LegalPage, companyName: string | null, customMarkdown: string | null = null): string {
  const { who, whoAtSentenceStart } = operatorNames(companyName);
  const title = page === "privacy" ? "Privacy" : "Terms";
  const body = customMarkdown?.trim() ? renderMarkdown(customMarkdown) : sections(page, who);
  const updated = customMarkdown?.trim() ? "" : ` Last updated ${DEFAULT_TEXT_UPDATED}.`;
  return renderTextPage(title, `${whoAtSentenceStart} runs this CRM.${updated}`, body);
}
