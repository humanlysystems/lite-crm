import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { notFound, requireWriter, text } from "../crm/common";
import {
  EMAILS_PER_DAY,
  type EmailRecordKind,
  assertNothingLeftToFill,
  emailRecipients,
  emailValues,
  fillEmailFields,
  loadEmailTemplate,
  pickRecipient,
  sendWindowStart,
} from "../crm/emails";
import { assertVisible, relatedScope } from "../crm/visibility";
import { sendMail } from "../email/send-mail";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { jsonCapForText, parseJson } from "../lib/validate";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import type { AppEnv } from "../types";

// Writing and sending one email from a record (mock email-templates, frames 1 to 4). The browser asks who it can go
// to, asks for a template filled for that person, and sends what the sender ended up with.

const Kind = z.enum(["lead", "contact", "company", "deal"]);
const Target = z.object({ kind: Kind, id: z.string().min(1).max(64) });
const FillBody = Target.extend({ to: z.string().min(1).max(64), templateId: z.string().min(1).max(64) });
const SendBody = Target.extend({ to: z.string().min(1).max(64), subject: text(200).min(1), body: text(10_000).min(1) });

/** A 10k-character text plus a 200-character subject, escaped worst case, is past the default 64 KB cap. */
const SEND_JSON_BYTES = jsonCapForText(10_200);

const TABLE_OF = { lead: "leads", contact: "contacts", company: "companies", deal: "deals" } as const;

/**
 * The record must be one the sender can see (404 otherwise, before anything else shows), live, and for a lead not
 * converted: the same rule as adding anything else to its timeline.
 */
async function assertCanSendFrom(c: Parameters<typeof assertVisible>[0], kind: EmailRecordKind, id: string): Promise<void> {
  await assertVisible(c, TABLE_OF[kind], id);
  const status = kind === "lead" ? "status" : "'' AS status";
  const row = await c.env.DB.prepare(`SELECT archived_at, ${status} FROM ${TABLE_OF[kind]} WHERE id = ?`).bind(id).first<{ archived_at: string | null; status: string }>();
  if (!row) throw notFound();
  if (row.archived_at) throw new AppError(409, "archived", "Restore this record before sending from it.");
  if (row.status === "converted") throw new AppError(409, "locked", "This lead has been converted. Send from the contact or deal instead.");
}

/**
 * The records the activity is written on. An email from a deal or company is also written on the contact it went
 * to, so it shows on their timeline too and erasing that person's data removes it with their other activities.
 */
function activityLinks(kind: EmailRecordKind, id: string, contactId: string) {
  return {
    lead_id: kind === "lead" ? id : null,
    contact_id: kind === "lead" ? null : contactId,
    company_id: kind === "company" ? id : null,
    deal_id: kind === "deal" ? id : null,
  };
}

/** The From name an email shows: "Marco Neri, Acme Fleet", or the company alone for someone with no name set. */
async function senderName(c: { env: Env }, sender: { name: string }): Promise<string> {
  const company = (await getSetting(c.env.DB, COMPANY_NAME_KEY)) || c.env.APP_NAME;
  return sender.name ? `${sender.name}, ${company}` : company;
}

export const emailRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWriter)

  .get("/recipients", async (c) => {
    const query = Target.safeParse({ kind: c.req.query("kind"), id: c.req.query("id") });
    if (!query.success) throw new AppError(400, "invalid_input", "Some fields are missing or not valid.");
    const { kind, id } = query.data;
    await assertCanSendFrom(c, kind, id);
    const recipients = await emailRecipients(c.env.DB, kind, id, await relatedScope(c));
    const sender = c.get("user");
    // The composer's foot says who it is from and where replies go (mock frame 1), as the send below sets them.
    return c.json({ recipients: recipients.map(({ id: recipientId, name, email }) => ({ id: recipientId, name, email })), from: await senderName(c, sender), replyTo: sender.email });
  })

  // The template's subject and text with this record's fields filled in; anything without a value stays as {{…}}.
  .post("/fill", async (c) => {
    const body = await parseJson(c, FillBody);
    await assertCanSendFrom(c, body.kind, body.id);
    const recipient = await pickRecipient(c.env.DB, body.kind, body.id, body.to, await relatedScope(c));
    const template = await loadEmailTemplate(c.env.DB, body.templateId);
    const values = await emailValues(c.env.DB, body.kind, body.id, recipient, c.get("user"));
    return c.json({ subject: fillEmailFields(template.subject, values), body: fillEmailFields(template.body, values) });
  })

  .post("/", async (c) => {
    const body = await parseJson(c, SendBody, SEND_JSON_BYTES);
    const db = c.env.DB;
    const sender = c.get("user");
    await assertCanSendFrom(c, body.kind, body.id);
    const recipient = await pickRecipient(db, body.kind, body.id, body.to, await relatedScope(c));
    assertNothingLeftToFill(body.subject, body.body);
    const id = newId();
    const now = nowIso();
    const links = activityLinks(body.kind, body.id, recipient.id);
    // The email is written down before it is sent, in one statement that also checks the daily limit, so requests in
    // parallel can't pass the limit together and a sent email always has its timeline line. A failed send removes it.
    const reserved = await db
      .prepare(
        `INSERT INTO activities (id, type, subject, body, lead_id, contact_id, company_id, deal_id, sent_to, sent_to_name, created_at, updated_at, created_by, updated_by)
         SELECT ?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT count(*) FROM activities WHERE created_by = ? AND sent_to IS NOT NULL AND created_at > ?) < ?`,
      )
      .bind(id, body.subject, body.body, links.lead_id, links.contact_id, links.company_id, links.deal_id, recipient.email, recipient.name, now, now, sender.id, sender.id, sender.id, sendWindowStart(), EMAILS_PER_DAY)
      .run();
    if (!reserved.meta.changes) {
      throw new AppError(429, "daily_limit", `You've sent ${EMAILS_PER_DAY} emails in the last 24 hours, the most one person can send. Try again later.`);
    }
    try {
      // Replies go to the sender's own mailbox, not to the CRM's sending address.
      await sendMail(c.env, {
        from: { email: c.env.MAIL_FROM, name: await senderName(c, sender) },
        replyTo: sender.email,
        to: recipient.email,
        subject: body.subject,
        text: body.body,
      });
    } catch (error) {
      await db.prepare("DELETE FROM activities WHERE id = ?").bind(id).run();
      throw error;
    }
    await auditStatement(db, { actorId: sender.id, action: "activity.created", objectType: body.kind, objectId: body.id, detail: { activityId: id, type: "email", sent: true } }).run();
    return c.json({ activity: { id, subject: body.subject, sentTo: recipient.email, createdAt: now } }, 201);
  });
