import { hasAnyRole } from "../auth/roles";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { assertRecentSignIn, requireRecentSignIn } from "../auth/recent-sign-in";
import { requireRole, requireUser } from "../auth/require-user";
import { assertEnabledCurrency, getCurrencies } from "../crm/currencies";
import { isCurrencyCode } from "../crm/money";
import { assertVisible } from "../crm/visibility";
import {
  type BusinessProfileRow,
  DEFAULT_PROFILE_ID_SQL,
  getBusinessProfile,
  profileFromRow,
  INVOICE_APPROVAL_KEY,
  INVOICE_SEAL_KEY,
  getInvoiceApproval,
  getSealMode,
  PRINT_APPROVER_KEY,
  STRIPE_ON_KEY,
  getPrintApproverName,
  getStripeSwitch,
} from "../invoices/billing-settings";
import { stripeEnabled } from "../invoices/stripe";
import { dataUrl } from "../invoices/images";
import { type BusinessImage, MAX_IMAGE_BYTES, imageProblem, readImageInfo } from "../invoices/images";
import { TEMPLATE_LAYOUTS, type TemplateLayout, TemplateOptionsSchema, parseTemplateOptions } from "../invoices/templates";
import { renderInvoiceHtml } from "../invoices/render";
import { sampleInvoiceView } from "../invoices/sample";
import { INVOICE_HTML_HEADERS } from "./invoices";
import { parseTaxParts, sampleIssuer } from "../invoices/repo";
import { TAX_PRESETS, TAX_PRESET_KEYS, TAX_PRESET_SETTING_KEY } from "../invoices/tax-presets";
import type { TaxPart } from "../invoices/totals";
import { readBodyCapped } from "../lib/body";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import { getSetting, putSettingStatement } from "../settings-repo";
import { ROLE_LABEL } from "../invoices/approvals";
import type { AppEnv, Role } from "../types";

// Settings → Billing (design §7). Who may change what follows the §4 matrix:
//   business identity (names, address, logo, icon, seal): Admin
//   tax rates, tax IDs, bank accounts, payment links, templates, numbering: Admin and Accounts
//   customer companies' tax IDs: anyone who writes invoices (they're bill-to data)
const ADMIN_ONLY = requireRole("admin");
const BILLING_MANAGERS = requireRole("admin", "accounts");
/** The bank account fields an invoice prints (repo.ts paymentBlock). */
const PRINTED_BANK_FIELDS = ["label", "holder", "bankName", "bankAddress", "iban", "swift", "accountNumber", "routingCode"] as const;
const INVOICE_WRITERS = requireRole("admin", "manager", "sales", "accounts");
// Who sets when invoices need approval: Admins only. Managers and Accounts write invoices, and whoever is subject to
// an approval rule shouldn't be able to switch it off (separation of duties).
const APPROVAL_SETUP = requireRole("admin");

const text = (max: number) => z.string().trim().max(max);
const notFound = () => new AppError(404, "not_found", "Not found.");
const IMAGE_UPLOAD_MAX_BYTES = MAX_IMAGE_BYTES + 64 * 1024;
const imageTooLarge = () => new AppError(413, "too_large", "The file is over 512 KB. Save a smaller copy and try again.");

const ProfileBody = z.object({
  legalName: text(200),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  tradingName: text(200),
  address: text(1000),
  country: text(80),
  billingEmail: z.union([z.literal(""), z.email().max(254)]),
  phone: text(60),
  website: z.union([z.literal(""), z.url({ protocol: /^https$/ }).max(300)]),
});
/** Profile fields that invoices show customers as the way to reach the seller. */
const CUSTOMER_CONTACT_FIELDS = ["billingEmail", "phone", "website"] as const;


// A new profile needs its legal name: it's how the list, deals and invoices name it.
const NewProfileBody = ProfileBody.partial().extend({ legalName: text(200).min(1) });

const NumberingBody = z.object({
  prefix: text(20),
  creditPrefix: text(20),
  termsDays: z.number().int().min(0).max(365),
  nextNumber: z.number().int().min(1).max(99_999_999),
  nextCreditNumber: z.number().int().min(1).max(99_999_999),
});

const ApprovalBody = z.object({
  mode: z.enum(["off", "all", "above"]),
  // Optional so clients that predate the switch keep it as it is.
  printApproverName: z.boolean().optional(),
  thresholds: z.record(z.string().regex(/^[A-Z]{3}$/), z.number().int().min(0).max(1e13)).default({}),
  steps: z.array(z.array(z.string().max(64)).max(10)).max(5).default([]),
});
const TaxPartBody = z.object({ name: text(40).min(1), ratePercent: z.number().min(0).max(100) });
// A rate is either one name at one percent (parts omitted or null) or a label printed as named parts
// ("GST 18%" = CGST 9% + SGST 9%). parts: [] is a rate that prints no tax line. Added fields only, so older
// clients that send { name, ratePercent } keep working.
const TaxRateFields = z.object({
  name: text(60).min(1),
  ratePercent: z.number().min(0).max(100).optional(),
  parts: z.array(TaxPartBody).max(4).nullable().optional(),
  isDefault: z.boolean().optional(),
});
const TaxRateBody = TaxRateFields.refine((b) => b.ratePercent !== undefined || Array.isArray(b.parts), {
  message: "Give the rate, or the parts it's made of.",
  path: ["ratePercent"],
});
const TaxPresetBody = z.object({ preset: z.enum(TAX_PRESET_KEYS) });
// Edits use the fields without the default: zod fills it in even inside .partial(), which would show a hidden ID.
const TaxIdFields = z.object({ label: text(60).min(1), value: text(80).min(1), showOnInvoice: z.boolean() });
const TaxIdBody = TaxIdFields.extend({ showOnInvoice: z.boolean().default(true) });
const BankAccountBody = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).refine(isCurrencyCode),
  label: text(80).min(1),
  holder: text(200),
  bankName: text(200),
  bankAddress: text(500),
  iban: text(60),
  swift: text(20),
  accountNumber: text(60),
  routingCode: text(40),
  isDefault: z.boolean().optional(),
  enabled: z.boolean().optional(),
  /** Omitted: the default profile, as clients from before business profiles send. */
  businessId: z.string().max(64).optional(),
});
const PaymentLinkBody = z.object({ name: text(80).min(1), url: z.url({ protocol: /^https$/ }).max(500), enabled: z.boolean().optional() });
const TemplateBody = z.object({
  name: text(80).min(1),
  layout: z.enum(TEMPLATE_LAYOUTS),
  title: text(60).min(1),
  options: TemplateOptionsSchema,
  isDefault: z.boolean().optional(),
});

