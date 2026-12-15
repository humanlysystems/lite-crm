import { auditStatement } from "../audit";
import { loadCustomFields, valuesByName } from "../crm/custom-fields";
import { hmacSha256Hex } from "../lib/crypto";

/**
 * Privacy requests: everything the CRM holds about one email address, found, downloaded or erased.
 *
 * The address is matched on leads, contacts, the bill-to email of invoices, document signers, and (through the
 * lead or contact) notes and intake emails. Invoices and documents are records the business has to keep: they
 * are listed and downloaded, never erased. Erasing deletes rather than archives, so nothing is left to restore
 * in the app. Backups made before the erasure keep it until they expire, and restoring one erases it again
 * (src/backups/restore.ts); the database's own restore points keep it for their retention period (Trust page).
 */

/** Rows of this person's leads and contacts, as subqueries; every statement binds the address once per use. */
const LEAD_IDS = "SELECT id FROM leads WHERE email = ?";
const CONTACT_IDS = "SELECT id FROM contacts WHERE email = ?";
// An email sent from the CRM also matches by the address it went to, so it is found even after the lead's or
// contact's address changed.
const ACTIVITY_WHERE = `lead_id IN (${LEAD_IDS}) OR contact_id IN (${CONTACT_IDS}) OR sent_to = ?`;
const DEAL_WHERE = `id IN (SELECT deal_id FROM deal_contacts WHERE contact_id IN (${CONTACT_IDS})) OR primary_contact_id IN (${CONTACT_IDS}) OR source_lead_id IN (${LEAD_IDS})`;
const INVOICE_WHERE = `contact_id IN (${CONTACT_IDS}) OR lower(json_extract(bill_to, '$.email')) = ?`;
const DOCUMENT_WHERE = `(subject_type = 'lead' AND subject_id IN (${LEAD_IDS})) OR (subject_type = 'contact' AND subject_id IN (${CONTACT_IDS}))
  OR id IN (SELECT subject_id FROM route_recipients WHERE subject_type = 'document' AND lower(email) = ?)`;

const binds = (email: string, times: number) => Array<string>(times).fill(email);

export interface SubjectSummary {
  email: string;
  leads: { id: string; name: string; status: string; createdAt: string }[];
  contacts: { id: string; name: string; title: string; companyName: string }[];
  activities: number;
  intakeEmails: number;
  deals: { id: string; name: string }[];
  invoices: { id: string; number: string | null; status: string; sentAt: string | null }[];
  documents: { id: string; title: string; status: string; completedAt: string | null }[];
}

export type ErasedCounts = { leads: number; contacts: number; activities: number; intakeEmails: number; deals: number; invoices: number; documents: number };

/**
 * The address as audit entries hold it: keyed with AUTH_SECRET, so the log can match a later request without
 * keeping the address, and someone reading the log alone can't test guessed addresses against it.
 */
export const emailHash = (secret: string, email: string) => hmacSha256Hex(secret, `privacy:${email}`);

/** R2 deletes at most 1000 keys per call. */
const R2_DELETE_BATCH = 1000;

