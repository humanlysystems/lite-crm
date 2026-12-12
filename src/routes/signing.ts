import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { documentView } from "../documents/flow";
import { DOCUMENT_CSS, MAX_SIGNATURE_IMAGE_LENGTH, paperBodyHtml } from "../documents/render";
import { loadDocRouteSummary, profileForDocument, signerJobTitles } from "../documents/repo";
import { codeDueOnOpen, decline, hasSession, requestCode, sign, type SignerContext, signerForToken, verifyCode } from "../documents/signer";
import { dataUrl } from "../invoices/images";
import { escapeHtml as e } from "../invoices/render";
import { readFormCapped } from "../lib/body";
import { randomToken } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { clientIp } from "../lib/rate-limit";
import { openRows } from "../routing/engine";
import { getTimeZone } from "../settings-repo";
import type { AppEnv } from "../types";
import {
  CODE_SCRIPT,
  SIGN_PAGE_CSS,
  SIGN_SCRIPT,
  type SignerFacts,
  actedView,
  codeGate,
  declinedPanel,
  gate,
  messageHtml,
  signShell,
  signView,
  signedPanel,
  stepLabel,
} from "./signing-pages";

// The signer's pages at /s/:token and the public /verify page (design §8). Worker-rendered HTML and plain
// forms (POST, then 303 back), no app bundle and no session of ours. Scripts (digit boxes, the signature pad,
// the /verify file hasher) are allowed by a per-response nonce. The signer pages' markup is in signing-pages.ts.

/** The token is a hex HMAC (src/documents/emails.ts). Anything else is a 404 before D1 is touched. */
const TOKEN = "/:token{[a-f0-9]{64}}";
const GONE = "This link doesn't work. Ask the sender for a new one.";
const SESSION_COOKIE = "sign_session";

/** Fixed messages the pages show after a redirect. Only the key travels in the URL. */
const MESSAGES: Record<string, string> = {
  sent: "We emailed you a code. It works for 10 minutes.",
  resent: "We sent a new code. It works for 10 minutes.",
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

/** Keys that confirm rather than warn. "sent" shows nothing: the gate's own text says a code was sent. */
const STATUS_KEYS = new Set(["resent"]);
const SILENT_KEYS = new Set(["sent"]);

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

/** The /verify page keeps its own plain look; only the signer's pages follow the app mock. */
const PAGE_CSS = `.panel{max-width:760px;margin:0 auto;padding:24px 52px 48px;font:14px/1.55 "IBM Plex Sans",system-ui,sans-serif;color:#0E1726}
.panel h2{font-size:16px;font-weight:600;margin:0 0 8px}.panel p{margin:0 0 12px}
.box{border:1px solid #E3E6EB;border-radius:10px;padding:18px 20px;margin:16px 0;background:#FAFBFC}
label{display:block;font-weight:500;margin:12px 0 4px}input[type=text],input[inputmode],textarea{width:100%;font:inherit;padding:8px 10px;border:1px solid #CDD2DA;border-radius:8px;background:#fff}
button{font:inherit;font-weight:500;height:36px;padding:0 16px;border-radius:8px;border:1px solid #CDD2DA;background:#fff;color:#0E1726;cursor:pointer}
button.primary{background:#096BE2;border-color:#096BE2;color:#fff}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px}
.msg{padding:10px 12px;border-radius:8px;background:#EEF5FF;color:#123}.msg.err{background:#FDECEC;color:#7A1C1C}
@media (max-width:600px){.panel{padding-left:20px;padding-right:20px}}`;

function page(title: string, nonce: string, inner: string, script = ""): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title>
<style>${DOCUMENT_CSS}${PAGE_CSS}</style></head><body>${inner}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(html, { headers: headers(nonce) });
}

/** A signer page: the app's look (fonts, tokens, mock pieces), no app bundle. */
function signerPage(title: string, nonce: string, inner: string, script = ""): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title>
<style>${SIGN_PAGE_CSS}</style></head><body>${inner}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(html, { headers: headers(nonce) });
}

/**
 * "j***@example.com": enough to recognise your own address, not enough to harvest one.
 * Mock departure: the mock prints the full address; the owner chose to keep it masked, since anyone holding a
 * forwarded link would otherwise learn it.
 */
const maskEmail = (email: string) => email.replace(/^(.)[^@]*(@.*)$/, "$1***$2");

function messageFor(key: string | undefined): string {
  if (!key || !MESSAGES[key] || SILENT_KEYS.has(key)) return "";
  return messageHtml(MESSAGES[key], STATUS_KEYS.has(key) ? "ok" : "err");
}

