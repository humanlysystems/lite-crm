import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { documentView } from "../documents/flow";
import { DOCUMENT_CSS, MAX_SIGNATURE_IMAGE_LENGTH } from "../documents/render";
import { renderMarkdown } from "../legal/markdown";
import { decline, hasSession, requestCode, sign, type SignerContext, signerForToken, verifyCode } from "../documents/signer";
import { escapeHtml as e } from "../invoices/render";
import { readFormCapped } from "../lib/body";
import { randomToken } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { clientIp } from "../lib/rate-limit";
import type { AppEnv } from "../types";

// The signer's pages at /s/:token and the public /verify page (design §8). Worker-rendered HTML and plain
// forms (POST, then 303 back), no app bundle and no session of ours. The only script is the optional signature
// pad and the /verify file hasher, both allowed by a per-response nonce.

/** The token is a hex HMAC (src/documents/emails.ts). Anything else is a 404 before D1 is touched. */
const TOKEN = "/:token{[a-f0-9]{64}}";
const GONE = "This link doesn't work. Ask the sender for a new one.";
const SESSION_COOKIE = "sign_session";

/** Fixed messages the pages show after a redirect. Only the key travels in the URL. */
const MESSAGES: Record<string, string> = {
  sent: "We emailed you a code. It works for 10 minutes.",
  code_recently_sent: "We sent a code less than a minute ago. Check your inbox, or ask again in a minute.",
  wrong_code: "That code isn't right. Check the latest email and try again.",
  code_expired: "That code has expired or been tried too many times. Ask for a new one.",
  code_needed: "Enter the code we emailed you first.",
  too_many_codes: "Too many wrong codes. Ask the sender to send the document again.",
  name_needed: "Type your full name to sign.",
  consent_needed: "Tick the box to agree to sign electronically.",
  bad_signature: "The drawn signature couldn't be read. Clear it and draw again, or leave it empty.",
  reason_needed: "Say why you're declining, so the sender knows what to change.",
  limited: "Too many tries. Wait a minute and try again.",
};

function headers(nonce: string) {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'self'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff",
    // same-origin, not no-referrer: with no-referrer Chrome sends "Origin: null" on our own form posts, and
    // sameOrigin() below needs the real origin. Nothing leaves for other sites either way.
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
  };
}

const PAGE_CSS = `.panel{max-width:760px;margin:0 auto;padding:24px 52px 48px;font:14px/1.55 "IBM Plex Sans",system-ui,sans-serif;color:#0E1726}
.panel h2{font-size:16px;font-weight:600;margin:0 0 8px}.panel p{margin:0 0 12px}
.box{border:1px solid #E3E6EB;border-radius:10px;padding:18px 20px;margin:16px 0;background:#FAFBFC}
label{display:block;font-weight:500;margin:12px 0 4px}input[type=text],input[inputmode],textarea{width:100%;font:inherit;padding:8px 10px;border:1px solid #CDD2DA;border-radius:8px;background:#fff}
.check{display:flex;gap:8px;align-items:flex-start;font-weight:400}.check input{margin-top:4px}
button{font:inherit;font-weight:500;height:36px;padding:0 16px;border-radius:8px;border:1px solid #CDD2DA;background:#fff;color:#0E1726;cursor:pointer}
button.primary{background:#2F86FF;border-color:#2F86FF;color:#fff}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px}
.msg{padding:10px 12px;border-radius:8px;background:#EEF5FF;color:#123}.msg.err{background:#FDECEC;color:#7A1C1C}
canvas{display:block;width:100%;max-width:420px;height:140px;border:1px dashed #CDD2DA;border-radius:8px;background:#fff;touch-action:none}
details summary{cursor:pointer;color:#5B6577}.hash{font-family:ui-monospace,Menlo,monospace;font-size:12px;word-break:break-all}
@media (max-width:600px){.panel,.doc{padding-left:20px;padding-right:20px}}`;

