import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { CURRENCIES_KEY, getCurrencies } from "../crm/currencies";
import { isCurrencyCode } from "../crm/money";
import { EMAIL_INTAKE_KEY, getEmailIntake } from "../intake/email-settings";
import { AppError } from "../lib/errors";
import { parseJson } from "../lib/validate";
import { COMPANY_NAME_KEY, putSettingStatement } from "../settings-repo";
import type { AppEnv } from "../types";

const CompanyBody = z.object({ name: z.string().trim().min(1).max(120) });

const CurrenciesBody = z
  .object({
    enabled: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1).max(40),
    default: z.string().regex(/^[A-Z]{3}$/),
  })
  .refine((b) => b.enabled.includes(b.default), { message: "default must be enabled" })
  .refine((b) => new Set(b.enabled).size === b.enabled.length, { message: "no duplicates" });

const EmailIntakeBody = z.object({ addresses: z.array(z.email().max(254)).max(10) });

/** Open deals per currency: shown in the pane, and what stops a currency from being turned off. */
async function openDealCounts(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db
    .prepare("SELECT currency, COUNT(*) AS n FROM deals WHERE outcome = 'open' AND archived_at IS NULL GROUP BY currency")
    .all<{ currency: string; n: number }>();
  return Object.fromEntries(results.map((r) => [r.currency, r.n]));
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

  // Every role reads this: deal forms list the enabled currencies and the board picks its default.
  .get("/currencies", async (c) => {
    const [settings, openDeals] = await Promise.all([getCurrencies(c.env.DB), openDealCounts(c.env.DB)]);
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
    const actor = c.get("user");
    const value = { enabled: body.enabled, default: body.default };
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