/** Percent with up to two decimals → basis points: 5 → 500, 7.25 → 725. */
const toBasisPoints = (percent: number) => Math.round(percent * 100);

interface TaxRateRow {
  id: string;
  name: string;
  rate_bp: number;
  is_default: number;
  parts: string | null;
}
const taxRateOut = (r: TaxRateRow) => ({ id: r.id, name: r.name, rateBp: r.rate_bp, isDefault: r.is_default === 1, parts: parseTaxParts(r.parts) });

/** Parts as stored (basis points), or null for a single-part rate. */
function storedParts(parts: { name: string; ratePercent: number }[] | null | undefined): TaxPart[] | null {
  return parts ? parts.map((p) => ({ name: p.name, rateBp: toBasisPoints(p.ratePercent) })) : null;
}

/** rate_bp for a rate: the sum of its parts when it has them, else its own percent. */
function rateBasisPoints(parts: TaxPart[] | null, ratePercent: number | undefined, fallbackBp: number): number {
  if (parts) return parts.reduce((sum, p) => sum + p.rateBp, 0);
  return ratePercent === undefined ? fallbackBp : toBasisPoints(ratePercent);
}

const TAX_RATE_COLUMNS = "id, name, rate_bp, is_default, parts";

interface BankRow {
  id: string;
  currency: string;
  label: string;
  holder: string;
  bank_name: string;
  bank_address: string;
  iban: string;
  swift: string;
  account_number: string;
  routing_code: string;
  is_default: number;
  enabled: number;
  business_id: string | null;
}
export const bankAccountOut = (r: BankRow) => ({
  id: r.id,
  businessId: r.business_id,
  currency: r.currency,
  label: r.label,
  holder: r.holder,
  bankName: r.bank_name,
  bankAddress: r.bank_address,
  iban: r.iban,
  swift: r.swift,
  accountNumber: r.account_number,
  routingCode: r.routing_code,
  isDefault: r.is_default === 1,
  enabled: r.enabled === 1,
});

interface LinkRow {
  id: string;
  name: string;
  url: string;
  enabled: number;
}
const linkOut = (r: LinkRow) => ({ id: r.id, name: r.name, url: r.url, enabled: r.enabled === 1 });

interface TemplateRow {
  id: string;
  name: string;
  layout: string;
  title: string;
  options: string;
  is_default: number;
}
const templateOut = (r: TemplateRow) => ({
  id: r.id,
  name: r.name,
  layout: r.layout,
  title: r.title,
  options: parseTemplateOptions(r.options),
  isDefault: r.is_default === 1,
});

interface TaxIdRow {
  id: string;
  label: string;
  value: string;
  show_on_invoice: number;
}
const taxIdOut = (r: TaxIdRow) => ({ id: r.id, label: r.label, value: r.value, showOnInvoice: r.show_on_invoice === 1 });

/** A profile's default account in one currency is cleared in the same batch that sets the new one (unique index). */
function clearBankDefault(db: D1Database, businessId: string, currency: string) {
  return db.prepare(`UPDATE bank_accounts SET is_default = 0 WHERE ${OWNED_BY} AND currency = ? AND is_default = 1`).bind(businessId, currency);
}

/** Clearing every other default in the same batch as setting this one keeps the partial unique index happy. */
function clearDefault(db: D1Database, table: "tax_rates" | "invoice_templates") {
  return db.prepare(`UPDATE ${table} SET is_default = 0 WHERE is_default = 1 AND archived_at IS NULL`);
}

/** Tax IDs belong to one of our business profiles (no company) or to one customer company. */
function taxIdOwner(company: string | undefined): { type: "business" | "company"; id: string | null } {
  return company ? { type: "company", id: company } : { type: "business", id: null };
}

/** A live (not archived) profile's id: the one named, or the default when none is. 404 for anything else. */
async function liveProfileId(db: D1Database, id: string | undefined): Promise<string> {
  const row = await db
    .prepare(`SELECT id FROM business_profiles WHERE id = COALESCE(?, ${DEFAULT_PROFILE_ID_SQL}) AND archived_at IS NULL`)
    .bind(id ?? null)
    .first<{ id: string }>();
  if (!row) throw notFound();
  return row.id;
}

/** Rows whose business_id may be NULL (written before migration 0021) count as the default profile's. */
const OWNED_BY = `COALESCE(business_id, ${DEFAULT_PROFILE_ID_SQL}) = ?`;

interface ProfileListRow extends BusinessProfileRow {
  sent_count: number;
  bank_currencies: string | null;
}

/** A profile as Settings and the pickers read it. Image keys stay on the server: only whether each is set. */
function profileOut(row: BusinessProfileRow) {
  const { logoKey, iconKey, sealKey, archivedAt: _archived, ...fields } = profileFromRow(row);
  return { ...fields, hasLogo: logoKey !== null, hasIcon: iconKey !== null, hasSeal: sealKey !== null };
}

/** The list row adds what the list prints: sent invoices (which lock delete) and its bank accounts' currencies. */
const profileListOut = (row: ProfileListRow) => ({
  ...profileOut(row),
  sentCount: row.sent_count,
  bankCurrencies: row.bank_currencies ? [...new Set(row.bank_currencies.split(","))].sort() : [],
  bankCount: row.bank_currencies ? row.bank_currencies.split(",").length : 0,
});

const PROFILE_COLUMNS: Record<Exclude<keyof z.infer<typeof ProfileBody>, "defaultCurrency">, string> = {
  legalName: "legal_name",
  tradingName: "trading_name",
  address: "address",
  country: "country",
  billingEmail: "billing_email",
  phone: "phone",
  website: "website",
};

/**
 * A customer company's tax IDs are part of that company's record, so "Sales see only their own records"
 * applies: a company outside the person's scope answers 404, as the company itself would. Our own
 * (business) tax IDs have no owner record and are governed by role checks instead.
 */
