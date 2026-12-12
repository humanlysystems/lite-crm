import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { issueSignInToken, loginTokenEmail, redeemLoginToken, voidUnsentSignInToken } from "../auth/login-tokens";
import { mustUsePasskey } from "../auth/passkey-policy";
import { requireUser } from "../auth/require-user";
import { getSessionLimits } from "../auth/session-limits";
import {
  clearSessionCookie,
  createSession,
  readSession,
  readSessionCookie,
  revokeAllSessionsStatement,
  revokeSessionStatement,
  setSessionCookie,
} from "../auth/sessions";
import { sha256Hex } from "../lib/crypto";
import { passkeyHint } from "../auth/sign-in-hint";
import { BotCheckedEmailBody, appHostnames, verifyTurnstile } from "../auth/turnstile";
import { findActiveUserByEmail, findActiveUserById } from "../auth/users-repo";
import { assertEnabledCurrency, getCurrencies } from "../crm/currencies";
import { sendUsePasskeyEmail } from "../email/passkey-policy-email";
import { sendSignInEmail } from "../email/sign-in-email";
import { AppError } from "../lib/errors";
import { clientIp, enforceLimit } from "../lib/rate-limit";
import { parseJson } from "../lib/validate";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import type { AppEnv } from "../types";

const TokenBody = z.object({ token: z.string().min(20).max(100) });

