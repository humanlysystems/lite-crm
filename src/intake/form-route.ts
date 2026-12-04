import { type Context, Hono } from "hono";
import { verifyTurnstile } from "../auth/turnstile";
import { readBodyCapped } from "../lib/body";
import { AppError } from "../lib/errors";
import { clientIp, enforceLimit } from "../lib/rate-limit";
import type { AppEnv } from "../types";
import { mapFields } from "./fields";
import { intakeLead } from "./pipeline";
import { type LiveForm, hostsOf, loadLiveForm } from "./repo";

export const MAX_INTAKE_BYTES = 32 * 1024;
/** Hidden field the embed script and the snippet add. People never fill it; bots that fill every field do. */
export const HONEYPOT_FIELD = "_hp";
/** Turnstile's default response field name, so a stock widget works without configuration. */
export const TURNSTILE_FIELD = "cf-turnstile-response";

const formUnavailable = () => new AppError(404, "not_found", "This form isn't available.");
const originRefused = () => new AppError(403, "origin", "This form can't be sent from this page.");

/**
 * Reads a body of at most MAX_INTAKE_BYTES as a flat record. Repeated keys (checkbox groups) become arrays;
 * uploaded files are dropped (intake doesn't take attachments).
 */
export async function readSubmission(request: Request): Promise<Record<string, unknown>> {
  // Streamed with a running count: a chunked body has no Content-Length, and these routes are public (forms) or
  // checked only after the body is read (hooks), so buffering first would let anyone fill the Worker's memory.
  const bytes = await readBodyCapped(request, MAX_INTAKE_BYTES).catch((error: unknown) => {
    throw error instanceof AppError && error.status === 413 ? tooLarge() : error;
  });
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  const text = new TextDecoder().decode(bytes);

  if (type.includes("application/json")) {
    const value: unknown = JSON.parse(text || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw badBody();
    return value as Record<string, unknown>;
  }
  let entries: Iterable<[string, string | File]>;
  if (type.includes("multipart/form-data")) {
    entries = await new Request("https://intake.invalid/", { method: "POST", headers: { "content-type": type }, body: bytes }).formData();
  } else {
    entries = new URLSearchParams(text);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (typeof value !== "string") continue;
    const existing = out[key];
    out[key] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
  }
  return out;
}

const tooLarge = () => new AppError(413, "too_large", "This submission is too large.");
const badBody = () => new AppError(400, "invalid_input", "Some fields are missing or not valid.");

function corsHeaders(origin: string): Record<string, string> {
  return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
}

/** True when the browser (the embed script's fetch) asked for JSON rather than a page. */
const wantsJson = (c: Context<AppEnv>) => (c.req.header("accept") ?? "").includes("application/json");

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function plainPage(title: string, body: string, status: number): Response {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><meta name="robots" content="noindex">
<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 20px;color:#1d2433">
<h1 style="font-size:1.4rem;margin:0 0 8px">${escapeHtml(title)}</h1><p style="margin:0;color:#5b6475">${escapeHtml(body)}</p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function successResponse(c: Context<AppEnv>, live: LiveForm, origin: string): Response {
  if (wantsJson(c)) return c.json({ ok: true }, 200, corsHeaders(origin));
  if (live.form.redirect_url) return c.redirect(live.form.redirect_url, 303);
  return plainPage("Thanks, we got it", "Someone will be in touch soon. You can close this page.", 200);
}

/** Errors on a public form: JSON for the embed script, a short page for a plain HTML form. Messages stay generic. */
function failureResponse(c: Context<AppEnv>, error: AppError, origin: string | null): Response {
  if (wantsJson(c)) {
    return c.json({ error: { code: error.code, message: error.message, requestId: c.get("requestId") } }, error.status, origin ? corsHeaders(origin) : {});
  }
  return plainPage("This didn't go through", error.message, error.status);
}

async function handleSubmission(c: Context<AppEnv>, live: LiveForm, origin: string): Promise<Response> {
  await enforceLimit(c.env.INTAKE_LIMITER, `form:${live.form.id}:${clientIp(c)}`);
  const submission = await readSubmission(c.req.raw).catch((e: unknown) => {
    throw e instanceof AppError ? e : badBody();
  });

  // A filled honeypot gets the same answer as a real submission and is dropped, so the bot learns nothing.
  if (String(submission[HONEYPOT_FIELD] ?? "") !== "") return successResponse(c, live, origin);

  if (live.site.turnstile === 1) {
    const token = String(submission[TURNSTILE_FIELD] ?? "");
    if (!token || token.length > 2048) {
      throw new AppError(400, "bot_check", "We couldn't confirm this came from a person. Reload the page and try again.");
    }
    // The widget runs on the customer's own pages, so the token must have been solved on one of the site's origins.
    await verifyTurnstile(c.env.TURNSTILE_SECRET, token, clientIp(c), live.allowedOrigins.map((origin) => new URL(origin).hostname));
  }
  delete submission[HONEYPOT_FIELD];
  delete submission[TURNSTILE_FIELD];

  const mapped = mapFields(submission, live.mapping);
  // A plain HTML form doesn't send its page; the Referer header (when the browser sends one) is that page.
  mapped.fields.landingPage ??= (c.req.header("referer") ?? "").slice(0, 1000) || undefined;
  await intakeLead(
    c.env,
    mapped,
    { site: live.site.name, form: live.form.name, defaultOwnerId: live.form.default_owner_id, ownHosts: hostsOf(live.allowedOrigins), ref: live.form.id },
    submission,
  );
  return successResponse(c, live, origin);
}

export const formRoutes = new Hono<AppEnv>()
  // Preflight: only the site's own origins may call. The embed script sends a simple request, so this is for
  // custom code that adds headers.
  .options("/:formId", async (c) => {
    const live = await loadLiveForm(c.env.DB, c.req.param("formId"));
    const origin = c.req.header("origin") ?? "";
    if (!live || !live.allowedOrigins.includes(origin)) return c.body(null, 403);
    return c.body(null, 204, {
      ...corsHeaders(origin),
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
    });
  })

  .post("/:formId", async (c) => {
    const origin = c.req.header("origin") ?? null;
    // Set once the origin is known to be one of the form's sites; only then may a response carry CORS headers.
    let allowedOrigin: string | null = null;
    try {
      const live = await loadLiveForm(c.env.DB, c.req.param("formId"));
      if (!live) throw formUnavailable();
      // No Origin → refused: browsers always send it on cross-site POSTs; servers use /v1/leads with a key.
      if (!origin || !live.allowedOrigins.includes(origin)) throw originRefused();
      allowedOrigin = origin;
      return await handleSubmission(c, live, origin);
    } catch (error) {
      if (error instanceof AppError) return failureResponse(c, error, allowedOrigin);
      throw error;
    }
  });
