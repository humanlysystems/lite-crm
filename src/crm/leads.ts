import { auditStatement } from "../audit";
import { newId } from "../lib/ids";
import { DAY, iso, nowIso } from "../lib/time";
import { type OwnerColumns, ownerJson } from "./common";
import { type CustomValues, parseCustomValues, serialiseCustomValues } from "./custom-fields";
import { parseTeam, teamJsonColumn } from "./teams";
import { emailDomain, isFreeMailDomain, normaliseEmail } from "./normalise";

export const OPEN_STATUSES = ["new", "working", "qualified"] as const;
export const OPEN_STATUS_SQL = `status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(", ")})`;

export interface LeadRow extends OwnerColumns {
  id: string;
  name: string;
  email: string | null;
  phone: string;
  company_name: string;
  title: string;
  message: string;
  status: string;
  source_site: string;
  source_form: string;
  source_channel: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_term: string;
  utm_content: string;
  referrer: string;
  landing_page: string;
  consent: string;
  extra: string;
  custom_values: string;
  matched_contact_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  archived_at: string | null;
  /** JSON array of the team (lead_team), oldest first: [{ id, name, email, role }]. */
  team_json: string;
  owner_role: string | null;
}

export const LEAD_SELECT = `SELECT l.*, o.name AS owner_name, o.email AS owner_email, o.role AS owner_role, ${teamJsonColumn("leads", "l")}
  FROM leads l LEFT JOIN users o ON o.id = l.owner_id`;

export function leadJson(row: LeadRow) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    companyName: row.company_name,
    title: row.title,
    message: row.message,
    status: row.status,
    owner: ownerJson(row),
    /** The owner's main role, for the Team box's owner row. */
    ownerRole: row.owner_id ? row.owner_role : null,
    team: parseTeam(row),
    source: {
      site: row.source_site,
      form: row.source_form,
      channel: row.source_channel,
      utmSource: row.utm_source,
      utmMedium: row.utm_medium,
      utmCampaign: row.utm_campaign,
      utmTerm: row.utm_term,
      utmContent: row.utm_content,
      referrer: row.referrer,
      landingPage: row.landing_page,
    },
    consent: row.consent,
    // Unmapped fields from intake (Plan 5). `raw` stays server-side: it can be large and is for support, not the UI.
    extra: JSON.parse(row.extra || "{}") as Record<string, string>,
    /** Custom field values by field id (src/crm/custom-fields.ts). */
    custom: parseCustomValues(row.custom_values),
    matchedContactId: row.matched_contact_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

/** Everything a lead can arrive with. Plan 5 intake (forms, API, hooks, email) fills the source fields. */
export interface NewLead {
  name: string;
  email: string | null;
  phone: string;
  companyName: string;
  title: string;
  message: string;
  ownerId: string | null;
  source: Partial<Record<"site" | "form" | "channel" | "utmSource" | "utmMedium" | "utmCampaign" | "utmTerm" | "utmContent" | "referrer" | "landingPage", string>>;
  consent: string;
  /** Submitted fields no lead column took (Plan 5 intake). */
  extra?: Record<string, string>;
  /** Custom field values by field id, already checked. */
  customValues?: CustomValues;
  /** Intake: everything submitted beyond the lead columns, custom field values included, for a resubmission's note. */
  submittedExtra?: Record<string, string>;
  /** The original submission, kept as received so nothing a source sent is ever lost. */
  raw?: unknown;
  /** Id of the form, API key or hook it came through (Plan 5), for per-source counts. */
  intakeRef?: string;
}

export type CreateLeadResult = { leadId: string; deduped: false } | { leadId: string; deduped: true };

const RESUBMIT_WINDOW_MS = DAY;

/**
 * The one way a lead is created, by hand now and by every intake source from Plan 5, so the dedupe rules
 * (design §3) apply the same everywhere:
 *  1. Same email, open lead created in the last 24 h → no new lead; the submission is appended to that
 *     lead as a note. Skipped when `mergeRecentRepeat` is false: a lead typed in by hand is always new.
 *  2. Email matches a live contact → the lead links to it (matched_contact_id). Never merged.
 *  3. (At read time) the email domain suggests a company; see suggestedCompanyFor.
 *
 * Two identical submissions in the same instant can both pass rule 1 and create two leads; accepted, since
 * the cost is one duplicate a person can archive, and preventing it would need a lock D1 doesn't offer.
 */
