import { notFound } from "../crm/common";
import { canSeeRecord, scopeFilter, visibleFilter } from "../crm/visibility";
import { type BusinessProfile, getBusinessProfile, getBusinessProfileForDeal } from "../invoices/billing-settings";
import { formatAmount } from "../invoices/render";
import { DAY } from "../lib/time";
import { getTimeZone } from "../settings-repo";
import { type RouteRole, type RouteStatus, openRows } from "../routing/engine";
import type { MergeValues } from "./merge";
import { remainingPlaceholders } from "./merge";
import { dealPriceTable } from "./price-table";

/** Signer links and the document itself stop working this long after Send (design §8); {{valid_until}} is that day. */
export const DOCUMENT_LIFETIME_DAYS = 30;

export type DocumentStatus = "draft" | "sent" | "partially_signed" | "completed" | "declined" | "voided" | "expired";
export type SubjectType = "lead" | "contact" | "deal";

export interface DocumentOptions {
  /** Days between reminder emails to whoever's step is open. 0 = no reminders. */
  remindEveryDays: number;
  /** Put the company seal on the signature of our countersigner, when they may apply it. */
  needsSeal: boolean;
  onComplete: { stageId?: string | null; createTask?: boolean; offerInvoice?: boolean };
}

export const DEFAULT_DOCUMENT_OPTIONS: DocumentOptions = { remindEveryDays: 3, needsSeal: false, onComplete: {} };

export function parseOptions(raw: string): DocumentOptions {
  const parsed = JSON.parse(raw || "{}") as Partial<DocumentOptions>;
  return { ...DEFAULT_DOCUMENT_OPTIONS, ...parsed, onComplete: { ...(parsed.onComplete ?? {}) } };
}

export interface DocumentRow {
  id: string;
  template_version_id: string | null;
  subject_type: SubjectType;
  subject_id: string;
  title: string;
  type_label: string;
  /** The business profile it was sent from (migration 0021); NULL while a draft, which follows its deal. */
  business_id: string | null;
  status: DocumentStatus;
  body_markdown: string;
  route_draft: string;
  options: string;
  original_key: string | null;
  original_sha256: string | null;
  final_key: string | null;
  final_sha256: string | null;
  sender_id: string | null;
  sent_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  last_reminded_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
}

/** One route row of a document, as stored in route_recipients. */
export interface DocRouteRow {
  id: string;
  step: number;
  role: RouteRole;
  user_id: string | null;
  email: string;
  name: string;
  status: RouteStatus;
  acted_by: string | null;
  note: string;
  acted_at: string | null;
  token_hash: string | null;
  typed_name: string;
  signature_image: string | null;
  created_at: string;
}

/**
 * The route as the sender sets it on a draft. Approve rows name one of our users (or none: any approver);
 * sign and copy rows carry an email and name, plus the user id when it's one of us (our countersigner).
 */
export interface RouteDraftRow {
  role: RouteRole;
  step: number;
  userId: string | null;
  email: string;
  name: string;
}

export async function loadDocument(db: D1Database, id: string): Promise<DocumentRow> {
  const row = await db.prepare("SELECT * FROM documents WHERE id = ?").bind(id).first<DocumentRow>();
  if (!row) throw notFound();
  return row;
}

/**
 * The live route: the rows written by the latest Send (they carry its sent_at as created_at). Rows of earlier
 * rounds, a Return and what it cancelled, stay in the table for the record but never count again.
 */