export async function summariseSubject(db: D1Database, email: string): Promise<SubjectSummary> {
  const [leads, contacts, activities, deals, invoices, documents, mailKeys] = await Promise.all([
    db.prepare("SELECT id, name, status, created_at AS createdAt FROM leads WHERE email = ? ORDER BY created_at").bind(email).all<SubjectSummary["leads"][number]>(),
    db
      .prepare(
        `SELECT c.id, trim(c.first_name || ' ' || c.last_name) AS name, c.title, coalesce(co.name, '') AS companyName
         FROM contacts c LEFT JOIN companies co ON co.id = c.company_id WHERE c.email = ? ORDER BY c.created_at`,
      )
      .bind(email)
      .all<SubjectSummary["contacts"][number]>(),
    db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE ${ACTIVITY_WHERE}`).bind(...binds(email, 3)).first<{ n: number }>(),
    db.prepare(`SELECT id, name FROM deals WHERE ${DEAL_WHERE} ORDER BY created_at`).bind(...binds(email, 3)).all<SubjectSummary["deals"][number]>(),
    db
      .prepare(`SELECT id, number, status, sent_at AS sentAt FROM invoices WHERE ${INVOICE_WHERE} ORDER BY created_at`)
      .bind(...binds(email, 2))
      .all<SubjectSummary["invoices"][number]>(),
    db
      .prepare(`SELECT id, title, status, completed_at AS completedAt FROM documents WHERE ${DOCUMENT_WHERE} ORDER BY created_at`)
      .bind(...binds(email, 3))
      .all<SubjectSummary["documents"][number]>(),
    intakeEmailKeys(db, email),
  ]);
  return {
    email,
    leads: leads.results,
    contacts: contacts.results,
    activities: activities?.n ?? 0,
    intakeEmails: mailKeys.length,
    deals: deals.results,
    invoices: invoices.results,
    documents: documents.results,
  };
}

/**
 * R2 keys of the raw messages this person sent to the intake address: kept on the lead a message made
 * (raw.r2Key) and on activities logged from mail (source_ref "email:<key>").
 */
async function intakeEmailKeys(db: D1Database, email: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT json_extract(raw, '$.r2Key') AS key FROM leads WHERE email = ? AND json_extract(raw, '$.r2Key') IS NOT NULL
       UNION SELECT substr(source_ref, 7) FROM activities WHERE source_ref LIKE 'email:%' AND (${ACTIVITY_WHERE})`,
    )
    .bind(...binds(email, 4))
    .all<{ key: string }>();
  return results.map((r) => r.key).filter((key) => key.startsWith("mail/"));
}

/** R2 keys of the files kept on the subject's leads (meeting minutes and the like). */
/**
 * Every stored file under the person's leads, found by key prefix rather than from lead_files: an object whose row was
 * never written (a failed upload) or already removed (a failed delete) is still the person's and still erased.
 */
async function leadFileKeys(db: D1Database, files: R2Bucket, email: string): Promise<string[]> {
  const { results } = await db.prepare(LEAD_IDS).bind(email).all<{ id: string }>();
  const keys: string[] = [];
  for (const { id } of results) {
    let cursor: string | undefined;
    do {
      const page = await files.list({ prefix: `lead-files/${id}/`, cursor });
      keys.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return keys;
}

const parsed = (json: string | null | undefined) => {
  try {
    return JSON.parse(json || "{}") as unknown;
  } catch {
    return json; // A cell that isn't JSON is downloaded as the text it is.
  }
};

/** The download: every row the summary counts, as stored, with custom field values under their names. */
export async function exportSubject(db: D1Database, files: R2Bucket, email: string): Promise<Record<string, unknown>> {
  const [leadFields, contactFields] = await Promise.all([loadCustomFields(db, "leads"), loadCustomFields(db, "contacts")]);
  const all = async (sql: string, count: number) => (await db.prepare(sql).bind(...binds(email, count)).all<Record<string, string | null>>()).results;
  const [leads, contacts, activities, deals, invoices, documents, keys, leadFiles] = await Promise.all([
    all("SELECT * FROM leads WHERE email = ?", 1),
    all("SELECT * FROM contacts WHERE email = ?", 1),
    all(`SELECT id, type, subject, body, due_at, done_at, sent_to, email_direction, email_party, attachment_names, lead_id, contact_id, deal_id, created_at FROM activities WHERE ${ACTIVITY_WHERE} ORDER BY created_at`, 3),
    all(`SELECT id, name FROM deals WHERE ${DEAL_WHERE} ORDER BY created_at`, 3),
    all(`SELECT id, kind, number, status, currency, issue_date, due_date, bill_to, snapshot, total_minor, sent_at FROM invoices WHERE ${INVOICE_WHERE}`, 2),
    all(`SELECT id, title, type_label, status, body_markdown, sent_at, completed_at FROM documents WHERE ${DOCUMENT_WHERE}`, 3),
    intakeEmailKeys(db, email),
    all(`SELECT lead_id, id, name, kind, size, created_at FROM lead_files WHERE lead_id IN (${LEAD_IDS}) ORDER BY created_at`, 1),
  ]);
  const intakeEmails = await Promise.all(
    keys.map(async (key) => ({ key, text: (await (await files.get(key))?.text()) ?? "(The original message is no longer stored.)" })),
  );
  return {
    email,
    exportedAt: new Date().toISOString(),
    // Files are listed by name and size; each one downloads from the lead in the app.
    leads: leads.map(({ custom_values, extra, raw, ...lead }) => ({
      ...lead,
      extra: parsed(extra),
      raw: parsed(raw),
      customFields: valuesByName(leadFields, custom_values ?? "{}"),
      files: leadFiles.filter((f) => f.lead_id === lead.id).map(({ lead_id: _leadId, ...file }) => file),
    })),
    contacts: contacts.map(({ custom_values, source_json, ...contact }) => ({ ...contact, source: parsed(source_json), customFields: valuesByName(contactFields, custom_values ?? "{}") })),
    activities,
    deals,
    intakeEmails,
    invoices: invoices.map(({ bill_to, snapshot, ...invoice }) => ({ ...invoice, billTo: parsed(bill_to), snapshot: parsed(snapshot) })),
    documents,
  };
}

/**
 * Deletes the person's leads, contacts, their notes, tasks and calls, intake emails and the webhook deliveries
 * that carried them, and unlinks them from deals, invoices and other leads. One D1 batch, so it all commits or
 * none of it does. The raw messages in R2 go first: the rows hold their only keys, so if an R2 delete fails the
 * rows are still there and the erase can be run again. The audit entry rides in the same batch.
 */
export async function eraseSubject(db: D1Database, files: R2Bucket, secret: string, email: string, actorId: string): Promise<ErasedCounts> {
  const summary = await summariseSubject(db, email);
  const mailKeys = await intakeEmailKeys(db, email);
  const fileKeys = await leadFileKeys(db, files, email);
  const erased: ErasedCounts = {
    leads: summary.leads.length,
    contacts: summary.contacts.length,
    activities: summary.activities,
    intakeEmails: mailKeys.length,
    deals: summary.deals.length,
    invoices: summary.invoices.length,
    documents: summary.documents.length,
  };
  const run = (sql: string, count: number) => db.prepare(sql).bind(...binds(email, count));
  // A delivery body names the lead or contact by id, and may quote the address itself. Each is matched as a whole
  // JSON string ("…"), so "sam@acme.co" never matches someone else's "sam@acme.com".
  const deliveryMatch = `EXISTS (SELECT 1 FROM leads l WHERE l.email = ? AND instr(payload, '"' || l.id || '"') > 0)
    OR EXISTS (SELECT 1 FROM contacts c WHERE c.email = ? AND instr(payload, '"' || c.id || '"') > 0)
    OR instr(lower(payload), '"' || ? || '"') > 0`;
  const objectKeys = [...mailKeys, ...fileKeys];
  for (let i = 0; i < objectKeys.length; i += R2_DELETE_BATCH) await files.delete(objectKeys.slice(i, i + R2_DELETE_BATCH));
  await db.batch([
    run(`DELETE FROM activities WHERE ${ACTIVITY_WHERE}`, 3),
    run(`DELETE FROM webhook_deliveries WHERE ${deliveryMatch}`, 3),
    run(`DELETE FROM lead_team WHERE lead_id IN (${LEAD_IDS})`, 1),
    run(`DELETE FROM lead_files WHERE lead_id IN (${LEAD_IDS})`, 1),
    // An API retry with the same key must not answer with the erased lead's id.
    run(`DELETE FROM idempotency_keys WHERE lead_id IN (${LEAD_IDS})`, 1),
    run(`DELETE FROM api_idempotency WHERE record_id IN (${LEAD_IDS}) OR record_id IN (${CONTACT_IDS})`, 2),
    run(`DELETE FROM deal_contacts WHERE contact_id IN (${CONTACT_IDS})`, 1),
    run(`UPDATE deals SET primary_contact_id = NULL WHERE primary_contact_id IN (${CONTACT_IDS})`, 1),
    run(`UPDATE deals SET source_lead_id = NULL WHERE source_lead_id IN (${LEAD_IDS})`, 1),
    // The kept invoice keeps the name and address it printed; only the link to the deleted contact goes.
    run(`UPDATE invoices SET contact_id = NULL WHERE contact_id IN (${CONTACT_IDS})`, 1),
    run(`UPDATE leads SET matched_contact_id = NULL WHERE matched_contact_id IN (${CONTACT_IDS})`, 1),
    run(`UPDATE leads SET converted_contact_id = NULL WHERE converted_contact_id IN (${CONTACT_IDS})`, 1),
    run("DELETE FROM leads WHERE email = ?", 1),
    run("DELETE FROM contacts WHERE email = ?", 1),
    auditStatement(db, { actorId, action: "privacy.erased", detail: { emailHash: await emailHash(secret, email), erased } }),
  ]);
  return erased;
}
