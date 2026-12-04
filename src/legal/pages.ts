import { renderMarkdown } from "./markdown";

export type LegalPage = "privacy" | "terms";

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Same self-hosted font URLs as the web app (copied by scripts/copy-fonts.mjs).
const STYLE = `
@font-face{font-family:"IBM Plex Sans";font-weight:400;font-display:swap;src:url("/fonts/ibm-plex-sans-latin-400-normal.woff2") format("woff2")}
@font-face{font-family:"IBM Plex Sans";font-weight:600;font-display:swap;src:url("/fonts/ibm-plex-sans-latin-600-normal.woff2") format("woff2")}
:root{color-scheme:light only;font:100%/1.65 "IBM Plex Sans",system-ui,sans-serif;color:#5B6577;background:#fff}
body{margin:0;-webkit-font-smoothing:antialiased}
article{max-width:64ch;margin:0 auto;padding:56px 24px 96px;font-size:.9375rem}
h1{color:#0E1726;font-size:1.75rem;letter-spacing:-.022em;font-weight:600;margin:0 0 4px}
h2{color:#0E1726;font-size:1rem;font-weight:600;margin:28px 0 6px}
.meta{color:#8A93A3;font-size:.8125rem;margin:0 0 24px}
a{color:#8A93A3;text-decoration:none}a:hover{color:#0E1726;text-decoration:underline;text-underline-offset:2px}
.back{display:inline-block;margin-bottom:28px;font-size:.8125rem}
footer{margin-top:40px;padding-top:16px;border-top:1px solid rgba(14,23,38,.08);font-size:.8125rem;color:#8A93A3}`;

function sections(page: LegalPage, who: string): string {
  if (page === "privacy") {
    return `<p>This page explains what this CRM stores, where it runs, and who can see it.</p>
<h2>Where it runs</h2>
<p>This CRM runs entirely on Cloudflare: the app on Cloudflare Workers, records in Cloudflare D1, files in Cloudflare R2, and email through Cloudflare Email Service. Cloudflare processes this data on behalf of ${who}.</p>
<h2>Bot protection</h2>
<p>The sign-in page uses Cloudflare Turnstile in invisible mode to check that requests come from a person, not a bot. Turnstile reads signals from your browser for that check only. It doesn't set tracking cookies, and you'll only see it if it needs you to confirm.</p>
<h2>Cookies</h2>
<p>One cookie keeps you signed in. It's strictly necessary and expires after 7 days without use. There are no analytics, advertising or tracking cookies.</p>
<h2>What's stored</h2>
<p>Your name, work email, role, passkeys you add, and a log of sign-ins and changes. The CRM also holds the leads, contacts, companies and deals your team enters. Only people ${who} invites can sign in and see them.</p>
<h2>Keeping and removing data</h2>
<p>Data stays until ${who} deletes it. To ask what's held about you, or to have it removed, contact ${who}.</p>`;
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

export const LEGAL_TEXT_KEY: Record<LegalPage, string> = { privacy: "legal_privacy", terms: "legal_terms" };

/**
 * The legal page: the Admin's own Markdown when they've written some (Settings → General), otherwise the
 * default text, a starting point and not legal advice (design §4).
 */
export function renderLegalPage(page: LegalPage, companyName: string | null, customMarkdown: string | null = null): string {
  const who = companyName ? escapeHtml(companyName) : "the operator of this site";
  const whoAtSentenceStart = companyName ? who : "The operator of this site";
  const title = page === "privacy" ? "Privacy" : "Terms";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><title>${title}</title><style>${STYLE}</style></head>
<body><article>
<a class="back" href="/sign-in">Back to sign in</a>
<h1>${title}</h1>
<p class="meta">${whoAtSentenceStart} runs this CRM.</p>
${customMarkdown?.trim() ? renderMarkdown(customMarkdown) : sections(page, who)}
<footer><a href="https://litecrm.org" target="_blank" rel="noopener">Lite CRM is free and open source.</a></footer>
</article></body></html>`;
}