export async function loadDocRoute(db: D1Database, documentId: string): Promise<DocRouteRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, step, role, user_id, email, name, status, acted_by, note, acted_at, token_hash, typed_name, signature_image, created_at
         FROM route_recipients
        WHERE subject_type = 'document' AND subject_id = ? AND created_at >= COALESCE((SELECT sent_at FROM documents WHERE id = ?), '')
        ORDER BY step, created_at, id`,
    )
    .bind(documentId, documentId)
    .all<DocRouteRow>();
  return results;
}

/**
 * A route row without the drawn signature (a data URL of up to hundreds of KB) and the signer's link hash.
 * Lists, status lines and the signer's pages only need who, what and when; only the final PDF needs the image.
 */
export type DocRouteSummaryRow = Omit<DocRouteRow, "signature_image" | "token_hash">;

const ROUTE_SUMMARY_COLUMNS = "r.id, r.step, r.role, r.user_id, r.email, r.name, r.status, r.acted_by, r.note, r.acted_at, r.typed_name, r.created_at";

/** loadDocRoute's live rows, light: see DocRouteSummaryRow. */
export async function loadDocRouteSummary(db: D1Database, documentId: string): Promise<DocRouteSummaryRow[]> {
  return (await loadDocRouteSummaries(db, [documentId])).get(documentId) ?? [];
}

/**
 * The live route of many documents in one query, keyed by document id (every id is in the map, empty when it has
 * no rows). The ids go in as one JSON array, so a long list never runs into D1's limit on bound parameters.
 */
export async function loadDocRouteSummaries(db: D1Database, documentIds: readonly string[]): Promise<Map<string, DocRouteSummaryRow[]>> {
  const byDocument = new Map<string, DocRouteSummaryRow[]>(documentIds.map((id) => [id, []]));
  if (documentIds.length === 0) return byDocument;
  const { results } = await db
    .prepare(
      `SELECT r.subject_id, ${ROUTE_SUMMARY_COLUMNS}
         FROM route_recipients r JOIN documents d ON d.id = r.subject_id
        WHERE r.subject_type = 'document' AND r.subject_id IN (SELECT value FROM json_each(?)) AND r.created_at >= COALESCE(d.sent_at, '')
        ORDER BY r.subject_id, r.step, r.created_at, r.id`,
    )
    .bind(JSON.stringify(documentIds))
    .all<DocRouteSummaryRow & { subject_id: string }>();
  for (const { subject_id, ...row } of results) byDocument.get(subject_id)?.push(row);
  return byDocument;
}

export interface SubjectInfo {
  type: SubjectType;
  id: string;
  name: string;
  ownerId: string | null;
  dealId: string | null;
  companyId: string | null;
  contactId: string | null;
  leadId: string | null;
}

interface SubjectFacts {
  info: SubjectInfo;
  values: MergeValues;
  /** The person who'd sign for the client: deal primary contact, the contact, or the lead. */
  signer: { name: string; email: string } | null;
}

const fullName = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(" ").trim();

/** Reads the record a document is about, for scope checks, merge fields and the default route. */
export async function subjectFacts(db: D1Database, type: SubjectType, id: string): Promise<SubjectFacts> {
  if (type === "deal") {
    const deal = await db
      .prepare(
        `SELECT d.id, d.name, d.amount, d.currency, d.owner_id, d.company_id, d.primary_contact_id, co.name AS company_name, co.address AS company_address,
                c.first_name, c.last_name, c.email, p.start_date, p.planned_end
           FROM deals d LEFT JOIN companies co ON co.id = d.company_id LEFT JOIN contacts c ON c.id = d.primary_contact_id
           LEFT JOIN deal_pocs p ON p.deal_id = d.id
          WHERE d.id = ? AND d.archived_at IS NULL`,
      )
      .bind(id)
      .first<{
        id: string;
        name: string;
        amount: number;
        currency: string;
        owner_id: string | null;
        company_id: string | null;
        primary_contact_id: string | null;
        company_name: string | null;
        company_address: string | null;
        first_name: string | null;
        last_name: string | null;
        email: string | null;
        start_date: string | null;
        planned_end: string | null;
      }>();
    if (!deal) throw notFound();
    const contactName = fullName(deal.first_name, deal.last_name);
    return {
      info: { type, id, name: deal.name, ownerId: deal.owner_id, dealId: deal.id, companyId: deal.company_id, contactId: deal.primary_contact_id, leadId: null },
      values: {
        "client.company": deal.company_name ?? "",
        "client.contact_name": contactName,
        "client.address": deal.company_address ?? "",
        "deal.name": deal.name,
        "deal.amount": deal.amount > 0 ? `${deal.currency} ${formatAmount(deal.amount, deal.currency)}` : "",
        "poc.start": deal.start_date ?? "",
        "poc.end": deal.planned_end ?? "",
      },
      signer: deal.email ? { name: contactName, email: deal.email } : null,
    };
  }
  if (type === "contact") {
    const contact = await db
      .prepare(
        `SELECT c.id, c.first_name, c.last_name, c.email, c.owner_id, c.company_id, co.name AS company_name, co.address AS company_address
           FROM contacts c LEFT JOIN companies co ON co.id = c.company_id WHERE c.id = ? AND c.archived_at IS NULL`,
      )
      .bind(id)
      .first<{ id: string; first_name: string; last_name: string; email: string | null; owner_id: string | null; company_id: string | null; company_name: string | null; company_address: string | null }>();
    if (!contact) throw notFound();
    const name = fullName(contact.first_name, contact.last_name);
    return {
      info: { type, id, name: name || contact.email || "Contact", ownerId: contact.owner_id, dealId: null, companyId: contact.company_id, contactId: contact.id, leadId: null },
      values: { "client.company": contact.company_name ?? "", "client.contact_name": name, "client.address": contact.company_address ?? "" },
      signer: contact.email ? { name, email: contact.email } : null,
    };
  }
  const lead = await db
    .prepare("SELECT id, name, email, company_name, owner_id FROM leads WHERE id = ? AND archived_at IS NULL")
    .bind(id)
    .first<{ id: string; name: string; email: string | null; company_name: string; owner_id: string | null }>();
  if (!lead) throw notFound();
  return {
    info: { type, id, name: lead.name || lead.email || "Lead", ownerId: lead.owner_id, dealId: null, companyId: null, contactId: null, leadId: lead.id },
    values: { "client.company": lead.company_name, "client.contact_name": lead.name },
    signer: lead.email ? { name: lead.name, email: lead.email } : null,
  };
}

/**
 * The facts as a person limited to `related` may see them: a contact's company they can't see gives no name or
 * address to fill in, as the contact page shows no company. A deal's company is always seen by whoever sees the deal.
 */
export async function factsSeenBy(db: D1Database, facts: SubjectFacts, related: string | null): Promise<SubjectFacts> {
  if (!related || !facts.info.companyId || (await canSeeRecord(db, related, "companies", facts.info.companyId))) return facts;
  return { ...facts, values: { ...facts.values, "client.company": "", "client.address": "" } };
}

/** "4 December 2026" in the workspace's time zone. */
export function todayLabel(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "long", year: "numeric" }).format(now);
}

/**
 * The business profile a document is from. Once sent, the one frozen on it at Send, so a later change to its
 * deal never puts another entity's seal or name on it. A draft follows its deal's, or the default for a document
 * about a contact or lead.
 */
export function profileForDocument(db: D1Database, doc: Pick<DocumentRow, "subject_type" | "subject_id" | "status" | "business_id">): Promise<BusinessProfile> {
  if (doc.status !== "draft" && doc.business_id) return getBusinessProfile(db, doc.business_id);
  return doc.subject_type === "deal" ? getBusinessProfileForDeal(db, doc.subject_id) : getBusinessProfile(db);
}

/**
 * Every merge value for one document: our business profile, the record, its price table, today, the day a link
 * sent now expires, and the sender. The price table is read here, not in subjectFacts, which every scope check runs.
 */
export async function mergeValuesFor(db: D1Database, facts: SubjectFacts, senderName: string, now = new Date()): Promise<MergeValues> {
  // A deal's document speaks for the deal's business profile; one about a contact or lead, for the default.
  const [profile, timeZone, priceTable] = await Promise.all([getBusinessProfileForDeal(db, facts.info.dealId), getTimeZone(db), dealPriceTable(db, facts.info.dealId)]);
  return {
    ...facts.values,
    "company.legal_name": profile.legalName || profile.tradingName,
    "company.address": [profile.address, profile.country].filter(Boolean).join("\n"),
    "deal.products": priceTable,
    today: todayLabel(timeZone, now),
    valid_until: todayLabel(timeZone, new Date(now.getTime() + DOCUMENT_LIFETIME_DAYS * DAY)),
    "sender.name": senderName,
  };
}

export function parseRouteDraft(raw: string): RouteDraftRow[] {
  return JSON.parse(raw || "[]") as RouteDraftRow[];
}

/**
 * Where a live document is: an approve row is open ("Waiting for approval") or a sign row is ("Signing").
 * Null for anything not out for signing. The status column alone can't tell the two apart.
 */
export type DocumentPhase = "approval" | "signing" | null;

export function documentPhase(status: DocumentStatus, route: readonly DocRouteSummaryRow[]): DocumentPhase {
  if (status !== "sent" && status !== "partially_signed") return null;
  return openRows(route).some((r) => r.role === "approve") ? "approval" : "signing";
}

/**
 * The document as the app API shows it. `missing` defaults to every {{…}} in the text; the detail endpoint
 * passes the narrower list the record can't fill (a draft keeps its fields until Send fills them).
 */
export function documentJson(row: DocumentRow, extra: { subjectName?: string; senderName?: string | null; phase?: DocumentPhase; missing?: string[] } = {}) {
  return {
    id: row.id,
    title: row.title,
    typeLabel: row.type_label,
    status: row.status,
    phase: extra.phase ?? null,
    subject: { type: row.subject_type, id: row.subject_id, name: extra.subjectName ?? null },
    body: row.body_markdown,
    route: parseRouteDraft(row.route_draft),
    options: parseOptions(row.options),
    missing: row.status === "draft" ? (extra.missing ?? remainingPlaceholders(row.body_markdown)) : [],
    originalSha256: row.original_sha256,
    finalSha256: row.final_sha256,
    hasPdf: row.final_key !== null || row.original_key !== null,
    sender: extra.senderName ?? null,
    sentAt: row.sent_at,
    completedAt: row.completed_at,
    expiresAt: row.expires_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Whether a deal may get an invoice before it's won: a completed document from a template that offers it. */
export async function documentOffersInvoice(db: D1Database, dealId: string): Promise<boolean> {
  const { results } = await db.prepare("SELECT options FROM documents WHERE subject_type = 'deal' AND subject_id = ? AND status = 'completed'").bind(dealId).all<{ options: string }>();
  return results.some((r) => parseOptions(r.options).onComplete.offerInvoice === true);
}

/**
 * Signers' job titles for the paper's signature block (mock sigBlock: "Halima Rahman, Head of Risk"), keyed by
 * lowercase email. From the contact with that email, else a lead's. People who use the CRM have no job title,
 * so our own signers print their name alone.
 *
 * `viewerOwnerScope` is the reader's ownerScope (src/crm/visibility.ts), or null for no limit. The route's emails
 * are typed by the person editing the draft, so without it a limited Sales rep could add another rep's contact
 * as a signer and read that hidden contact's title. Leads and contacts outside the scope give no title. Pages
 * for outside signers pass null: the route there was set by the sender, not by the person reading it.
 */
export async function signerJobTitles(db: D1Database, emails: readonly string[], viewerOwnerScope: string | null = null): Promise<Map<string, string>> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const titles = new Map<string, string>();
  if (wanted.length === 0) return titles;
  const marks = wanted.map(() => "?").join(", ");
  const scope = scopeFilter(viewerOwnerScope, "owner_id");
  const leadScope = visibleFilter(viewerOwnerScope, "leads", "l");
  const [leads, contacts] = await Promise.all([
    db
      .prepare(`SELECT l.email, l.title FROM leads l WHERE l.email IN (${marks}) AND l.title != ''${leadScope.sql} ORDER BY l.created_at`)
      .bind(...wanted, ...leadScope.binds)
      .all<{ email: string; title: string }>(),
    db
      .prepare(`SELECT email, title FROM contacts WHERE email IN (${marks}) AND title != ''${scope.sql}`)
      .bind(...wanted, ...scope.binds)
      .all<{ email: string; title: string }>(),
  ]);
  // Contacts last, so a contact's title wins over a lead's with the same email.
  for (const row of [...leads.results, ...contacts.results]) titles.set(row.email, row.title);
  return titles;
}
