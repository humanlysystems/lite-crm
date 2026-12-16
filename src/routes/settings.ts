import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import {
  REQUIRE_PASSKEY_ADMINS_KEY,
  REQUIRE_PASSKEY_EVERYONE_KEY,
  getPasskeyPolicy,
} from "../auth/passkey-policy";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import {
  IDLE_MINUTE_CHOICES,
  MAX_HOUR_CHOICES,
  SESSION_IDLE_MINUTES_KEY,
  SESSION_MAX_HOURS_KEY,
  getSessionLimits,
} from "../auth/session-limits";
import { requireRole, requireUser } from "../auth/require-user";
import { CURRENCIES_KEY, getCurrencies } from "../crm/currencies";
import { isCurrencyCode } from "../crm/money";
import { EMAIL_INTAKE_KEY, getEmailIntake } from "../intake/email-settings";
import { AppError } from "../lib/errors";
import { jsonCapForText, parseJson } from "../lib/validate";
import { OWN_RECORDS_KEY, RELATED_RECORDS_KEY, getRelatedRecords, ownerScope, visibleFilter } from "../crm/visibility";
import { LEGAL_TEXT_KEY } from "../legal/pages";
import { COMPANY_NAME_KEY, TIME_ZONE_KEY, getSetting, getTimeZone, isTimeZone, putSettingStatement } from "../settings-repo";
import type { AppEnv } from "../types";

const CompanyBody = z.object({ name: z.string().trim().min(1).max(120) });

const CurrenciesBody = z
  .object({
    enabled: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1).max(40),
    default: z.string().regex(/^[A-Z]{3}$/),
  })
  .refine((b) => b.enabled.includes(b.default), { message: "default must be enabled" })
  .refine((b) => new Set(b.enabled).size === b.enabled.length, { message: "no duplicates" });

const GeneralBody = z.object({
  timeZone: z.string().max(64).refine(isTimeZone, { message: "unknown time zone" }).optional(),
  ownRecordsOnly: z.boolean().optional(),
  relatedRecordsOfOthers: z.enum(["hidden", "visible"]).optional(),
});
const SignInBody = z.object({ requirePasskeyAdmins: z.boolean().optional(), requirePasskeyEveryone: z.boolean().optional() });

const oneOf = (choices: readonly number[]) => z.number().int().refine((n) => choices.includes(n), { message: `one of ${choices.join(", ")}` });
const SessionLimitsBody = z.object({ idleMinutes: oneOf(IDLE_MINUTE_CHOICES).optional(), maxHours: oneOf(MAX_HOUR_CHOICES).optional() });

const LegalBody = z.object({ privacy: z.string().max(20_000), terms: z.string().max(20_000) });
/** Two 20k-character texts can exceed the default 64 KB JSON cap. */
const LEGAL_JSON_BYTES = jsonCapForText(40_000);

const EmailIntakeBody = z.object({ addresses: z.array(z.email().max(254)).max(10) });

/**
 * Open deals per currency: shown in the pane, and what stops a currency from being turned off. A limited rep reading
 * it counts only the deals they can see; the Admin's check before turning one off counts every deal.
 */
async function openDealCounts(db: D1Database, scope: string | null = null): Promise<Record<string, number>> {
  const seen = visibleFilter(scope, "deals", "d");
  const { results } = await db
    .prepare(`SELECT d.currency, COUNT(*) AS n FROM deals d WHERE d.outcome = 'open' AND d.archived_at IS NULL${seen.sql} GROUP BY d.currency`)
    .bind(...seen.binds)
    .all<{ currency: string; n: number }>();
  return Object.fromEntries(results.map((r) => [r.currency, r.n]));
}

/** The passkey requirement, plus how many active people it covers who have no passkey yet (they'll be asked to add one). */
async function signInSettings(db: D1Database) {
  const policy = await getPasskeyPolicy(db);
  const row = await db
    .prepare(
      `SELECT SUM(role = 'admin') AS admins, COUNT(*) AS everyone FROM users u
        WHERE u.active = 1 AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)`,
    )
    .first<{ admins: number | null; everyone: number }>();
  return {
    requirePasskeyAdmins: policy.admins,
    requirePasskeyEveryone: policy.everyone,
    withoutPasskey: { admins: row?.admins ?? 0, everyone: row?.everyone ?? 0 },
  };
}