function page(title: string, nonce: string, inner: string, script = ""): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title>
<style>${DOCUMENT_CSS}${PAGE_CSS}</style></head><body>${inner}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(html, { headers: headers(nonce) });
}

/** "j***@example.com": enough to recognise your own address, not enough to harvest one. */
const maskEmail = (email: string) => email.replace(/^(.)[^@]*(@.*)$/, "$1***$2");

const messageBlock = (key: string | undefined, kind: "ok" | "err") => (key && MESSAGES[key] ? `<p class="msg${kind === "err" ? " err" : ""}" role="${kind === "err" ? "alert" : "status"}">${e(MESSAGES[key]!)}</p>` : "");

/** The signature pad: draws with pointer events and writes a PNG data URL into the hidden field on submit. */
const PAD_SCRIPT = `(()=>{const c=document.getElementById("pad"),f=document.getElementById("sig"),x=c.getContext("2d");let drawn=false,down=false;
const fit=()=>{const r=c.getBoundingClientRect();c.width=r.width*2;c.height=r.height*2;x.scale(2,2);x.lineWidth=2;x.lineCap="round";x.strokeStyle="#0E1726"};fit();
const at=v=>{const r=c.getBoundingClientRect();return[v.clientX-r.left,v.clientY-r.top]};
c.addEventListener("pointerdown",v=>{down=true;c.setPointerCapture(v.pointerId);x.beginPath();x.moveTo(...at(v))});
c.addEventListener("pointermove",v=>{if(!down)return;x.lineTo(...at(v));x.stroke();drawn=true});
c.addEventListener("pointerup",()=>{down=false});
document.getElementById("clear").addEventListener("click",()=>{x.clearRect(0,0,c.width,c.height);drawn=false});
document.getElementById("sign-form").addEventListener("submit",()=>{f.value=drawn?c.toDataURL("image/png"):""});})();`;

function codePage(ctx: SignerContext, token: string, nonce: string, msg: string | undefined): Response {
  const err = msg && msg !== "sent";
  return page(
    ctx.doc.title,
    nonce,
    `<main class="panel"><h2>${e(ctx.doc.title)}</h2>
<p>To read and sign this document, enter the code we email to ${e(maskEmail(ctx.row.email))}. A forwarded link alone can't open it.</p>
${messageBlock(msg, err ? "err" : "ok")}
<form method="post" action="/s/${token}/code" class="row"><button type="submit"${msg === "sent" ? "" : ' class="primary"'}>Email me a code</button></form>
<form method="post" action="/s/${token}/verify" class="box"><label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required>
<div class="row"><button class="primary" type="submit">Open the document</button></div></form></main>`,
  );
}

async function signPage(c: Context<AppEnv>, ctx: SignerContext, token: string, nonce: string, msg: string | undefined): Promise<Response> {
  const view = await documentView(c.env, ctx.doc);
  return page(
    ctx.doc.title,
    nonce,
    `<main class="doc"><header class="doc-head"><h1>${e(view.title)}</h1><div class="from">${e(view.companyName)}${view.typeLabel ? `<br>${e(view.typeLabel)}` : ""}</div></header>
<article class="body">${renderMarkdown(view.bodyMarkdown)}</article></main>
<section class="panel"><p class="muted">Document SHA-256: <span class="hash">${e(ctx.doc.original_sha256 ?? "")}</span></p>
${messageBlock(msg, "err")}
<form id="sign-form" method="post" action="/s/${token}/sign" class="box"><h2>Sign</h2>
<label for="name">Your full name</label><input type="text" id="name" name="typedName" autocomplete="name" maxlength="120" required value="${e(ctx.row.name)}">
<label>Draw your signature (optional)</label><canvas id="pad" aria-label="Signature pad"></canvas><input type="hidden" id="sig" name="signatureImage">
<div class="row"><button type="button" id="clear">Clear drawing</button></div>
<label class="check"><input type="checkbox" name="consent" value="1" required> I agree to sign this document electronically, and that my typed name is my signature.</label>
<div class="row"><button class="primary" type="submit">Sign</button></div></form>
<details><summary>Decline to sign</summary><form method="post" action="/s/${token}/decline" class="box"><label for="reason">Why are you declining?</label>
<textarea id="reason" name="reason" rows="3" maxlength="1000" required></textarea><div class="row"><button type="submit">Decline</button></div></form></details>
<p class="muted">This is a simple electronic signature. Each step is recorded with the time, your IP address and browser, and the document's hash.</p></section>`,
    PAD_SCRIPT,
  );
}

