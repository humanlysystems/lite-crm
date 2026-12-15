import type { DocRouteSummaryRow, DocumentRow } from "../documents/repo";
import { APP_FONT_FACES } from "../documents/render";
import { escapeHtml as e } from "../invoices/render";

// The signer's pages at /s/:token, laid out as the approved mock's public signer page (mocks/app-logo.html
// s-sign, CSS ~444-456, JS ~1638-1677): a sticky bar naming the sender, the code gate, then the paper beside a
// sticky signing panel. Worker-rendered, plain forms; scripts only add comfort (digit boxes, typed preview,
// the pad, auto-sending the first code) and every form still works without them.

/** IBM Plex Mono for the fingerprints (.hash), as the mock loads it (M:12, M:457). Self-hosted like the Sans faces. */
const PLEX_MONO_FACE = `@font-face{font-family:"IBM Plex Mono";font-style:normal;font-weight:400;font-display:swap;src:url("/fonts/ibm-plex-mono-latin-400-normal.woff2") format("woff2")}`;

/**
 * The app's tokens and the few shared pieces these pages use, copied from the mock so they look the same.
 * Mock cascade notes: the code box keeps the earlier .code rule's 36px width, weight 600 and tabular figures
 * (M:344, M:449); the paper and panel stack only at the phone breakpoint, the panel staying sticky, because the
 * mock's base rules after its 1240px block override it (M:368-369, M:452-453, M:517); reduced motion shortens
 * every animation and transition to 1ms (M:533-535).
 */