/** Only image types the upload accepts become a data URL; anything else is left out. */
const ICON_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

async function businessIcon(env: Env, iconKey: string | null): Promise<string | null> {
  const object = iconKey ? await env.FILES.get(iconKey) : null;
  const type = object?.httpMetadata?.contentType ?? "image/png";
  return object && ICON_TYPES.has(type) ? dataUrl(type, await object.arrayBuffer()) : null;
}

/** Who is asking and where the route stands, for the bar and the copy on every signer page. */
async function signerFacts(env: Env, ctx: SignerContext): Promise<SignerFacts> {
  const [view, profile, sender, route, timeZone] = await Promise.all([
    documentView(env, ctx.doc),
    profileForDocument(env.DB, ctx.doc),
    ctx.doc.sender_id ? env.DB.prepare("SELECT name, email FROM users WHERE id = ?").bind(ctx.doc.sender_id).first<{ name: string; email: string }>() : null,
    // An earlier round's link sees none of the current round (SignerContext.earlierRound).
    ctx.earlierRound ? [] : loadDocRouteSummary(env.DB, ctx.doc.id),
    getTimeZone(env.DB),
  ]);
  return {
    companyName: view.companyName,
    senderName: sender ? sender.name || sender.email : null,
    iconDataUrl: await businessIcon(env, profile.iconKey),
    route,
    timeZone,
    jobTitles: await signerJobTitles(env.DB, route.filter((r) => r.role === "sign").map((r) => r.email)),
  };
}

/** Signed, declined, or a link that can't be used now: a short page in the gate's column. */
function finishedPage(ctx: SignerContext, facts: SignerFacts, nonce: string): Response {
  const step = stepLabel(facts.route, ctx.row);
  if (ctx.row.status === "signed" && !ctx.earlierRound) return signerPage(ctx.doc.title, nonce, signShell(facts, step, signedPanel(ctx.doc, ctx.row, facts, openRows(facts.route))));
  if (ctx.row.status === "declined") return signerPage(ctx.doc.title, nonce, signShell(facts, step, declinedPanel(facts)));
  return signerPage(ctx.doc.title, nonce, signShell(facts, step, gate(ctx.doc.title, `<p>${e(ctx.blocked ?? "")}</p>`)));
}

async function codePage(c: Context<AppEnv>, ctx: SignerContext, facts: SignerFacts, nonce: string, msg: string | undefined): Promise<Response> {
  // Only a fresh open sends a code by itself: after any redirect (sent, an error) the URL carries ?m=, so a
  // failed or refused send can never loop, and a reload while a code is live sends nothing.
  const autoSend = msg === undefined && (await codeDueOnOpen(c.env, ctx));
  const inner = codeGate(ctx.doc, maskEmail(ctx.row.email), c.req.param("token")!, facts, messageFor(msg), autoSend);
  return signerPage(ctx.doc.title, nonce, signShell(facts, stepLabel(facts.route, ctx.row), inner), CODE_SCRIPT);
}