export async function createLead(db: D1Database, input: NewLead, actorId: string | null, options: { mergeRecentRepeat?: boolean } = {}): Promise<CreateLeadResult> {
  const email = normaliseEmail(input.email);
  const now = new Date();

  if (email && options.mergeRecentRepeat !== false) {
    const recent = await db
      .prepare(`SELECT id FROM leads WHERE email = ? AND ${OPEN_STATUS_SQL} AND archived_at IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
      .bind(email, iso(new Date(now.getTime() - RESUBMIT_WINDOW_MS)))
      .first<{ id: string }>();
    if (recent) {
      await appendResubmission(db, recent.id, input, actorId);
      return { leadId: recent.id, deduped: true };
    }
  }

  const matched = email
    ? await db.prepare("SELECT id FROM contacts WHERE email = ? AND archived_at IS NULL").bind(email).first<{ id: string }>()
    : null;

  const id = newId(now);
  const at = iso(now);
  const s = input.source;
  await db.batch([
    db
      .prepare(
        `INSERT INTO leads (id, name, email, phone, company_name, title, message, owner_id,
           source_site, source_form, source_channel, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
           referrer, landing_page, consent, extra, custom_values, raw, intake_ref, matched_contact_id, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.name,
        email,
        input.phone,
        input.companyName,
        input.title,
        input.message,
        input.ownerId,
        s.site ?? "",
        s.form ?? "",
        s.channel ?? "",
        s.utmSource ?? "",
        s.utmMedium ?? "",
        s.utmCampaign ?? "",
        s.utmTerm ?? "",
        s.utmContent ?? "",
        s.referrer ?? "",
        s.landingPage ?? "",
        input.consent,
        JSON.stringify(input.extra ?? {}),
        serialiseCustomValues(input.customValues ?? {}),
        JSON.stringify(input.raw ?? {}),
        input.intakeRef ?? null,
        matched?.id ?? null,
        at,
        at,
        actorId,
        actorId,
      ),
    auditStatement(db, {
      actorId,
      action: "lead.created",
      objectType: "lead",
      objectId: id,
      // `form` lets the timeline read "Submitted demo request on acmelabs.example", as in the mock.
      detail: {
        via: s.site || "manual",
        ...(s.form ? { form: s.form } : {}),
        ...(input.ownerId ? { owner: { from: null, to: input.ownerId } } : {}),
      },
    }),
  ]);
  return { leadId: id, deduped: false };
}

async function appendResubmission(db: D1Database, leadId: string, input: NewLead, actorId: string | null): Promise<void> {
  const at = nowIso();
  const via = [input.source.site, input.source.form].filter(Boolean).join(" ");
  await db
    .prepare(
      `INSERT INTO activities (id, type, subject, body, lead_id, created_at, updated_at, created_by, updated_by)
       VALUES (?, 'note', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(newId(), via ? `Submitted again via ${via}` : "Submitted again", resubmissionBody(input), leadId, at, at, actorId, actorId)
    .run();
}

/** The repeat's message, then its extra fields (a form's subject, say), so a second enquiry loses nothing. */
function resubmissionBody(input: NewLead): string {
  const extras = Object.entries(input.submittedExtra ?? input.extra ?? {}).map(([key, value]) => `${key}: ${value}`);
  return [input.message, ...extras].filter(Boolean).join("\n");
}

/** Design §3 rule 3: a live company whose domain is the lead's email domain, unless it's a free-mail domain. */
/** `ownerScope` limits the suggestion to companies the reader may open (null: any company). */
export async function suggestedCompanyFor(db: D1Database, email: string | null, ownerScope: string | null = null): Promise<{ id: string; name: string } | null> {
  const domain = emailDomain(email);
  if (!domain || isFreeMailDomain(domain)) return null;
  const scoped = ownerScope ? " AND owner_id = ?" : "";
  return db
    .prepare(`SELECT id, name FROM companies WHERE domain = ? AND archived_at IS NULL${scoped}`)
    .bind(domain, ...(ownerScope ? [ownerScope] : []))
    .first<{ id: string; name: string }>();
}