export const SIGN_PAGE_CSS = `${APP_FONT_FACES}${PLEX_MONO_FACE}
:root{color-scheme:light only;--accent:#096BE2;--accent-ink:#fff;--canvas:#F4F6F9;--surface:#FFFFFF;--surface-2:#F8F9FB;--ink:#0E1726;--ink-2:#5B6577;--ink-3:#67707F;
--line:rgba(14,23,38,.08);--line-strong:rgba(14,23,38,.14);--hover:rgba(14,23,38,.04);--ok:#007B3E;--warn:#A55E00;--bad:#C2372B;--idle:#6B7385;
--shadow-sheet:0 1px 0 rgba(255,255,255,.6) inset,0 12px 40px rgba(14,23,38,.14),0 2px 6px rgba(14,23,38,.06);--r-s:6px;--r-m:10px;--r-l:16px}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{font-family:"IBM Plex Sans",system-ui,sans-serif;font-size:.875rem;line-height:1.45;color:var(--ink);background:var(--canvas);-webkit-font-smoothing:antialiased}
button,input,textarea{font:inherit;color:inherit}
.muted{color:var(--ink-2)}.faint{color:var(--ink-3)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.hint{font-size:.8125rem;color:var(--ink-3);margin:2px 0 0}
.btn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:1px solid var(--line-strong);background:var(--surface);border-radius:var(--r-s);font-weight:500;white-space:nowrap;cursor:pointer;text-decoration:none;color:var(--ink);transition:transform 100ms ease-out,background 120ms}
.btn:hover{background:var(--surface-2)}.btn:active{transform:scale(.97)}
.btn:disabled{opacity:.45;pointer-events:none;transform:none}
.btn.primary{background:var(--accent);border-color:transparent;color:var(--accent-ink)}.btn.primary:hover{filter:brightness(1.06)}
.btn.quiet{border-color:transparent;background:transparent}.btn.quiet:hover{background:var(--hover)}
.btn.danger{background:var(--bad);color:#fff;border-color:transparent}
.btn.lg{height:44px;padding:0 18px;border-radius:var(--r-m);font-size:.95rem;width:100%;justify-content:center}
.linkish{border:0;background:none;padding:0;color:var(--accent);cursor:pointer;font-size:inherit;text-decoration:underline}
.dlg-field{display:grid;gap:6px;margin-bottom:14px;font-size:.8125rem}
.dlg-field input{border:1px solid var(--line-strong);border-radius:8px;padding:8px 10px;background:var(--surface)}
.dlg-field textarea{border:1px solid var(--line-strong);border-radius:8px;padding:8px 10px;background:var(--surface);resize:vertical}
.dlg-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:6px}
.check{display:flex;gap:8px;align-items:flex-start;font-size:.8125rem;margin:0 0 8px}
.check input{margin-top:3px;accent-color:var(--accent)}
.notice{padding:10px 12px;border-radius:var(--r-m);background:color-mix(in srgb,var(--accent) 10%,transparent);font-size:.8125rem;margin:0 0 16px}
.notice.bad{background:color-mix(in srgb,var(--bad) 10%,transparent)}
.signpage{min-height:100%;background:var(--canvas)}
.signbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:12px;padding:12px 24px;background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-bottom:1px solid var(--line)}
.signbar .spacer{flex:1}
.signbar .icon{width:22px;height:22px;border-radius:5px;flex:none;object-fit:cover;display:block}
.signbar .icon.letter{display:grid;place-items:center;background:var(--ink);color:#fff;font-size:.72rem;font-weight:700}
.signgate{max-width:400px;margin:12vh auto 0;padding:0 20px}
.signgate h1{font-size:1.5rem;letter-spacing:-.02em;margin:0 0 8px;font-weight:650}
.signgate p{color:var(--ink-2);margin:0 0 22px}
.code{width:36px;font-weight:600;font-variant-numeric:tabular-nums;display:flex;gap:8px;margin-bottom:14px}
.code input{width:46px;height:54px;text-align:center;font-size:1.375rem;border:1px solid var(--line-strong);border-radius:12px;background:var(--surface)}
.code input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 18%,transparent)}
.signwrap{display:grid;grid-template-columns:1fr 340px;gap:24px;max-width:1120px;margin:0 auto;padding:24px 24px 120px;align-items:start}
.signpanel{position:sticky;top:76px;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-l);padding:18px;box-shadow:0 1px 2px rgba(14,23,38,.05)}
.signpanel h3{margin:0 0 4px;font-size:1rem;font-weight:700}
.pad{width:100%;height:120px;border:1px dashed var(--line-strong);border-radius:var(--r-m);background:var(--surface-2);touch-action:none;display:block}
.typed{font-family:"Snell Roundhand","Segoe Script","Brush Script MT",cursive;font-size:1.6rem;min-height:40px;color:#1B3A8A;padding:4px 2px;border-bottom:1px solid var(--line-strong);margin-bottom:14px}
.hash{font:.7rem/1.5 "IBM Plex Mono",ui-monospace,monospace;color:var(--ink-3);overflow-wrap:anywhere}
.paper{width:min(720px,100%);margin:0 auto;background:#fff;border-radius:4px;padding:48px 52px 40px;box-shadow:0 1px 2px rgba(14,23,38,.06),0 8px 28px rgba(14,23,38,.08);font-size:.8125rem;position:relative}
.paper .parties{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-bottom:28px;line-height:1.55}
.paper .lbl{font-size:.72rem;color:var(--ink-3);margin-bottom:4px}
.paper .doc-body h2{font-size:1.125rem;margin:0 0 14px;font-weight:700}
.paper .doc-body h3{font-size:.875rem;margin:18px 0 6px;font-weight:700}
.paper .doc-body h4{font-size:.8125rem;margin:14px 0 4px;font-weight:700}
.paper .doc-body p{margin:0 0 10px;line-height:1.65;color:var(--ink)}
.paper .doc-body ul{margin:0 0 10px;padding-left:20px;line-height:1.65}
.paper .doc-body a{color:var(--accent)}
.paper.final mark.f{background:none;padding:0}
.paper .doc-body .price-table{margin:4px 0 14px}
.paper table{width:100%;border-collapse:collapse;margin-bottom:10px}
.paper th{text-align:left;font-weight:500;font-size:.72rem;color:var(--ink-3);padding:8px 6px;border-bottom:1px solid var(--line-strong)}
.paper td{padding:10px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.paper .r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.paper .sums{margin-left:auto;width:260px;display:grid;grid-template-columns:1fr auto;gap:6px 16px;font-variant-numeric:tabular-nums}
.paper .sums .tot{font-weight:650;font-size:1rem;border-top:1px solid var(--line-strong);padding-top:8px}
.sheet-wrap{display:none;position:fixed;inset:0;z-index:10;background:rgba(14,23,38,.28);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);padding:16px;place-items:center}
.sheet-wrap:target{display:grid}
.sheet-wrap:target .sheet{animation:pop 260ms cubic-bezier(.32,.72,0,1)}
@keyframes pop{from{opacity:0;transform:scale(.94)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:1ms!important;transition-duration:1ms!important}}
.sheet{width:min(440px,100%);background:var(--surface);border:1px solid var(--line-strong);border-radius:var(--r-l);box-shadow:var(--shadow-sheet);padding:20px 22px 18px}
.sheet h2{margin:0 0 4px;font-size:1.125rem;letter-spacing:-.015em;font-weight:700}
.sheet p.sub{margin:0 0 16px;color:var(--ink-2);font-size:.8125rem}
@media (max-width:760px){.signwrap{grid-template-columns:1fr}.signpanel{position:static}.paper{padding:28px 20px}.paper .parties{grid-template-columns:1fr}.paper table th:nth-child(4),.paper table td:nth-child(4){display:none}.paper th,.paper td{padding:8px 3px}.paper .sums{width:100%}}`;