async function withSigner(c: Context<AppEnv>): Promise<SignerContext | Response> {
  const { success } = await c.env.INTAKE_LIMITER.limit({ key: `sign:${clientIp(c)}` });
  if (!success) return c.text("Too many requests. Try again in a minute.", 429);
  const ctx = await signerForToken(c.env, c.req.param("token")!);
  return ctx ?? c.text(GONE, 404, { "X-Robots-Tag": "noindex" });
}

/** Form posts must come from our own pages. The session cookie is SameSite=Strict too; this covers the code form. */
function sameOrigin(c: Context<AppEnv>): boolean {
  const origin = c.req.header("Origin");
  return !origin || origin === new URL(c.env.APP_ORIGIN).origin || origin === new URL(c.req.url).origin;
}

const facts = (c: Context<AppEnv>) => ({ ip: clientIp(c), userAgent: c.req.header("User-Agent") ?? "" });
const back = (c: Context<AppEnv>, token: string, msg?: string) => c.redirect(`/s/${token}${msg ? `?m=${encodeURIComponent(msg)}` : ""}`, 303);

/** Code, verify, decline and /verify forms carry a few short fields. */
const SMALL_FORM_BYTES = 16 * 1024;
/**
 * The sign form also carries the drawn signature as a data URL of up to MAX_SIGNATURE_IMAGE_LENGTH characters;
 * urlencoding turns base64's "+", "/" and "=" into 3 bytes each, so allow 3 bytes per character.
 */
const SIGN_FORM_BYTES = MAX_SIGNATURE_IMAGE_LENGTH * 3 + SMALL_FORM_BYTES;

/** Runs a signer action; a known failure comes back to the page as its message key. */
async function act(
  c: Context<AppEnv>,
  run: (ctx: SignerContext, form: Record<string, string>) => Promise<string | undefined>,
  maxFormBytes = SMALL_FORM_BYTES,
): Promise<Response> {
  const token = c.req.param("token")!;
  if (!sameOrigin(c)) return c.text("Forbidden.", 403);
  const ctx = await withSigner(c);
  if (ctx instanceof Response) return ctx.status === 429 ? back(c, token, "limited") : ctx;
  const form = await readFormCapped(c.req.raw, maxFormBytes);
  try {
    return back(c, token, await run(ctx, form));
  } catch (error) {
    if (error instanceof AppError) return back(c, token, MESSAGES[error.code] ? error.code : undefined);
    throw error;
  }
}