function signPage(c: Context<AppEnv>, ctx: SignerContext, facts: SignerFacts, nonce: string, msg: string | undefined): Response {
  const inner = signView({
    doc: ctx.doc,
    row: ctx.row,
    token: c.req.param("token")!,
    bodyHtml: paperBodyHtml(ctx.doc.title, ctx.doc.body_markdown, null),
    facts,
    message: msg === "reason_needed" ? "" : messageFor(msg),
    declineMessage: msg === "reason_needed" ? messageFor(msg) : "",
  });
  return signerPage(ctx.doc.title, nonce, signShell(facts, stepLabel(facts.route, ctx.row), inner), SIGN_SCRIPT);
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

const requestFacts = (c: Context<AppEnv>) => ({ ip: clientIp(c), userAgent: c.req.header("User-Agent") ?? "" });

/** Back to the page with a message key. A failed decline reopens its sheet (#decline) so the reason can be fixed. */
const back = (c: Context<AppEnv>, token: string, msg?: string) =>
  c.redirect(`/s/${token}${msg ? `?m=${encodeURIComponent(msg)}` : ""}${msg === "reason_needed" ? "#decline" : ""}`, 303);

/** Code, verify, decline and /verify forms carry a few short fields. */
const SMALL_FORM_BYTES = 16 * 1024;
/**
 * The sign form also carries the drawn signature as a data URL of up to MAX_SIGNATURE_IMAGE_LENGTH characters;
 * urlencoding turns base64's "+", "/" and "=" into 3 bytes each, so allow 3 bytes per character.
 */
const SIGN_FORM_BYTES = MAX_SIGNATURE_IMAGE_LENGTH * 3 + SMALL_FORM_BYTES;

/**
 * The answer to a successful sign or decline: the paper beside the Signed or Declined panel (mock M:1646-1650,
 * 1667-1668). Rendered in this response rather than after a redirect because acting ends the code session, so
 * the link alone never shows the text again. Reloading re-posts, which fails as "not open" and lands on the
 * short Signed or Declined page.
 */
async function actedPage(c: Context<AppEnv>): Promise<Response> {
  const token = c.req.param("token")!;
  const ctx = await signerForToken(c.env, token);
  if (!ctx || (ctx.row.status !== "signed" && ctx.row.status !== "declined")) return back(c, token);
  const nonce = randomToken(16);
  const facts = await signerFacts(c.env, ctx);
  const inner = actedView(ctx.doc, ctx.row, facts, openRows(facts.route), paperBodyHtml(ctx.doc.title, ctx.doc.body_markdown, null));
  return signerPage(ctx.doc.title, nonce, signShell(facts, stepLabel(facts.route, ctx.row), inner));
}

/** Runs a signer action; a known failure comes back to the page as its message key. */
async function act(
  c: Context<AppEnv>,
  run: (ctx: SignerContext, form: Record<string, string>) => Promise<string | undefined>,
  maxFormBytes = SMALL_FORM_BYTES,
  onSuccess?: () => Promise<Response>,
): Promise<Response> {
  const token = c.req.param("token")!;
  if (!sameOrigin(c)) return c.text("Forbidden.", 403);
  const ctx = await withSigner(c);
  if (ctx instanceof Response) return ctx.status === 429 ? back(c, token, "limited") : ctx;
  const form = await readFormCapped(c.req.raw, maxFormBytes);
  try {
    const message = await run(ctx, form);
    return onSuccess && message === undefined ? await onSuccess() : back(c, token, message);
  } catch (error) {
    if (error instanceof AppError) return back(c, token, MESSAGES[error.code] ? error.code : undefined);
    throw error;
  }
}

/** The six digit boxes post d0…d5; a single `code` field (older pages, scripts) still works. */
const codeFromForm = (form: Record<string, string>) => form.code ?? Array.from({ length: 6 }, (_, i) => form[`d${i}`] ?? "").join("");

export const signingRoutes = new Hono<AppEnv>()
  .get(TOKEN, async (c) => {
    const ctx = await withSigner(c);
    if (ctx instanceof Response) return ctx;
    const nonce = randomToken(16);
    const facts = await signerFacts(c.env, ctx);
    if (ctx.blocked) return finishedPage(ctx, facts, nonce);
    const msg = c.req.query("m");
    if (!(await hasSession(c.env, ctx, getCookie(c, SESSION_COOKIE)))) return codePage(c, ctx, facts, nonce, msg);
    return signPage(c, ctx, facts, nonce, msg);
  })
  .post(`${TOKEN}/code`, (c) =>
    act(c, async (ctx, form) => {
      await requestCode(c.env, ctx, requestFacts(c));
      return form.resend === "1" ? "resent" : "sent";
    }),
  )
  .post(`${TOKEN}/verify`, (c) =>
    act(c, async (ctx, form) => {
      const session = await verifyCode(c.env, ctx, codeFromForm(form), requestFacts(c));
      const secure = new URL(c.env.APP_ORIGIN).protocol === "https:";
      setCookie(c, SESSION_COOKIE, session, { path: `/s/${c.req.param("token")}`, httpOnly: true, secure, sameSite: "Strict", maxAge: 3600 });
      return undefined;
    }),
  )
  .post(`${TOKEN}/sign`, (c) =>
    act(c, async (ctx, form) => {
      await sign(c.env, ctx, getCookie(c, SESSION_COOKIE), { typedName: form.typedName ?? "", consent: form.consent === "1", signatureImage: form.signatureImage ?? "" }, requestFacts(c));
      return undefined;
    }, SIGN_FORM_BYTES, () => actedPage(c)),
  )
  .post(`${TOKEN}/decline`, (c) =>
    act(c, async (ctx, form) => {
      await decline(c.env, ctx, getCookie(c, SESSION_COOKIE), form.reason ?? "", requestFacts(c));
      return undefined;
    }, SMALL_FORM_BYTES, () => actedPage(c)),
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