/** Everything a signer page needs to say who is asking, read once per request. */
export interface SignerFacts {
  companyName: string;
  senderName: string | null;
  /** The business icon as a data URL, or null (a letter stands in). */
  iconDataUrl: string | null;
  route: DocRouteSummaryRow[];
  timeZone: string;
  /** Signers' job titles by lowercase email, printed after their name in the signature block. */
  jobTitles: Map<string, string>;
}

/** "Sriram at Acme Labs", or just the company when the sender is gone. */
export const askerPhrase = (facts: SignerFacts) => (facts.senderName ? `${facts.senderName} at ${facts.companyName}` : facts.companyName);

/** "Step 2 of 3": this signer's place among the route's steps (Copy rows are not a step of their own). */
export function stepLabel(route: DocRouteSummaryRow[], row: DocRouteSummaryRow): string {
  const steps = [...new Set(route.filter((r) => r.role !== "copy").map((r) => r.step))].sort((a, b) => a - b);
  const index = steps.indexOf(row.step);
  return index >= 0 && steps.length > 1 ? `Step ${index + 1} of ${steps.length}` : "";
}

/** "9f2c4e1a…b71d": enough to compare by eye; the full value is on the certificate. */
export const shortHash = (hash: string) => (hash.length > 12 ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : hash);

function signbar(facts: SignerFacts, step: string): string {
  // Mock departure: the mock draws the company icon; with no icon uploaded, the company's first letter stands in.
  const icon = facts.iconDataUrl
    ? `<img class="icon" src="${facts.iconDataUrl}" alt="">`
    : `<span class="icon letter" aria-hidden="true">${e(facts.companyName.slice(0, 1).toUpperCase())}</span>`;
  return `<div class="signbar">${icon}<b>${e(facts.companyName)}</b><span class="muted" style="font-size:.8125rem">sent you a document to sign</span><span class="spacer"></span>${
    step ? `<span class="faint" style="font-size:.75rem">${e(step)}</span>` : ""
  }</div>`;
}

/** One signer page: the bar, then the page's own content. */
export function signShell(facts: SignerFacts, step: string, inner: string): string {
  return `<div class="signpage">${signbar(facts, step)}${inner}</div>`;
}

/** The gate-sized column the mock uses for the code step, reused for every short message page. */
export const gate = (heading: string, paragraphs: string) => `<div class="signgate"><h1>${e(heading)}</h1>${paragraphs}</div>`;

// --- The signature block under the body (mock sigBlock ~1549-1556) ----------------------------------------

function signedAtLabel(iso: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  return format.format(new Date(iso));
}

/**
 * One column per signer, in route order: the client's people "For the Customer", ours "For the Supplier", as the
 * mock words it. A signed column shows the typed name in the signature hand and when; others a blank line.
 */