export const authRoutes = new Hono<AppEnv>()
  .post("/start", async (c) => {
    const { email, turnstileToken } = await parseJson(c, BotCheckedEmailBody);
    await enforceLimit(c.env.AUTH_LIMITER, `start:ip:${clientIp(c)}`);
    await enforceLimit(c.env.AUTH_LIMITER, `start:email:${email.toLowerCase()}`);
    // After the limits: they are cheaper and stop floods before any outbound call.
    await verifyTurnstile(c.env.TURNSTILE_SECRET, turnstileToken, clientIp(c), appHostnames(c.env));
    return c.json({ passkey: await passkeyHint(c.env.DB, c.env.AUTH_SECRET, email) });
  })

  .post("/link", async (c) => {
    const { email, turnstileToken } = await parseJson(c, BotCheckedEmailBody);
    await enforceLimit(c.env.AUTH_LIMITER, `link:ip:${clientIp(c)}`);
    await enforceLimit(c.env.AUTH_LIMITER, `link:email:${email.toLowerCase()}`);
    await verifyTurnstile(c.env.TURNSTILE_SECRET, turnstileToken, clientIp(c), appHostnames(c.env));
    const user = await findActiveUserByEmail(c.env.DB, email);
    if (user) {
      // Under the passkey requirement, someone with a passkey gets "use your passkey" instead of a link. All of
      // it runs after the response (as does the send), so neither the answer nor its timing shows whether an
      // address has an account or a passkey.
      const sending = (async () => {
        if (await mustUsePasskey(c.env.DB, user)) return sendUsePasskeyEmail(c.env, user.email);
        // A link sent in the last 15 minutes that hasn't been used yet: nothing new is sent (issueSignInToken).
        const rawToken = await issueSignInToken(c.env.DB, user.id);
        if (!rawToken) return;
        try {
          await sendSignInEmail(c.env, { to: user.email, rawToken, purpose: "sign_in" });
        } catch (err) {
          // A link that never arrived must not hold back the next request.
          await voidUnsentSignInToken(c.env.DB, rawToken);
          throw err;
        }
      })().catch((err: unknown) => {
        // Same answer either way, so the response never reveals whether the address exists.
        console.error(JSON.stringify({ level: "error", requestId: c.get("requestId"), message: "sign-in email failed", cause: String(err) }));
      });
      c.executionCtx.waitUntil(sending);
    }
    return c.json({ sent: true }, 202);
  })

  // The landing page's account line (web/src/screens/LinkLanding.tsx). A token is 256 random bits, and this answers
  // only for a live one. Its own key, not redeem's: every link sign-in calls both, and sharing one key halved how many
  // people behind one address could sign in per minute.
  .post("/link-account", async (c) => {
    const { token } = await parseJson(c, TokenBody);
    await enforceLimit(c.env.AUTH_LIMITER, `link-account:ip:${clientIp(c)}`);
    const email = await loginTokenEmail(c.env.DB, token);
    if (!email) throw new AppError(400, "link_invalid", "This sign-in link has expired or was already used. Request a new one.");
    return c.json({ email });
  })

  .post("/redeem", async (c) => {
    const { token } = await parseJson(c, TokenBody);
    await enforceLimit(c.env.AUTH_LIMITER, `redeem:ip:${clientIp(c)}`);
    const userId = await redeemLoginToken(c.env.DB, token);
    const user = userId ? await findActiveUserById(c.env.DB, userId) : null;
    if (!user) {
      throw new AppError(400, "link_invalid", "This sign-in link has expired or was already used. Request a new one.");
    }
    // Checked again here: the link may predate the requirement being turned on, or a passkey added since.
    if (await mustUsePasskey(c.env.DB, user)) {
      throw new AppError(403, "passkey_sign_in_required", "Your account signs in with a passkey. Go to Sign in and choose your passkey.");
    }
    const raw = await createSession(c.env.DB, user.id, "link");
    if (!raw) throw new AppError(400, "link_invalid", "This sign-in link has expired or was already used. Request a new one.");
    await auditStatement(c.env.DB, { actorId: user.id, action: "auth.sign_in", objectType: "user", objectId: user.id, detail: { method: "link" } }).run();
    setSessionCookie(c, raw);
    return c.json({ user });
  })

  // Not behind requireUser: an expired or revoked session must still get its cookie cleared, or the browser
  // keeps sending a dead cookie. Revoking by hash is a no-op when the cookie maps to no session.
  .post("/logout", async (c) => {
    const raw = readSessionCookie(c);
    if (raw) await revokeSessionStatement(c.env.DB, await sha256Hex(raw)).run();
    clearSessionCookie(c);
    return c.body(null, 204);
  })

  // The idle-screen probe (web/src/App.tsx): says whether the session is still live without renewing it, so an
  // open tab nobody touches can't keep the session past its idle limit. 204 live, 401 not.
  .get("/session", async (c) => {
    const raw = readSessionCookie(c);
    const live = raw ? await readSession(c.env.DB, raw, { touch: false }) : null;
    if (!live) throw new AppError(401, "signed_out", "Sign in to continue.");
    return c.body(null, 204);
  })

  .post("/logout-all", requireUser, async (c) => {
    const user = c.get("user");
    await c.env.DB.batch([
      revokeAllSessionsStatement(c.env.DB, user.id),
      auditStatement(c.env.DB, { actorId: user.id, action: "auth.sign_out_everywhere", objectType: "user", objectId: user.id }),
    ]);
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

const ViewCurrencyBody = z.object({ currency: z.string().regex(/^[A-Z]{3}$/).nullable(), userId: z.string().optional() });

/**
 * A profile write names whose it is: one queued before signing out (in another tab) and in again as someone else
 * must not change the new person's profile. Optional, so a page loaded before this check still saves.
 */
function assertWriteIsForSignedInUser(c: Context<AppEnv>, userId: string | undefined) {
  if (userId !== undefined && userId !== c.get("user").id) {
    throw new AppError(409, "signed_in_as_someone_else", "You signed in as someone else. Reload the page.");
  }
}

export const meRoutes = new Hono<AppEnv>()
  .get("/", requireUser, async (c) => {
    const user = c.get("user");
    const [name, currencies, limits, own] = await Promise.all([
      getSetting(c.env.DB, COMPANY_NAME_KEY),
      getCurrencies(c.env.DB),
      getSessionLimits(c.env.DB),
      c.env.DB.prepare("SELECT view_currency, notify_email, can_approve_invoices, can_approve_documents, can_apply_seal FROM users WHERE id = ?")
        .bind(user.id)
        .first<{ view_currency: string | null; notify_email: number; can_approve_invoices: number; can_approve_documents: number; can_apply_seal: number }>(),
    ]);
    // A view currency the Admin has since turned off falls back to the organisation default.
    const viewCurrency = own?.view_currency && currencies.enabled.includes(own.view_currency) ? own.view_currency : currencies.default;
    const permissions = {
      approveInvoices: own?.can_approve_invoices === 1,
      approveDocuments: own?.can_approve_documents === 1,
      applySeal: own?.can_apply_seal === 1,
    };
    return c.json({
      user,
      company: { name },
      currencies,
      viewCurrency,
      ownViewCurrency: own?.view_currency ?? null,
      notifyEmail: own?.notify_email !== 0,
      permissions,
      mustAddPasskey: c.get("mustAddPasskey"),
      // The app hides an idle screen after this long (web/src/App.tsx).
      sessionIdleMinutes: limits.idleMinutes,
    });
  })

  // null = follow the organisation default.
  .put("/view-currency", requireUser, async (c) => {
    const { currency, userId } = await parseJson(c, ViewCurrencyBody);
    assertWriteIsForSignedInUser(c, userId);
    if (currency) await assertEnabledCurrency(c.env.DB, currency);
    await c.env.DB.prepare("UPDATE users SET view_currency = ? WHERE id = ?").bind(currency, c.get("user").id).run();
    return c.json({ ownViewCurrency: currency });
  })

  /** Your profile › Name (the approved Settings mock): each person names themselves; the email stays as invited. */
  .put("/name", requireUser, async (c) => {
    const { name, userId } = await parseJson(c, z.object({ name: z.string().trim().min(1).max(120), userId: z.string().optional() }));
    assertWriteIsForSignedInUser(c, userId);
    const user = c.get("user");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE users SET name = ?, updated_at = ? WHERE id = ?").bind(name, new Date().toISOString(), user.id),
      auditStatement(c.env.DB, { actorId: user.id, action: "user.renamed", objectType: "user", objectId: user.id }),
    ]);
    return c.json({ name });
  })

  /** "Email me about new leads and due tasks" (design §5). Each person's own choice, on by default. */
  .put("/notify-email", requireUser, async (c) => {
    const { on, userId } = await parseJson(c, z.object({ on: z.boolean(), userId: z.string().optional() }));
    assertWriteIsForSignedInUser(c, userId);
    await c.env.DB.prepare("UPDATE users SET notify_email = ? WHERE id = ?").bind(on ? 1 : 0, c.get("user").id).run();
    return c.json({ notifyEmail: on });
  });
