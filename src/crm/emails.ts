import { PLACEHOLDER, remainingPlaceholders } from "../documents/merge";
import { AppError } from "../lib/errors";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import { notFound } from "./common";
import { visibleColumn, visibleFilter } from "./visibility";

// Sending one email from a lead, contact, company or deal (mock email-templates, frames 1 to 4), and the fields a
// template fills. The fields use the documents' {{…}} syntax, so one rule holds everywhere: anything still in braces
// when Send is pressed blocks it.

export const EMAIL_FIELDS = ["client.first_name", "client.name", "client.company", "deal.name", "sender.name", "sender.email", "company.name"] as const;
export type EmailField = (typeof EMAIL_FIELDS)[number];
type EmailValues = Partial<Record<EmailField, string>>;

/** Emails one person may send from the CRM in 24 hours, to keep the sending address's reputation. */
export const EMAILS_PER_DAY = 100;

export type EmailRecordKind = "lead" | "contact" | "company" | "deal";

/** Who an email can go to. For a lead the id is the lead's; otherwise it is a contact's. */
export interface EmailRecipient {
  id: string;
  name: string;
  email: string;
  firstName: string;
  company: string;
}

/**
 * A contact as a recipient. The company's name is filled in only when the sender may see that company (the same
 * limit as the contact page), so {{client.company}} never names a company hidden from them. Its binds come first.
 */
function contactColumns(related: string | null): { sql: string; binds: string[] } {
  const seen = visibleColumn(related, "companies", "co");
  return {
    sql: `c.id, trim(c.first_name || ' ' || c.last_name) AS name, c.email, c.first_name AS firstName, CASE WHEN ${seen.sql} THEN COALESCE(co.name, '') ELSE '' END AS company
  FROM contacts c LEFT JOIN companies co ON co.id = c.company_id`,
    binds: seen.binds,
  };
}

/**
 * The people an email from this record can go to, each with an address: the lead itself, the contact itself, a
 * deal's contacts or a company's people. Archived contacts are left out. The record's own visibility is checked by
 * the caller.
 */
export async function emailRecipients(db: D1Database, kind: EmailRecordKind, id: string, related: string | null): Promise<EmailRecipient[]> {
  // A deal's or company's people are limited the way its page lists them (relatedScope), so no one outside that list
  // can be named, filled in or emailed from here.
  const listed = visibleFilter(related, "contacts", "c");
  const live = `c.archived_at IS NULL AND c.email IS NOT NULL AND c.email <> ''${listed.sql}`;
  const columns = contactColumns(related);
  const CONTACT_COLUMNS = columns.sql;
  const statement =
    kind === "lead"
      ? db.prepare("SELECT id, name, email, '' AS firstName, company_name AS company FROM leads WHERE id = ? AND email IS NOT NULL AND email <> ''")
      : kind === "contact"
        ? db.prepare(`SELECT ${CONTACT_COLUMNS} WHERE c.id = ? AND ${live}`)
        : kind === "deal"
          ? db.prepare(`SELECT ${CONTACT_COLUMNS} JOIN deal_contacts dc ON dc.contact_id = c.id WHERE dc.deal_id = ? AND ${live} ORDER BY dc.created_at`)
          : db.prepare(`SELECT ${CONTACT_COLUMNS} WHERE c.company_id = ? AND ${live} ORDER BY c.first_name, c.last_name`);
  const binds = kind === "lead" ? [id] : [...columns.binds, id, ...listed.binds];
  const { results } = await statement.bind(...binds).all<EmailRecipient>();
  // A lead has one name field; its first word stands in for a first name.
  return results.map((r) => ({ ...r, firstName: r.firstName || r.name.split(/\s+/)[0] || "" }));
}

/** The one recipient picked in the To row; anyone not on the record's list answers 400. */
export async function pickRecipient(db: D1Database, kind: EmailRecordKind, id: string, to: string, related: string | null): Promise<EmailRecipient> {
  const recipient = (await emailRecipients(db, kind, id, related)).find((r) => r.id === to);
  if (!recipient) throw new AppError(400, "no_recipient", "Pick someone with an email address on this record.");
  return recipient;
}

/** The values a template's fields take for this recipient, record and sender. Empty ones stay unfilled. */
export async function emailValues(db: D1Database, kind: EmailRecordKind, id: string, recipient: EmailRecipient, sender: { name: string; email: string }): Promise<EmailValues> {
  const deal = kind === "deal" ? await db.prepare("SELECT name FROM deals WHERE id = ?").bind(id).first<{ name: string }>() : null;
  return {
    "client.first_name": recipient.firstName,
    "client.name": recipient.name,
    "client.company": recipient.company,
    "deal.name": deal?.name ?? "",
    "sender.name": sender.name,
    "sender.email": sender.email,
    "company.name": (await getSetting(db, COMPANY_NAME_KEY)) ?? "",
  };
}

const isEmailField = (name: string): name is EmailField => (EMAIL_FIELDS as readonly string[]).includes(name);

/** Fills every known field that has a value; unknown and empty ones stay as {{…}} for the sender to type over. */
export function fillEmailFields(text: string, values: EmailValues): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => (isEmailField(name) && values[name]?.trim()) || whole);
}

/** Send is refused while the subject or text still holds a {{…}}, as it is for documents. */
export function assertNothingLeftToFill(subject: string, body: string): void {
  const left = remainingPlaceholders(`${subject}\n${body}`);
  if (left.length > 0) throw new AppError(400, "unfilled_fields", `Fill in ${left.map((name) => `{{${name}}}`).join(", ")} before sending.`);
}

/** Start of the window the daily limit counts. */
export const sendWindowStart = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

export interface EmailTemplateRow {
  id: string;
  name: string;
  subject: string;
  body: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  author_name: string | null;
}

export const EMAIL_TEMPLATE_SELECT = "SELECT t.*, u.name AS author_name FROM email_templates t LEFT JOIN users u ON u.id = t.created_by";

export async function loadEmailTemplate(db: D1Database, id: string): Promise<EmailTemplateRow> {
  const row = await db.prepare(`${EMAIL_TEMPLATE_SELECT} WHERE t.id = ?`).bind(id).first<EmailTemplateRow>();
  if (!row) throw notFound();
  return row;
}

/** `canEdit`: the author or an Admin (mock frame 5); everyone else sees View. */
export const emailTemplateJson = (row: EmailTemplateRow, viewer: { id: string; role: string }) => ({
  id: row.id,
  name: row.name,
  subject: row.subject,
  body: row.body,
  author: row.created_by ? { id: row.created_by, name: row.author_name ?? "" } : null,
  canEdit: row.created_by === viewer.id || viewer.role === "admin",
  updatedAt: row.updated_at,
});