export function signatureBlockHtml(route: DocRouteSummaryRow[], timeZone: string, jobTitles: Map<string, string>): string {
  const signers = route.filter((r) => r.role === "sign");
  if (signers.length === 0) return "";
  const columns = signers.map((r) => {
    const signed = r.status === "signed";
    const line = signed ? `<div class="typed" style="margin:0 0 4px">${e(r.typed_name || r.name)}</div>` : `<div style="height:44px;border-bottom:1px solid var(--line-strong);margin-bottom:4px"></div>`;
    const when = signed && r.acted_at ? `Signed ${e(signedAtLabel(r.acted_at, timeZone))}` : "Not signed yet";
    // "Halima Rahman, Head of Risk", as the mock's sigBlock.
    const jobTitle = jobTitles.get(r.email.trim().toLowerCase());
    return `<div><div class="lbl">${r.user_id ? "For the Supplier" : "For the Customer"}</div>${line}<b>${e(r.name || r.email)}</b>${jobTitle ? `, ${e(jobTitle)}` : ""}<br><span class="faint">${when}</span></div>`;
  });
  return `<div class="parties" style="margin-top:32px;align-items:end">${columns.join("")}</div>`;
}

// --- After acting -----------------------------------------------------------------------------------------

const joinNames = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** The mock's "Next, Sriram at Acme Labs countersigns." line, from whoever's step is open now. */
export function nextStepSentence(openRows: DocRouteSummaryRow[], companyName: string): string {
  const after = "When everyone has signed, you'll get the signed PDF and a certificate by email.";
  const signers = openRows.filter((r) => r.role === "sign");
  if (signers.length === 0 && openRows.length === 0) return "Everyone has signed. You'll get the signed PDF and a certificate by email.";
  if (signers.length === 0) return `Next, ${companyName} checks it. ${after}`;
  const ours = signers.every((r) => r.user_id !== null);
  const one = signers.length === 1;
  const verb = ours ? (one ? "countersigns" : "countersign") : one ? "signs" : "sign";
  return `Next, ${joinNames(signers.map((r) => r.name || r.email))}${ours ? ` at ${companyName}` : ""} ${verb}. ${after}`;
}

/** The words after signing (mock M:1646-1650). */
function signedWords(doc: DocumentRow, row: DocRouteSummaryRow, facts: SignerFacts, open: DocRouteSummaryRow[]): { thanks: string; hash: string } {
  const name = row.typed_name || row.name;
  const next = doc.status === "completed" ? nextStepSentence([], facts.companyName) : nextStepSentence(open, facts.companyName);
  return { thanks: `Thank you, ${e(name)}. ${e(next)}`, hash: `Document fingerprint (SHA-256)<br>${e(doc.original_sha256 ?? "")}` };
}

const declinedWords = (facts: SignerFacts) => `We told ${e(facts.senderName ?? facts.companyName)}. If they send a changed version, you'll get a new email.`;

/** Signed, as a short page in the gate's column: a later visit, without the code session. */
export function signedPanel(doc: DocumentRow, row: DocRouteSummaryRow, facts: SignerFacts, open: DocRouteSummaryRow[]): string {
  const words = signedWords(doc, row, facts, open);
  return gate("Signed", `<p>${words.thanks}</p><p class="hash">${words.hash}</p>`);
}

export function declinedPanel(facts: SignerFacts): string {
  return gate("Declined", `<p>${declinedWords(facts)}</p>`);
}

/**
 * Right after signing or declining, the paper stays beside a Signed or Declined panel, as in the mock
 * (M:1646-1650, 1667-1668). Only the response to the signer's own sign or decline shows it: the code session
 * ends with that act, so a later visit to the link gets the short page above and never the text again.
 */
export function actedView(doc: DocumentRow, row: DocRouteSummaryRow, facts: SignerFacts, open: DocRouteSummaryRow[], bodyHtml: string): string {
  const panel =
    row.status === "signed"
      ? (() => {
          const words = signedWords(doc, row, facts, open);
          return `<h3>Signed</h3><p class="muted" style="font-size:.8125rem;margin:4px 0 14px">${words.thanks}</p><p class="hash">${words.hash}</p>`;
        })()
      : `<h3>Declined</h3><p class="muted" style="font-size:.8125rem">${declinedWords(facts)}</p>`;
  return `<div class="signwrap">${paperHtml(bodyHtml, facts)}<aside class="signpanel">${panel}</aside></div>`;
}

