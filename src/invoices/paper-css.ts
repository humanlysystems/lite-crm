import type { TemplateLayout } from "./templates";

// The invoice paper's CSS, in one place for every place the paper is drawn: the server's HTML (preview, public
// page, PDF; src/invoices/render.ts) and the app's draft editor (web/src/screens/invoices/InvoicePaper.tsx),
// which scopes the same rules to its own element with scopePaperCss. Plain strings, no Worker or DOM types, so
// both builds import it.

/**
 * Where the mock's phone rules (M:476, 521-533) apply. "viewport": below 760px of window, for the customer's own
 * page. The app frames the paper at its own width (at most 720px), so its frame can't use the window's width: the
 * app asks for "always" on a phone and "never" otherwise. The PDF is never a phone.
 */
export type PhoneRules = "viewport" | "always" | "never";

// IBM Plex Mono is only drawn by the Ledger layout's figures; a face that no rule uses is never downloaded.
// Mono is 400 only, as the mock loads it (A:12): the Ledger's 550 metadata resolves to that face, not a heavier one.
export const FONT_FACES = [
  ...[400, 500, 600, 700].map((w) => `@font-face{font-family:"IBM Plex Sans";font-weight:${w};src:url("/fonts/ibm-plex-sans-latin-${w}-normal.woff2") format("woff2")}`),
  `@font-face{font-family:"IBM Plex Mono";font-weight:400;src:url("/fonts/ibm-plex-mono-latin-400-normal.woff2") format("woff2")}`,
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
th{border-bottom-color:#EDF0F4}
td{border-bottom:0;padding:10px 6px}
.sums{width:380px}
.sums .tot{border-top:0;font-size:1.875rem;font-weight:500;letter-spacing:-.02em;padding-top:12px;white-space:nowrap}`,
  // Shaded head row, zebra lines and fixed-width figures.
  ledger: `th{background:#F3F5F8;padding:9px 10px;border-bottom:0}
td{padding:10px;border-bottom:0}
tbody tr:nth-child(even) td{background:#F8F9FB}
td.r,.sums .r,.meta b{font-family:"IBM Plex Mono",ui-monospace,monospace}`,
  // Centred head over a strong rule, seller details under it. The mock's CSS asks for a light 300 title (R:644)
  // but loads only Sans 400-700, so it renders at 400; the title is written as 400 to match what the mock shows.
  executive: `.ph{flex-direction:column;align-items:center;text-align:center;gap:12px;border-bottom:2px solid var(--ink);padding-bottom:22px;margin-bottom:16px}
.ph .mark,.ph .logo-full{margin:0 auto}
h1{font-weight:400;font-size:2.125rem;letter-spacing:.02em;text-align:center}
.meta{text-align:center}
.seller-line{text-align:center;margin-bottom:32px;line-height:1.55}
.seller-line .brand-text{margin-top:0}
.sums .tot{border-top:2px solid var(--ink)}`,
  // A tinted side column with the seller, the customer and how to pay; the lines and totals beside it. On screen
  // the sheet is at least A4-tall (720 x 1.414) so the column runs the page's full height, as in the mock.
  // In print the column's tint is a fixed box instead, which the browser repeats on every printed page, so a long
  // invoice's second page has the column too; it fills each page between the PDF's top and bottom margins.
  // (Class names avoid the app's own .side panel, since the draft editor draws this markup inside the app.)
  // The main column's head stacks: the title, then the dates under it, 8px apart (R:779, 603). The mock's .meta
  // keeps its justify-content:end there, so the dates stay at the column's right edge, as the mock renders.
  sidebar: `.page{padding:0;display:flex;align-items:stretch;min-height:1018px}
.sidecol{width:220px;flex:none;background:#F3F5F8;padding:48px 24px 40px;line-height:1.55}
.sidecol .logo-full{max-width:100%}
.sidecol .parties{grid-template-columns:1fr;gap:22px;margin:32px 0 0}
.sidecol .pay{grid-template-columns:1fr;gap:16px;margin-top:22px;padding-top:0;border-top:0}
.maincol{flex:1;min-width:0;position:relative;padding:48px 36px 40px}
.maincol .watermark{left:36px}
.ph{flex-direction:column;align-items:stretch;gap:8px}
.ph h1{text-align:left}
@media print{.page{min-height:0}.sidecol{background:none;position:relative}.page::before{content:"";position:fixed;top:0;bottom:0;left:0;width:220px;background:#F3F5F8}}`,
  // The accent on the top edge, the title and the table head.
  accent: `.page{border-top:8px solid var(--accent)}
h1{color:var(--accent)}
th{color:var(--accent);border-bottom:2px solid var(--accent)}`,
  // The total and due date in a tinted band under the head, for quick paying.
  due: `.ph{margin-bottom:28px}
.due-band{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:26px;padding:18px 20px;border-radius:10px;background:color-mix(in srgb,var(--accent) 8%,#fff)}
.due-band strong{display:block;font-size:1.75rem;letter-spacing:-.02em;font-weight:650;font-variant-numeric:tabular-nums}`,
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
  sidebar: `.page{flex-direction:column;padding:0;min-height:0}
.sidecol,.maincol{width:auto;padding:28px 20px}
.maincol .watermark{position:static}`,
  due: `.due-band{flex-direction:column;align-items:flex-start;gap:6px}
.due-band strong{font-size:1.5rem}`,
};

/**
 * The mock's `.paper` rules with its colour tokens written out. The page is the paper: the app frames it on its
 * desk, the public page adds the desk itself, and the PDF prints it as is.
 */
export function paperStyle(layout: TemplateLayout, accent: string, fontCss = FONT_FACES, phoneRules: PhoneRules = "viewport"): string {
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
:root{color-scheme:light only;--accent:${accent};--ink:#0E1726;--ink-2:#5B6577;--ink-3:#67707F;--line:rgba(14,23,38,.08);--line-strong:rgba(14,23,38,.14)}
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
.off{display:block;font-size:.72rem;color:var(--ink-3)}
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

/**
 * The paper's rules for a page inside the app instead of a document of its own: every selector is put under
 * `scope` (:root and body become the scope element itself), so nothing reaches the app around it. Font faces
 * (the app loads the same files in web/src/fonts.css), the document-level html/body margin rule and print rules
 * are left out. It only has to read paperStyle's own output: plain rules and @media blocks, no strings with braces.
 */
export function scopePaperCss(css: string, scope: string): string {
  const rules: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf("{", cursor);
    if (open < 0) break;
    const prelude = css
      .slice(cursor, open)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();
    let depth = 1;
    let close = open + 1;
    for (; close < css.length && depth > 0; close++) {
      if (css[close] === "{") depth++;
      else if (css[close] === "}") depth--;
    }
    const body = css.slice(open + 1, close - 1);
    cursor = close;
    if (prelude.startsWith("@font-face") || prelude.startsWith("@media print") || prelude === "html,body") continue;
    if (prelude.startsWith("@media")) {
      rules.push(`${prelude}{\n${scopePaperCss(body, scope)}\n}`);
      continue;
    }
    const selectors = prelude.split(",").map((selector) => {
      const trimmed = selector.trim();
      return trimmed === ":root" || trimmed === "body" ? scope : `${scope} ${trimmed}`;
    });
    rules.push(`${selectors.join(",")}{${body}}`);
  }
  return rules.join("\n");
}