export const signingRoutes = new Hono<AppEnv>()
  .get(TOKEN, async (c) => {
    const ctx = await withSigner(c);
    if (ctx instanceof Response) return ctx;
    const token = c.req.param("token");
    const nonce = randomToken(16);
    if (ctx.blocked) return page(ctx.doc.title, nonce, `<main class="panel"><h2>${e(ctx.doc.title)}</h2><p>${e(ctx.blocked)}</p></main>`);
    const msg = c.req.query("m");
    if (!(await hasSession(c.env, ctx, getCookie(c, SESSION_COOKIE)))) return codePage(ctx, token, nonce, msg);
    return signPage(c, ctx, token, nonce, msg);
  })
  .post(`${TOKEN}/code`, (c) =>
    act(c, async (ctx) => {
      await requestCode(c.env, ctx, facts(c));
      return "sent";
    }),
  )
  .post(`${TOKEN}/verify`, (c) =>
    act(c, async (ctx, form) => {
      const session = await verifyCode(c.env, ctx, form.code ?? "", facts(c));
      const secure = new URL(c.env.APP_ORIGIN).protocol === "https:";
      setCookie(c, SESSION_COOKIE, session, { path: `/s/${c.req.param("token")}`, httpOnly: true, secure, sameSite: "Strict", maxAge: 3600 });
      return undefined;
    }),
  )
  .post(`${TOKEN}/sign`, (c) =>
    act(c, async (ctx, form) => {
      await sign(c.env, ctx, getCookie(c, SESSION_COOKIE), { typedName: form.typedName ?? "", consent: form.consent === "1", signatureImage: form.signatureImage ?? "" }, facts(c));
      return undefined;
    }, SIGN_FORM_BYTES),
  )
  .post(`${TOKEN}/decline`, (c) =>
    act(c, async (ctx, form) => {
      await decline(c.env, ctx, getCookie(c, SESSION_COOKIE), form.reason ?? "", facts(c));
      return undefined;
    }),
  );

// --- /verify ----------------------------------------------------------------------------------------------

/** Hashes the chosen file in the browser (only the hash is sent), then submits the form. */
const HASH_SCRIPT = `document.getElementById("file").addEventListener("change",async v=>{const f=v.target.files[0];if(!f)return;
const d=await crypto.subtle.digest("SHA-256",await f.arrayBuffer());document.getElementById("hash").value=[...new Uint8Array(d)].map(b=>b.toString(16).padStart(2,"0")).join("");
document.getElementById("verify-form").submit()});`;

function verifyPage(nonce: string, result: string): Response {
  return page(
    "Verify a signed document",
    nonce,
    `<main class="panel"><h2>Verify a signed document</h2>
<p>Choose a PDF, or paste its SHA-256. The file never leaves your device: only its hash is checked.</p>${result}
<form id="verify-form" method="post" action="/verify" class="box"><label for="file">PDF</label><input type="file" id="file" accept="application/pdf">
<label for="hash">SHA-256</label><input type="text" id="hash" name="hash" maxlength="64" pattern="[A-Fa-f0-9]{64}" required autocomplete="off" spellcheck="false">
<div class="row"><button class="primary" type="submit">Check</button></div></form></main>`,
    HASH_SCRIPT,
  );
}

export const verifyRoutes = new Hono<AppEnv>()
  .get("/", () => verifyPage(randomToken(16), ""))
  .post("/", async (c) => {
    const nonce = randomToken(16);
    if (!sameOrigin(c)) return c.text("Forbidden.", 403);
    const { success } = await c.env.INTAKE_LIMITER.limit({ key: `verify:${clientIp(c)}` });
    if (!success) return verifyPage(nonce, `<p class="msg err" role="alert">${e(MESSAGES.limited!)}</p>`);
    const hash = String((await readFormCapped(c.req.raw, SMALL_FORM_BYTES)).hash ?? "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return verifyPage(nonce, `<p class="msg err" role="alert">That isn't a SHA-256 hash: it has 64 letters a–f and digits.</p>`);
    // Only completed documents answer, by their signed final or their original. Nothing else is revealed.
    const match = await c.env.DB.prepare(
      "SELECT title, completed_at, final_sha256 = ? AS is_final FROM documents WHERE status = 'completed' AND (final_sha256 = ? OR original_sha256 = ?) LIMIT 1",
    )
      .bind(hash, hash, hash)
      .first<{ title: string; completed_at: string; is_final: number }>();
    const result = match
      ? `<p class="msg" role="status"><b>Matched.</b> This is the ${match.is_final ? "signed final PDF" : "original, as sent for signing,"} of “${e(match.title)}”, completed ${e(match.completed_at.slice(0, 10))}.</p>`
      : `<p class="msg err" role="status"><b>Not matched.</b> No completed document has this hash. A PDF that was changed in any way won't match.</p>`;
    return verifyPage(nonce, result);
  });