async function assertTaxIdOwnerVisible(c: Context<AppEnv>, ownerType: string, ownerId: string | null): Promise<void> {
  if (ownerType === "company") await assertVisible(c, "companies", ownerId);
}

const IMAGE_SLOTS: BusinessImage[] = ["logo", "icon", "seal"];
/** Fixed column names, safe to put into SQL. */
const IMAGE_KEY_COLUMN = { logo: "logo_key", icon: "icon_key", seal: "seal_key" } as const;

/** What the Invoice numbers tab edits, in the shape Settings › Invoices › Numbering used before profiles. */
const numberingOut = (p: Awaited<ReturnType<typeof getBusinessProfile>>) => ({
  prefix: p.invoicePrefix,
  creditPrefix: p.creditPrefix,
  termsDays: p.termsDays,
  nextNumber: p.nextInvoice,
  nextCreditNumber: p.nextCredit,
});

export const billingRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  // --- Business profiles (one per legal entity) ---------------------------------------------------
  .get("/profiles", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT p.*,
              (SELECT COUNT(*) FROM invoices i WHERE COALESCE(i.business_id, ${DEFAULT_PROFILE_ID_SQL}) = p.id AND i.number IS NOT NULL) AS sent_count,
              (SELECT group_concat(b.currency) FROM bank_accounts b WHERE COALESCE(b.business_id, ${DEFAULT_PROFILE_ID_SQL}) = p.id AND b.archived_at IS NULL) AS bank_currencies
         FROM business_profiles p WHERE p.archived_at IS NULL ORDER BY p.is_default DESC, p.legal_name, p.created_at`,
    ).all<ProfileListRow>();
    return c.json({ profiles: results.map(profileListOut) });
  })
  .post("/profiles", ADMIN_ONLY, async (c) => {
    const body = await parseJson(c, NewProfileBody);
    if (CUSTOMER_CONTACT_FIELDS.some((key) => body[key])) assertRecentSignIn(c);
    const db = c.env.DB;
    // A new entity starts in the workspace's default currency unless it names another one that's turned on.
    const defaultCurrency = body.defaultCurrency ?? (await getCurrencies(db)).default;
    await assertEnabledCurrency(db, defaultCurrency);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    await db.batch([
      db
        .prepare(
          `INSERT INTO business_profiles (id, legal_name, trading_name, address, country, billing_email, phone, website, default_currency,
                                          created_at, updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, body.legalName, body.tradingName ?? "", body.address ?? "", body.country ?? "", body.billingEmail ?? "", body.phone ?? "", body.website ?? "", defaultCurrency, now, now, actor.id, actor.id),
      auditStatement(db, { actorId: actor.id, action: "billing.profile_added", objectType: "business_profile", objectId: id, detail: { legalName: body.legalName } }),
    ]);
    return c.json({ id }, 201);
  })
  .get("/profiles/:id", async (c) => {
    const row = await c.env.DB.prepare("SELECT * FROM business_profiles WHERE id = ? AND archived_at IS NULL").bind(c.req.param("id")).first<BusinessProfileRow>();
    if (!row) throw notFound();
    return c.json({ profile: profileOut(row) });
  })
  .put("/profiles/:id", ADMIN_ONLY, async (c) => {
    const body = await parseJson(c, ProfileBody.partial());
    // Invoices tell customers to reply to and call these, so they need the same fresh sign-in as bank details.
    if (CUSTOMER_CONTACT_FIELDS.some((key) => body[key] !== undefined)) assertRecentSignIn(c);
    const db = c.env.DB;
    const id = await liveProfileId(db, c.req.param("id"));
    if (body.defaultCurrency !== undefined) await assertEnabledCurrency(db, body.defaultCurrency);
    const sets: string[] = [];
    const binds: (string | null)[] = [];
    for (const [key, column] of Object.entries(PROFILE_COLUMNS) as [keyof typeof PROFILE_COLUMNS, string][]) {
      if (body[key] === undefined) continue;
      sets.push(`${column} = ?`);
      binds.push(body[key]);
    }
    if (body.defaultCurrency !== undefined) {
      sets.push("default_currency = ?");
      binds.push(body.defaultCurrency);
    }
    if (body.legalName === "") throw new AppError(400, "no_legal_name", "Give the legal name: it's how deals and invoices name this business.");
    const actor = c.get("user");
    if (sets.length) {
      await db.batch([
        db.prepare(`UPDATE business_profiles SET ${sets.join(", ")}, updated_at = ?, updated_by = ? WHERE id = ?`).bind(...binds, nowIso(), actor.id, id),
        auditStatement(db, { actorId: actor.id, action: "billing.profile_updated", objectType: "business_profile", objectId: id, detail: { fields: Object.keys(body) } }),
      ]);
    }
    return c.json({ ok: true });
  })
  // New deals start with the default profile.
  // Which profile new deals use decides whose contact and bank details their invoices print.
  .put("/profiles/:id/default", ADMIN_ONLY, requireRecentSignIn(), async (c) => {
    const db = c.env.DB;
    const id = await liveProfileId(db, c.req.param("id"));
    const actor = c.get("user");
    // Cleared and set in one batch, so the one-default index never sees two or none. Both are guarded on the
    // profile still being live: one deleted since the read above must not leave the workspace without a default.
    const live = "EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NULL)";
    const [, picked] = await db.batch([
      db.prepare(`UPDATE business_profiles SET is_default = 0 WHERE is_default = 1 AND id != ? AND ${live}`).bind(id, id),
      db.prepare("UPDATE business_profiles SET is_default = 1, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(nowIso(), actor.id, id),
      auditStatement(db, { actorId: actor.id, action: "billing.profile_default", objectType: "business_profile", objectId: id }),
    ]);
    if (picked!.meta.changes === 0) throw new AppError(409, "profile_changed", "This profile changed since you opened it. Reload and try again.");
    return c.json({ ok: true });
  })
  // Archived, never deleted. Refused for the default and for a profile with sent invoices: those keep its details.
  // Its open deals and drafts move to the default profile, so nothing is left pointing at a profile you can't pick.
  .delete("/profiles/:id", ADMIN_ONLY, async (c) => {
    const db = c.env.DB;
    const id = await liveProfileId(db, c.req.param("id"));
    const row = await db
      .prepare(
        `SELECT is_default,
                (SELECT COUNT(*) FROM invoices WHERE business_id = ? AND number IS NOT NULL) AS sent,
                (SELECT COUNT(*) FROM invoices WHERE business_id = ? AND status = 'awaiting_approval') AS waiting
           FROM business_profiles WHERE id = ?`,
      )
      .bind(id, id, id)
      .first<{ is_default: number; sent: number; waiting: number }>();
    if (row!.is_default === 1) throw new AppError(409, "default_profile", "The default can't be deleted. Make another the default first.");
    if (row!.sent > 0) throw new AppError(409, "profile_has_invoices", "It has sent invoices. Those keep its details, so it stays.");
    // An approver may already have approved it as this entity's invoice; moving it would send it from another.
    if (row!.waiting > 0) throw new AppError(409, "profile_has_approvals", "It has invoices waiting for approval. Approve or return them first.");
    const actor = c.get("user");
    const now = nowIso();
    const [archive] = await db.batch([
      // Guarded again inside the batch: an invoice sent or a default picked since the read above stops it.
      db
        .prepare(
          `UPDATE business_profiles SET archived_at = ?, updated_at = ?, updated_by = ?
            WHERE id = ? AND archived_at IS NULL AND is_default = 0
              AND NOT EXISTS (SELECT 1 FROM invoices WHERE business_id = ? AND (number IS NOT NULL OR status != 'draft'))`,
        )
        .bind(now, now, actor.id, id, id),
      db.prepare(`UPDATE deals SET business_id = ${DEFAULT_PROFILE_ID_SQL} WHERE business_id = ? AND changes() = 1`).bind(id),
      // Drafts only (the guard above refused anything else), with a new version: an edit or Send that read this
      // profile is refused and reads again.
      db
        .prepare(
          `UPDATE invoices SET business_id = ${DEFAULT_PROFILE_ID_SQL}, version = version + 1, updated_at = ?
            WHERE business_id = ? AND status = 'draft' AND EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NOT NULL)`,
        )
        .bind(now, id, id),
      db.prepare("UPDATE bank_accounts SET archived_at = ?, is_default = 0 WHERE business_id = ? AND archived_at IS NULL AND EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NOT NULL)").bind(now, id, id),
      auditStatement(db, { actorId: actor.id, action: "billing.profile_removed", objectType: "business_profile", objectId: id }),
    ]);
    if (archive!.meta.changes === 0) throw new AppError(409, "profile_changed", "This profile changed since you opened it. Reload and try again.");
    return c.json({ ok: true });
  })

  // Raw image body; the type comes from its bytes (src/invoices/images.ts).
  .put("/profiles/:id/:slot{logo|icon|seal}", ADMIN_ONLY, async (c) => {
    const slot = c.req.param("slot") as BusinessImage;
    const id = await liveProfileId(c.env.DB, c.req.param("id"));
    // Counted while streaming (Content-Length alone can be absent or wrong). A little over the image limit,
    // so a file just past 512 KB still gets imageProblem's own message rather than a bare 413.
    const bytes = await readBodyCapped(c.req.raw, IMAGE_UPLOAD_MAX_BYTES).catch((error: unknown) => {
      throw error instanceof AppError && error.status === 413 ? imageTooLarge() : error;
    });
    const problem = imageProblem(slot, bytes);
    if (problem) throw new AppError(400, "bad_image", problem);
    const info = readImageInfo(bytes)!;
    const actor = c.get("user");
    const key = `business/${slot}-${newId()}`;
    await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: info.type } });
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE business_profiles SET ${IMAGE_KEY_COLUMN[slot]} = ?, updated_at = ?, updated_by = ? WHERE id = ?`).bind(key, nowIso(), actor.id, id),
      auditStatement(c.env.DB, { actorId: actor.id, action: `billing.${slot}_uploaded`, objectType: "business_profile", objectId: id, detail: { key, type: info.type } }),
    ]);
    return c.json({ ok: true, width: info.width, height: info.height });
  })
  .delete("/profiles/:id/:slot{logo|icon|seal}", ADMIN_ONLY, async (c) => {
    const slot = c.req.param("slot") as BusinessImage;
    const id = await liveProfileId(c.env.DB, c.req.param("id"));
    const actor = c.get("user");
    // The file stays in R2: invoices already sent embedded it, and the audit log points at it.
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE business_profiles SET ${IMAGE_KEY_COLUMN[slot]} = NULL, updated_at = ?, updated_by = ? WHERE id = ?`).bind(nowIso(), actor.id, id),
      auditStatement(c.env.DB, { actorId: actor.id, action: `billing.${slot}_removed`, objectType: "business_profile", objectId: id }),
    ]);
    return c.json({ ok: true });
  })
  // The seal's thumbnail on the Admin's Branding tab (mock M:1857). Not a link anyone can open: Admin only,
  // inline in a no-store JSON answer, like the seal the signed-in invoice preview already draws. (Plan 9b kept
  // the seal off every URL; this is the one view of it, for the person who uploads and replaces it.)
  .get("/profiles/:id/seal-preview", ADMIN_ONLY, async (c) => {
    const key = (await getBusinessProfile(c.env.DB, await liveProfileId(c.env.DB, c.req.param("id")))).sealKey;
    const object = key ? await c.env.FILES.get(key) : null;
    if (!object) throw notFound();
    const image = dataUrl(object.httpMetadata?.contentType ?? "image/png", await object.arrayBuffer());
    return c.json({ image }, 200, { "Cache-Control": "private, no-store" });
  })
  // Logo and icon are shown in the app. The seal is never served as a file: it is only drawn into a PDF (Plan 9b).
  .get("/profiles/:id/:slot{logo|icon}", async (c) => {
    const slot = c.req.param("slot") as "logo" | "icon";
    const profile = await getBusinessProfile(c.env.DB, await liveProfileId(c.env.DB, c.req.param("id")));
    const key = slot === "logo" ? profile.logoKey : profile.iconKey;
    const object = key ? await c.env.FILES.get(key) : null;
    if (!object) throw notFound();
    return new Response(object.body, {
      headers: { "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream", "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" },
    });
  })

  // --- A profile's invoice numbers and payment terms ---------------------------------------------
  .get("/profiles/:id/numbering", async (c) => {
    const profile = await getBusinessProfile(c.env.DB, await liveProfileId(c.env.DB, c.req.param("id")));
    return c.json(numberingOut(profile));
  })
  .put("/profiles/:id/numbering", BILLING_MANAGERS, async (c) => {
    const body = await parseJson(c, NumberingBody);
    const db = c.env.DB;
    const id = await liveProfileId(db, c.req.param("id"));
    const actor = c.get("user");
    // Numbers only move forward: going back would hand out a number that is already printed on an invoice. The
    // check is in the UPDATE itself, so a Send that moved the counter since the page loaded is never undone.
    const [update] = await db.batch([
      db
        .prepare(
          `UPDATE business_profiles SET invoice_prefix = ?, credit_prefix = ?, terms_days = ?, next_invoice = ?, next_credit = ?, updated_at = ?, updated_by = ?
            WHERE id = ? AND next_invoice <= ? AND next_credit <= ?`,
        )
        .bind(body.prefix, body.creditPrefix, body.termsDays, body.nextNumber, body.nextCreditNumber, nowIso(), actor.id, id, body.nextNumber, body.nextCreditNumber),
      auditStatement(db, { actorId: actor.id, action: "billing.numbering_updated", objectType: "business_profile", objectId: id, detail: body }),
    ]);
    if (update!.meta.changes === 0) throw new AppError(409, "number_backwards", "The next number can only go up, so no number is given twice.");
    return c.json(body);
  })

  // --- Approval before delivery and the seal (Plan 9b) -----------------------------------------
  .get("/approval", async (c) => {
    const [rule, printApproverName] = await Promise.all([getInvoiceApproval(c.env.DB), getPrintApproverName(c.env.DB)]);
    return c.json({ ...rule, printApproverName });
  })
  .put("/approval", APPROVAL_SETUP, async (c) => {
    const body = await parseJson(c, ApprovalBody);
    for (const code of Object.keys(body.thresholds)) if (!isCurrencyCode(code)) throw new AppError(400, "bad_currency", `${code} isn't a currency code.`);
    // Every named approver must hold the permission now; otherwise a step could never finish.
    const named = [...new Set(body.steps.flat())];
    if (named.length) {
      const { results } = await c.env.DB.prepare(`SELECT id FROM users WHERE can_approve_invoices = 1 AND active = 1 AND id IN (${named.map(() => "?").join(", ")})`)
        .bind(...named)
        .all<{ id: string }>();
      if (results.length !== named.length) throw new AppError(400, "not_an_approver", "Everyone in a step needs the Can approve invoices permission.");
    }
    const actor = c.get("user");
    const { printApproverName, ...fields } = body;
    // Everyone in a step approves once: a person named twice in one step would otherwise clear it alone.
    const rule = { ...fields, steps: fields.steps.map((people) => [...new Set(people)]) };
    const statements = [
      putSettingStatement(c.env.DB, INVOICE_APPROVAL_KEY, JSON.stringify(rule), actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.approval_updated", objectType: "settings", detail: body }),
    ];
    if (printApproverName !== undefined) statements.push(putSettingStatement(c.env.DB, PRINT_APPROVER_KEY, printApproverName ? "1" : "0", actor.id));
    await c.env.DB.batch(statements);
    return c.json({ ...rule, printApproverName: printApproverName ?? (await getPrintApproverName(c.env.DB)) });
  })
  /** People who can approve, for the step pickers. */
  .get("/approvers", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT id, name, email, role FROM users WHERE can_approve_invoices = 1 AND active = 1 ORDER BY name, email").all<{
      id: string;
      name: string;
      email: string;
      role: Role;
    }>();
    // The main role, as the paper prints it beside "Approved by" and the mock's "Jordan Lee (Accounts)".
    return c.json({ approvers: results.map((u) => ({ id: u.id, name: u.name || u.email, role: ROLE_LABEL[u.role] })) });
  })
  .get("/seal", async (c) => {
    const [mode, sealed] = await Promise.all([
      getSealMode(c.env.DB),
      c.env.DB.prepare("SELECT 1 AS yes FROM business_profiles WHERE seal_key IS NOT NULL AND archived_at IS NULL LIMIT 1").first(),
    ]);
    // Whether any profile has a seal to apply; Send checks the invoice's own profile.
    return c.json({ mode, hasSeal: sealed !== null });
  })
  .put("/seal", ADMIN_ONLY, async (c) => {
    const { mode } = await parseJson(c, z.object({ mode: z.enum(["never", "always", "choose"]) }));
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, INVOICE_SEAL_KEY, mode, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.seal_mode_updated", objectType: "settings", detail: { mode } }),
    ]);
    return c.json({ mode });
  })

  // --- Stripe (keys are Worker secrets; only the on/off switch lives here) ------------------------
  .get("/stripe", async (c) => c.json({ configured: stripeEnabled(c.env), enabled: await getStripeSwitch(c.env.DB) }))
  .put("/stripe", BILLING_MANAGERS, async (c) => {
    const { enabled } = await parseJson(c, z.object({ enabled: z.boolean() }));
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, STRIPE_ON_KEY, enabled ? "1" : "0", actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.stripe_switched", objectType: "settings", detail: { enabled } }),
    ]);
    return c.json({ configured: stripeEnabled(c.env), enabled });
  })

  // --- Tax rates --------------------------------------------------------------------------------
  .get("/tax-rates", async (c) => {
    const [{ results }, archived, preset] = await Promise.all([
      c.env.DB.prepare(`SELECT ${TAX_RATE_COLUMNS} FROM tax_rates WHERE archived_at IS NULL ORDER BY created_at, name, rate_bp`).all<TaxRateRow>(),
      // Archived rates a draft's lines still name (a preset or Remove archived them): the server still charges
      // them on save (repo.ts taxRatesById), so the editor needs them to show the same totals. Never offered
      // for new lines: they come back apart from `taxRates`.
      c.env.DB.prepare(
        `SELECT ${TAX_RATE_COLUMNS} FROM tax_rates t WHERE t.archived_at IS NOT NULL AND EXISTS (
           SELECT 1 FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id, json_each(l.tax_rate_ids) used
            WHERE i.status = 'draft' AND used.value = t.id)
         ORDER BY created_at, name, rate_bp`,
      ).all<TaxRateRow>(),
      getSetting(c.env.DB, TAX_PRESET_SETTING_KEY),
    ]);
    // `preset` is new and optional for clients: the "Start from" choice last applied, or null.
    return c.json({ taxRates: results.map(taxRateOut), archivedInUse: archived.results.map(taxRateOut), preset });
  })
  .post("/tax-rates", BILLING_MANAGERS, async (c) => {
    const body = await parseJson(c, TaxRateBody);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    const parts = storedParts(body.parts);
    const statements = body.isDefault ? [clearDefault(c.env.DB, "tax_rates")] : [];
    statements.push(
      c.env.DB.prepare("INSERT INTO tax_rates (id, name, rate_bp, parts, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
        id,
        body.name,
        rateBasisPoints(parts, body.ratePercent, 0),
        parts ? JSON.stringify(parts) : null,
        body.isDefault ? 1 : 0,
        now,
        now,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_rate_added", objectType: "tax_rate", objectId: id, detail: body }),
    );
    await c.env.DB.batch(statements);
    return c.json({ id }, 201);
  })
  // Replaces the current rates with a country's usual ones. The old rates are archived, not deleted, so drafts
  // that use them keep working and sent invoices keep the lines they were sent with.
  .post("/tax-rates/preset", BILLING_MANAGERS, async (c) => {
    const { preset } = await parseJson(c, TaxPresetBody);
    const actor = c.get("user");
    const now = nowIso();
    const statements = [c.env.DB.prepare("UPDATE tax_rates SET archived_at = ?, is_default = 0 WHERE archived_at IS NULL").bind(now)];
    TAX_PRESETS[preset].rates.forEach((rate, index) => {
      statements.push(
        c.env.DB.prepare("INSERT INTO tax_rates (id, name, rate_bp, parts, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
          newId(),
          rate.name,
          rate.rateBp,
          rate.parts ? JSON.stringify(rate.parts) : null,
          index === 0 ? 1 : 0,
          now,
          now,
        ),
      );
    });
    statements.push(
      putSettingStatement(c.env.DB, TAX_PRESET_SETTING_KEY, preset, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_preset_applied", objectType: "settings", detail: { preset } }),
    );
    await c.env.DB.batch(statements);
    return c.json({ ok: true, preset });
  })
  .patch("/tax-rates/:id", BILLING_MANAGERS, async (c) => {
    const body = await parseJson(c, TaxRateFields.partial());
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare(`SELECT ${TAX_RATE_COLUMNS} FROM tax_rates WHERE id = ? AND archived_at IS NULL`).bind(id).first<TaxRateRow>();
    if (!row) throw notFound();
    // parts omitted keeps them; null turns the rate back into a single part; an array replaces them.
    const parts = body.parts === undefined ? parseTaxParts(row.parts) : storedParts(body.parts);
    const statements = body.isDefault ? [clearDefault(c.env.DB, "tax_rates")] : [];
    statements.push(
      c.env.DB.prepare("UPDATE tax_rates SET name = ?, rate_bp = ?, parts = ?, is_default = ?, updated_at = ? WHERE id = ?").bind(
        body.name ?? row.name,
        rateBasisPoints(parts, body.ratePercent, row.rate_bp),
        parts ? JSON.stringify(parts) : null,
        body.isDefault === undefined ? row.is_default : body.isDefault ? 1 : 0,
        nowIso(),
        id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_rate_updated", objectType: "tax_rate", objectId: id, detail: body }),
    );
    await c.env.DB.batch(statements);
    return c.json({ ok: true });
  })
  // Archived, not deleted: draft lines and sent snapshots may still name it.
  .delete("/tax-rates/:id", BILLING_MANAGERS, async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE tax_rates SET archived_at = ?, is_default = 0 WHERE id = ? AND archived_at IS NULL").bind(nowIso(), id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_rate_removed", objectType: "tax_rate", objectId: id }),
    ]);
    if (result!.meta.changes === 0) throw notFound();
    return c.json({ ok: true });
  })

  // --- Tax IDs: ours (?company omitted) or a customer company's (?company=<id>) ---------------
  // Ours are per business profile (?business=<id>, else the default's).
  .get("/tax-ids", async (c) => {
    const owner = taxIdOwner(c.req.query("company"));
    await assertTaxIdOwnerVisible(c, owner.type, owner.id);
    const statement =
      owner.type === "business"
        ? c.env.DB.prepare(`SELECT id, label, value, show_on_invoice FROM tax_ids WHERE owner_type = 'business' AND ${OWNED_BY} ORDER BY position, created_at`).bind(
            await liveProfileId(c.env.DB, c.req.query("business")),
          )
        : c.env.DB.prepare("SELECT id, label, value, show_on_invoice FROM tax_ids WHERE owner_type = 'company' AND owner_id = ? ORDER BY position, created_at").bind(owner.id);
    const { results } = await statement.all<TaxIdRow>();
    return c.json({ taxIds: results.map(taxIdOut) });
  })
  .post("/tax-ids", INVOICE_WRITERS, async (c) => {
    const body = await parseJson(c, TaxIdBody);
    const owner = taxIdOwner(c.req.query("company"));
    const actor = c.get("user");
    if (owner.type === "business" && !hasAnyRole(actor, "admin", "accounts")) throw new AppError(403, "forbidden", "You don't have access to this.");
    if (owner.id) {
      const company = await c.env.DB.prepare("SELECT 1 AS yes FROM companies WHERE id = ? AND archived_at IS NULL").bind(owner.id).first();
      if (!company) throw notFound();
    }
    await assertTaxIdOwnerVisible(c, owner.type, owner.id);
    const businessId = owner.type === "business" ? await liveProfileId(c.env.DB, c.req.query("business")) : null;
    const id = newId();
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO tax_ids (id, owner_type, owner_id, business_id, label, value, show_on_invoice, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM tax_ids WHERE owner_type = ? AND owner_id IS ? AND business_id IS ?), ?, ?)`,
      ).bind(id, owner.type, owner.id, businessId, body.label, body.value, body.showOnInvoice ? 1 : 0, owner.type, owner.id, businessId, now, now),
      auditStatement(c.env.DB, {
        actorId: actor.id,
        action: "billing.tax_id_added",
        objectType: owner.type === "business" ? "business_profile" : "company",
        objectId: owner.id ?? businessId ?? undefined,
        detail: { label: body.label },
      }),
    ]);
    return c.json({ id }, 201);
  })
  .patch("/tax-ids/:id", INVOICE_WRITERS, async (c) => {
    const body = await parseJson(c, TaxIdFields.partial());
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare("SELECT id, owner_type, owner_id, label, value, show_on_invoice FROM tax_ids WHERE id = ?")
      .bind(id)
      .first<TaxIdRow & { owner_type: string; owner_id: string | null }>();
    if (!row) throw notFound();
    if (row.owner_type === "business" && !hasAnyRole(actor, "admin", "accounts")) throw new AppError(403, "forbidden", "You don't have access to this.");
    await assertTaxIdOwnerVisible(c, row.owner_type, row.owner_id);
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE tax_ids SET label = ?, value = ?, show_on_invoice = ?, updated_at = ? WHERE id = ?").bind(
        body.label ?? row.label,
        body.value ?? row.value,
        body.showOnInvoice === undefined ? row.show_on_invoice : body.showOnInvoice ? 1 : 0,
        nowIso(),
        id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_id_updated", objectType: "tax_id", objectId: id, detail: body }),
    ]);
    return c.json({ ok: true });
  })
  // Removing one never changes invoices already sent: they keep their snapshot.
  .delete("/tax-ids/:id", INVOICE_WRITERS, async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare("SELECT owner_type, owner_id FROM tax_ids WHERE id = ?").bind(id).first<{ owner_type: string; owner_id: string | null }>();
    if (!row) throw notFound();
    if (row.owner_type === "business" && !hasAnyRole(actor, "admin", "accounts")) throw new AppError(403, "forbidden", "You don't have access to this.");
    await assertTaxIdOwnerVisible(c, row.owner_type, row.owner_id);
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM tax_ids WHERE id = ?").bind(id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.tax_id_removed", objectType: "tax_id", objectId: id }),
    ]);
    return c.json({ ok: true });
  })

  // --- Bank accounts, each one profile's, in one currency ------------------------------------------
  .get("/bank-accounts", async (c) => {
    const business = c.req.query("business");
    const statement = business
      ? c.env.DB.prepare(`SELECT * FROM bank_accounts WHERE archived_at IS NULL AND ${OWNED_BY} ORDER BY currency, label`).bind(business)
      : c.env.DB.prepare("SELECT * FROM bank_accounts WHERE archived_at IS NULL ORDER BY currency, label");
    const { results } = await statement.all<BankRow>();
    // business_id is NULL only on rows from before migration 0021; they belong to the default profile.
    const defaultId = (await getBusinessProfile(c.env.DB)).id;
    return c.json({ bankAccounts: results.map((r) => bankAccountOut({ ...r, business_id: r.business_id ?? defaultId })) });
  })
  .post("/bank-accounts", BILLING_MANAGERS, requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, BankAccountBody);
    const db = c.env.DB;
    // Only currencies turned on in Settings › Currencies (the Add sheet offers just those).
    await assertEnabledCurrency(db, body.currency);
    const businessId = await liveProfileId(db, body.businessId);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    // The first account in a currency becomes its default for that profile, so a draft always has one to show.
    const hasDefault = await db
      .prepare(`SELECT 1 AS yes FROM bank_accounts WHERE ${OWNED_BY} AND currency = ? AND is_default = 1 AND archived_at IS NULL`)
      .bind(businessId, body.currency)
      .first();
    const isDefault = body.isDefault ?? !hasDefault;
    const statements = isDefault ? [clearBankDefault(db, businessId, body.currency)] : [];
    statements.push(
      db
        .prepare(
          `INSERT INTO bank_accounts (id, business_id, currency, label, holder, bank_name, bank_address, iban, swift, account_number, routing_code, is_default, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, businessId, body.currency, body.label, body.holder, body.bankName, body.bankAddress, body.iban, body.swift, body.accountNumber, body.routingCode, isDefault ? 1 : 0, body.enabled === false ? 0 : 1, now, now),
      auditStatement(db, { actorId: actor.id, action: "billing.bank_account_added", objectType: "bank_account", objectId: id, detail: { businessId, currency: body.currency, label: body.label } }),
    );
    await db.batch(statements);
    return c.json({ id }, 201);
  })
  .patch("/bank-accounts/:id", BILLING_MANAGERS, requireRecentSignIn(), async (c) => {
    // Currency and profile are fixed once an account exists: drafts already point at it.
    const body = await parseJson(c, BankAccountBody.omit({ currency: true, businessId: true }).partial());
    const id = c.req.param("id");
    const actor = c.get("user");
    const db = c.env.DB;
    const row = await db.prepare("SELECT * FROM bank_accounts WHERE id = ? AND archived_at IS NULL").bind(id).first<BankRow>();
    if (!row) throw notFound();
    const businessId = row.business_id ?? (await getBusinessProfile(db)).id;
    const current = bankAccountOut(row);
    const next = { ...current, ...body };
    // updated_at moves only when something an invoice prints changed: Send refuses an invoice under approval whose
    // ticked account changed after it was submitted (assertPaymentDetailsUnchangedSinceSubmit), and making an
    // account the default, or saving it unchanged, must not count.
    const printedChanged = PRINTED_BANK_FIELDS.some((field) => next[field] !== current[field]);
    const statements = body.isDefault ? [clearBankDefault(db, businessId, row.currency)] : [];
    statements.push(
      db
        .prepare(
          `UPDATE bank_accounts SET business_id = ?, label = ?, holder = ?, bank_name = ?, bank_address = ?, iban = ?, swift = ?, account_number = ?, routing_code = ?,
                  is_default = ?, enabled = ?, updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?`,
        )
        .bind(businessId, next.label, next.holder, next.bankName, next.bankAddress, next.iban, next.swift, next.accountNumber, next.routingCode, next.isDefault ? 1 : 0, next.enabled ? 1 : 0, printedChanged ? 1 : 0, nowIso(), id),
      auditStatement(db, { actorId: actor.id, action: "billing.bank_account_updated", objectType: "bank_account", objectId: id, detail: { fields: Object.keys(body) } }),
    );
    await db.batch(statements);
    return c.json({ ok: true });
  })
  .delete("/bank-accounts/:id", BILLING_MANAGERS, async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE bank_accounts SET archived_at = ?, is_default = 0 WHERE id = ? AND archived_at IS NULL").bind(nowIso(), id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.bank_account_removed", objectType: "bank_account", objectId: id }),
    ]);
    if (result!.meta.changes === 0) throw notFound();
    return c.json({ ok: true });
  })

  // --- Payment links ----------------------------------------------------------------------------
  .get("/payment-links", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT id, name, url, enabled FROM payment_links WHERE archived_at IS NULL ORDER BY name").all<LinkRow>();
    return c.json({ paymentLinks: results.map(linkOut) });
  })
  .post("/payment-links", BILLING_MANAGERS, requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, PaymentLinkBody);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO payment_links (id, name, url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, body.name, body.url, body.enabled === false ? 0 : 1, now, now),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.payment_link_added", objectType: "payment_link", objectId: id, detail: { name: body.name, url: body.url } }),
    ]);
    return c.json({ id }, 201);
  })
  .patch("/payment-links/:id", BILLING_MANAGERS, requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, PaymentLinkBody.partial());
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare("SELECT id, name, url, enabled FROM payment_links WHERE id = ? AND archived_at IS NULL").bind(id).first<LinkRow>();
    if (!row) throw notFound();
    const next = { ...linkOut(row), ...body };
    // As for bank accounts: updated_at moves only when what an invoice prints (name and URL) changed.
    const printedChanged = next.name !== row.name || next.url !== row.url;
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payment_links SET name = ?, url = ?, enabled = ?, updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?").bind(
        next.name,
        next.url,
        next.enabled ? 1 : 0,
        printedChanged ? 1 : 0,
        nowIso(),
        id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.payment_link_updated", objectType: "payment_link", objectId: id, detail: body }),
    ]);
    return c.json({ ok: true });
  })
  .delete("/payment-links/:id", BILLING_MANAGERS, async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE payment_links SET archived_at = ? WHERE id = ? AND archived_at IS NULL").bind(nowIso(), id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.payment_link_removed", objectType: "payment_link", objectId: id }),
    ]);
    if (result!.meta.changes === 0) throw notFound();
    return c.json({ ok: true });
  })

  // --- Invoice templates ------------------------------------------------------------------------
  .get("/templates", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT id, name, layout, title, options, is_default FROM invoice_templates WHERE archived_at IS NULL ORDER BY name").all<TemplateRow>();
    return c.json({ templates: results.map(templateOut) });
  })
  // A template's card in Settings: the paper it prints, drawn with the sample invoice (src/invoices/sample.ts)
  // from the default profile, by the same renderer as real invoices. Admin and Accounts, as the routes that change templates.
  .get("/templates/:id/sample", BILLING_MANAGERS, async (c) => {
    const row = await c.env.DB.prepare("SELECT id, name, layout, title, options, is_default FROM invoice_templates WHERE id = ? AND archived_at IS NULL")
      .bind(c.req.param("id"))
      .first<TemplateRow>();
    if (!row) throw notFound();
    const template = templateOut(row);
    const issuer = await sampleIssuer(c.env);
    const html = renderInvoiceHtml(sampleInvoiceView({ layout: template.layout as TemplateLayout, title: template.title, options: template.options }, issuer), { phoneRules: "never" });
    // The app frames it with sandbox="allow-same-origin" and no scripts, so it can read the paper's height. The
    // fonts' own origin is named as well as 'self', which an older opaque-origin frame didn't match. Everything else stays as strict as the invoice preview.
    const csp = INVOICE_HTML_HEADERS["Content-Security-Policy"]
      .replace("frame-ancestors 'none'", "frame-ancestors 'self'")
      .replace("font-src 'self'", `font-src 'self' ${new URL(c.env.APP_ORIGIN).origin}`);
    return new Response(html, { headers: { ...INVOICE_HTML_HEADERS, "Content-Security-Policy": csp, "Cache-Control": "private, no-store" } });
  })
  .post("/templates", BILLING_MANAGERS, async (c) => {
    const body = await parseJson(c, TemplateBody);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    const statements = body.isDefault ? [clearDefault(c.env.DB, "invoice_templates")] : [];
    statements.push(
      c.env.DB.prepare("INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(
        id,
        body.name,
        body.layout,
        body.title,
        JSON.stringify(body.options),
        body.isDefault ? 1 : 0,
        now,
        now,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.template_added", objectType: "invoice_template", objectId: id, detail: { name: body.name } }),
    );
    await c.env.DB.batch(statements);
    return c.json({ id }, 201);
  })
  .patch("/templates/:id", BILLING_MANAGERS, async (c) => {
    const body = await parseJson(c, TemplateBody.partial());
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare("SELECT id, name, layout, title, options, is_default FROM invoice_templates WHERE id = ? AND archived_at IS NULL").bind(id).first<TemplateRow>();
    if (!row) throw notFound();
    const next = { ...templateOut(row), ...body };
    const statements = body.isDefault ? [clearDefault(c.env.DB, "invoice_templates")] : [];
    statements.push(
      c.env.DB.prepare("UPDATE invoice_templates SET name = ?, layout = ?, title = ?, options = ?, is_default = ?, updated_at = ? WHERE id = ?").bind(
        next.name,
        next.layout,
        next.title,
        JSON.stringify(next.options),
        next.isDefault ? 1 : 0,
        nowIso(),
        id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.template_updated", objectType: "invoice_template", objectId: id, detail: { fields: Object.keys(body) } }),
    );
    await c.env.DB.batch(statements);
    return c.json({ ok: true });
  })
  .delete("/templates/:id", BILLING_MANAGERS, async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const row = await c.env.DB.prepare("SELECT is_default FROM invoice_templates WHERE id = ? AND archived_at IS NULL").bind(id).first<{ is_default: number }>();
    if (!row) throw notFound();
    if (row.is_default === 1) throw new AppError(409, "default_template", "Make another template the default first.");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE invoice_templates SET archived_at = ? WHERE id = ?").bind(nowIso(), id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "billing.template_removed", objectType: "invoice_template", objectId: id }),
    ]);
    return c.json({ ok: true });
  });

export { IMAGE_SLOTS };