const paperHtml = (bodyHtml: string, facts: SignerFacts) =>
  `<div class="paper final"><div class="doc-body">${bodyHtml}</div>${signatureBlockHtml(facts.route, facts.timeZone, facts.jobTitles)}</div>`;

// --- The code gate ----------------------------------------------------------------------------------------

/**
 * Six one-character boxes (mock M:1639) that move along as you type, spread a pasted code across the boxes, and
 * step back on Backspace. A phone's one-time-code fill arrives as an input of several characters in the first
 * box before maxlength trims it in some browsers, so input spreads too.
 */
export const CODE_SCRIPT = `(()=>{const box=document.getElementById("code");if(!box)return;const cells=[...box.querySelectorAll("input")];
const spread=(text,from)=>{const digits=text.replace(/\\D/g,"").split("");digits.forEach((d,i)=>{if(cells[from+i])cells[from+i].value=d});(cells[Math.min(from+digits.length,cells.length-1)]).focus()};
cells.forEach((c,i)=>{c.addEventListener("input",()=>{if(c.value.length>1){spread(c.value,i);return}if(c.value)cells[i+1]?.focus()});
c.addEventListener("keydown",v=>{if(v.key==="Backspace"&&!c.value)cells[i-1]?.focus()});
c.addEventListener("paste",v=>{v.preventDefault();spread(v.clipboardData.getData("text"),i)})});
const auto=document.getElementById("auto-code");if(auto)auto.submit();else cells[0].focus()})();`;

/** A message line above a form: a confirmation (status) or a problem (alert). */
export function messageHtml(text: string | undefined, kind: "ok" | "err"): string {
  if (!text) return "";
  return `<p class="notice${kind === "err" ? " bad" : ""}" role="${kind === "err" ? "alert" : "status"}">${e(text)}</p>`;
}

export function codeGate(doc: DocumentRow, maskedEmail: string, token: string, facts: SignerFacts, message: string, autoSend: boolean): string {
  const digits = Array.from(
    { length: 6 },
    (_, i) =>
      `<input name="d${i}" inputmode="numeric" pattern="[0-9]" maxlength="1" aria-label="Digit ${i + 1}" required${i === 0 ? ' autocomplete="one-time-code"' : ' autocomplete="off"'}>`,
  ).join("");
  // Opening the link asks for the first code (the mock sends it straight away). A script posts the same form
  // as "Send a new code", so scanners that only fetch the page send nothing. Scanners that run scripts do send
  // one, which is why "viewed" is recorded on the first right code, not here (signer.ts verifyCode).
  const auto = autoSend ? `<form id="auto-code" method="post" action="/s/${token}/code" hidden></form>` : "";
  return gate(
    doc.title,
    `<p>${e(askerPhrase(facts))} asked you to review and sign this. We sent a 6-digit code to <b style="color:var(--ink)">${e(maskedEmail)}</b> to confirm it's you.</p>
${message}
<form id="code-form" method="post" action="/s/${token}/verify"><div class="code" id="code">${digits}</div><button class="btn primary lg" type="submit">Continue</button></form>
<form id="resend-code" method="post" action="/s/${token}/code" hidden></form>
<p class="hint" style="margin-top:12px">The code works for 10 minutes. <button class="linkish" type="submit" form="resend-code" name="resend" value="1">Send a new code</button></p>${auto}`,
  );
}

// --- Reading and signing ----------------------------------------------------------------------------------

/** The typed preview, the Sign button's state and the signature pad (mock ink #1B3A8A).
 * v3 differs: the mock enables Sign after more than three characters (M:1662); on the owner's call it is two,
 * as the server accepts (src/documents/signer.ts), so people with short names such as "Li" can sign. */