async function generalSettings(db: D1Database) {
  const [timeZone, ownRecords, relatedRecordsOfOthers] = await Promise.all([getTimeZone(db), getSetting(db, OWN_RECORDS_KEY), getRelatedRecords(db)]);
  return { timeZone, ownRecordsOnly: ownRecords === "1", relatedRecordsOfOthers };
}

export const settingsRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .put("/company", requireRole("admin"), async (c) => {
    const { name } = await parseJson(c, CompanyBody);
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, COMPANY_NAME_KEY, name, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: COMPANY_NAME_KEY, detail: { name } }),
    ]);
    return c.json({ company: { name } });
  })

  /** Workspace-wide choices besides currencies and stages (Settings → General). */
  .get("/general", requireRole("admin"), async (c) => {
    const [name, rest] = await Promise.all([getSetting(c.env.DB, COMPANY_NAME_KEY), generalSettings(c.env.DB)]);
    return c.json({ companyName: name ?? "", ...rest });
  })

  .put("/general", requireRole("admin"), async (c) => {
    const body = await parseJson(c, GeneralBody);
    const actor = c.get("user");
    const db = c.env.DB;
    const statements: D1PreparedStatement[] = [];
    if (body.timeZone !== undefined) statements.push(putSettingStatement(db, TIME_ZONE_KEY, body.timeZone, actor.id));
    if (body.ownRecordsOnly !== undefined) statements.push(putSettingStatement(db, OWN_RECORDS_KEY, body.ownRecordsOnly ? "1" : "0", actor.id));
    if (body.relatedRecordsOfOthers !== undefined) statements.push(putSettingStatement(db, RELATED_RECORDS_KEY, body.relatedRecordsOfOthers, actor.id));
    if (statements.length) {
      statements.push(auditStatement(db, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: "general", detail: body }));
      await db.batch(statements);
    }
    return c.json(await generalSettings(db));
  })

  /** Who must sign in with a passkey (passkey-policy.ts). */
  .get("/sign-in", requireRole("admin"), async (c) => c.json(await signInSettings(c.env.DB)))

  // A fresh sign-in, because switching the requirement off from a stolen session would reopen emailed links.
  .put("/sign-in", requireRole("admin"), requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, SignInBody);
    const actor = c.get("user");
    const db = c.env.DB;
    const statements: D1PreparedStatement[] = [];
    if (body.requirePasskeyAdmins !== undefined) statements.push(putSettingStatement(db, REQUIRE_PASSKEY_ADMINS_KEY, body.requirePasskeyAdmins ? "1" : "0", actor.id));
    if (body.requirePasskeyEveryone !== undefined) statements.push(putSettingStatement(db, REQUIRE_PASSKEY_EVERYONE_KEY, body.requirePasskeyEveryone ? "1" : "0", actor.id));
    if (statements.length) {
      statements.push(auditStatement(db, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: "sign_in", detail: body }));
      // Link sessions of people the requirement now covers end at their next request (readSession).
      await db.batch(statements);
    }
    return c.json(await signInSettings(db));
  })

  /** How long sessions last (session-limits.ts), with the choices the pane offers. */
  .get("/session-limits", requireRole("admin"), async (c) =>
    c.json({ ...(await getSessionLimits(c.env.DB)), choices: { idleMinutes: IDLE_MINUTE_CHOICES, maxHours: MAX_HOUR_CHOICES } }),
  )

  // A fresh sign-in, because lengthening the limits from a stolen session would keep that session useful for longer.
  // Shorter limits take effect on every session at once (readSession checks today's values); that includes this one.
  .put("/session-limits", requireRole("admin"), requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, SessionLimitsBody);
    const actor = c.get("user");
    const db = c.env.DB;
    const statements: D1PreparedStatement[] = [];
    if (body.idleMinutes !== undefined) statements.push(putSettingStatement(db, SESSION_IDLE_MINUTES_KEY, String(body.idleMinutes), actor.id));
    if (body.maxHours !== undefined) statements.push(putSettingStatement(db, SESSION_MAX_HOURS_KEY, String(body.maxHours), actor.id));
    if (statements.length) {
      statements.push(auditStatement(db, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: "session_limits", detail: body }));
      await db.batch(statements);
    }
    return c.json({ ...(await getSessionLimits(db)), choices: { idleMinutes: IDLE_MINUTE_CHOICES, maxHours: MAX_HOUR_CHOICES } });
  })

  /** The Admin's own privacy and terms text, as Markdown. Empty means the built-in default. */
  .get("/legal", requireRole("admin"), async (c) => {
    const [privacy, terms] = await Promise.all([getSetting(c.env.DB, LEGAL_TEXT_KEY.privacy), getSetting(c.env.DB, LEGAL_TEXT_KEY.terms)]);
    return c.json({ privacy: privacy ?? "", terms: terms ?? "" });
  })

  .put("/legal", requireRole("admin"), async (c) => {
    const body = await parseJson(c, LegalBody, LEGAL_JSON_BYTES);
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, LEGAL_TEXT_KEY.privacy, body.privacy, actor.id),
      putSettingStatement(c.env.DB, LEGAL_TEXT_KEY.terms, body.terms, actor.id),
      // The text itself isn't copied into the log: only whether each page now uses the default.
      auditStatement(c.env.DB, {
        actorId: actor.id,
        action: "settings.updated",
        objectType: "setting",
        objectId: "legal",
        detail: { privacy: body.privacy.trim() ? "custom" : "default", terms: body.terms.trim() ? "custom" : "default" },
      }),
    ]);
    return c.json(body);
  })

  // Every role reads this: deal forms list the enabled currencies and the board picks its default.
  .get("/currencies", async (c) => {
    const [settings, openDeals] = await Promise.all([getCurrencies(c.env.DB), openDealCounts(c.env.DB, await ownerScope(c))]);
    return c.json({ ...settings, openDeals });
  })

  .put("/currencies", requireRole("admin"), async (c) => {
    const body = await parseJson(c, CurrenciesBody);
    const unknown = body.enabled.filter((code) => !isCurrencyCode(code));
    if (unknown.length) throw new AppError(400, "invalid_currency", `Not a currency code: ${unknown.join(", ")}.`);
    // Turning off a currency that open deals use would strand them: their totals would vanish from every view.
    const counts = await openDealCounts(c.env.DB);
    const stranded = Object.keys(counts).filter((code) => !body.enabled.includes(code));
    if (stranded.length) {
      throw new AppError(409, "currency_in_use", `Open deals still use ${stranded.join(", ")}. Change their currency or close them first.`);
    }
    // A business profile's default currency is where its new deals start, so it stays on while a profile uses it.
    const { results: profileDefaults } = await c.env.DB.prepare("SELECT legal_name, default_currency FROM business_profiles WHERE archived_at IS NULL").all<{
      legal_name: string;
      default_currency: string;
    }>();
    const usedAsDefault = profileDefaults.find((p) => !body.enabled.includes(p.default_currency));
    if (usedAsDefault) {
      const who = usedAsDefault.legal_name || "A business profile";
      throw new AppError(409, "currency_profile_default", `${who} starts its deals in ${usedAsDefault.default_currency}. Change its default currency first.`);
    }
    const actor = c.get("user");
    const value = { enabled: [...new Set(body.enabled)].sort(), default: body.default };
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, CURRENCIES_KEY, JSON.stringify(value), actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: CURRENCIES_KEY, detail: value }),
    ]);
    return c.json({ ...value, openDeals: counts });
  })

  // Email to lead (Plan 5): the inbound addresses the Worker accepts. Admin only: it decides what becomes a lead.
  .get("/email-intake", requireRole("admin"), async (c) => c.json(await getEmailIntake(c.env.DB)))

  .put("/email-intake", requireRole("admin"), async (c) => {
    const body = await parseJson(c, EmailIntakeBody);
    const value = { addresses: [...new Set(body.addresses.map((a) => a.trim().toLowerCase()))] };
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, EMAIL_INTAKE_KEY, JSON.stringify(value), actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: EMAIL_INTAKE_KEY, detail: value }),
    ]);
    return c.json(value);
  });