export const SIGN_SCRIPT = `(()=>{const name=document.getElementById("sig-name"),typed=document.getElementById("sig-typed"),consent=document.getElementById("sig-consent"),go=document.getElementById("sig-go");
const ready=()=>{go.disabled=!(name.value.trim().length>=2&&consent.checked)};name.addEventListener("input",()=>{typed.textContent=name.value;ready()});consent.addEventListener("change",ready);ready();
const c=document.getElementById("pad"),f=document.getElementById("sig"),x=c.getContext("2d");let drawn=false,down=false;
const fit=()=>{const r=c.getBoundingClientRect(),d=window.devicePixelRatio||1;c.width=r.width*d;c.height=r.height*d;x.scale(d,d);x.lineWidth=2;x.lineCap="round";x.strokeStyle="#1B3A8A"};fit();
const at=v=>{const r=c.getBoundingClientRect();return[v.clientX-r.left,v.clientY-r.top]};
c.addEventListener("pointerdown",v=>{down=true;c.setPointerCapture(v.pointerId);x.beginPath();x.moveTo(...at(v))});
c.addEventListener("pointermove",v=>{if(!down)return;x.lineTo(...at(v));x.stroke();drawn=true});
c.addEventListener("pointerup",()=>{down=false});c.addEventListener("pointercancel",()=>{down=false});
document.getElementById("pad-clear").addEventListener("click",()=>{x.clearRect(0,0,c.width,c.height);drawn=false});
document.getElementById("sign-form").addEventListener("submit",()=>{f.value=drawn?c.toDataURL("image/png"):""});})();`;

export interface SignViewInput {
  doc: DocumentRow;
  row: DocRouteSummaryRow;
  token: string;
  bodyHtml: string;
  facts: SignerFacts;
  message: string;
  declineMessage: string;
}

function signPanel({ doc, row, token, message }: SignViewInput): string {
  const fingerprint = shortHash(doc.original_sha256 ?? "");
  return `<aside class="signpanel"><h3>Sign as ${e(row.name || row.email)}</h3>
<p class="muted" style="font-size:.8125rem;margin:4px 0 16px">Read the whole document before you sign.</p>${message}
<form id="sign-form" method="post" action="/s/${token}/sign">
<label class="dlg-field">Type your full name<input id="sig-name" name="typedName" autocomplete="name" maxlength="120" required placeholder="${e(row.name)}"></label>
<div class="typed" id="sig-typed" aria-hidden="true"></div>
<div class="dlg-field"><span>Or draw it <span class="faint" style="font-size:.75rem">Optional</span></span><canvas class="pad" id="pad" aria-label="Signature drawing area"></canvas>
<button class="btn quiet" type="button" id="pad-clear" style="justify-self:start;height:24px;font-size:.75rem">Clear</button></div>
<input type="hidden" id="sig" name="signatureImage">
<label class="check"><input type="checkbox" id="sig-consent" name="consent" value="1" required> I agree to sign electronically and that my typed name is my signature.</label>
<button class="btn primary lg" id="sig-go" type="submit" style="margin-top:6px">Sign</button>
</form>
<a class="btn quiet" href="#decline" style="width:100%;justify-content:center;margin-top:8px">Decline to sign</a>
<p class="hash" style="margin-top:14px">We record your name, email, IP address, the time and this document's fingerprint: ${e(fingerprint)}</p></aside>`;
}

/** The mock's "Decline to sign?" sheet. It opens on :target, so it needs no script. */
function declineSheet({ token, facts, declineMessage }: SignViewInput): string {
  return `<div class="sheet-wrap" id="decline" role="dialog" aria-modal="true" aria-labelledby="decline-title"><form class="sheet" method="post" action="/s/${token}/decline">
<h2 id="decline-title">Decline to sign?</h2><p class="sub">${e(askerPhrase(facts))} will see your reason. Nothing is signed.</p>${declineMessage}
<label class="dlg-field">Reason<textarea name="reason" rows="3" maxlength="1000" required placeholder="For example: clause 3 needs our legal team's review"></textarea></label>
<div class="dlg-actions"><a class="btn" href="#">Cancel</a><button class="btn danger" type="submit">Decline</button></div></form></div>`;
}

export function signView(input: SignViewInput): string {
  return `<div class="signwrap">${paperHtml(input.bodyHtml, input.facts)}${signPanel(input)}</div>${declineSheet(input)}`;
}
