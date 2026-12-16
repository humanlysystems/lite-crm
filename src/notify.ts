import { sendMail } from "./email/send-mail";
import { COMPANY_NAME_KEY, getSetting, getTimeZone } from "./settings-repo";
import { DAY, iso, nowIso } from "./lib/time";
import type { ApprovalNotifyJob } from "./invoices/approvals";
import { formatAmount } from "./invoices/render";
import { peopleWhoCanSee } from "./crm/visibility";
import type { Role } from "./types";

/** Queued when a lead is given to someone other than the person giving it (design §5). */
export interface LeadAssignedJob {
  type: "notify.lead_assigned";
  leadId: string;
  ownerId: string;
}

interface Recipient {
  email: string;
  notify_email: number;
  active: number;
}

/** Only people who can still sign in and haven't turned notification email off. */
async function recipient(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare("SELECT email, notify_email, active FROM users WHERE id = ?").bind(userId).first<Recipient>();
  return row && row.active === 1 && row.notify_email === 1 ? row.email : null;
}

async function companyName(db: D1Database, fallback: string): Promise<string> {
  return (await getSetting(db, COMPANY_NAME_KEY)) || fallback;
}

/** Text only, one link, the workspace name in the footer, and how to stop these emails. */
async function sendNotification(env: Env, to: string, subject: string, lines: string[]): Promise<void> {
  const footer = `\n\n—\n${await companyName(env.DB, env.APP_NAME)}\nTurn these emails off under Profile in ${env.APP_NAME}.`;
  await sendMail(env, { from: { email: env.MAIL_FROM, name: env.APP_NAME }, to, subject, text: `${lines.join("\n")}${footer}` });
}

/**
 * Queues the "new lead" email, but only when someone is given a lead by another person or by intake: you
 * don't need an email about the lead you just typed in. Failure is logged; the lead is already saved.
 */
export async function queueLeadAssigned(env: Env, leadId: string, ownerId: string | null, actorId: string | null): Promise<void> {
  if (!ownerId || ownerId === actorId) return;
  try {
    await env.JOBS.send({ type: "notify.lead_assigned", leadId, ownerId } satisfies LeadAssignedJob);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: "notify.lead_assigned", message: error instanceof Error ? error.message : String(error) }));
  }
}

/** Runs in the queue consumer. Skips quietly if the lead moved on to someone else before the job ran. */
export async function sendLeadAssigned(env: Env, job: LeadAssignedJob): Promise<"sent" | "skipped"> {
  const lead = await env.DB.prepare("SELECT name, email, owner_id FROM leads WHERE id = ? AND archived_at IS NULL")
    .bind(job.leadId)
    .first<{ name: string; email: string | null; owner_id: string | null }>();
  if (!lead || lead.owner_id !== job.ownerId) return "skipped";
  const to = await recipient(env.DB, job.ownerId);
  if (!to) return "skipped";
  const name = lead.name || lead.email || "Someone";
  await sendNotification(env, to, `New lead: ${name}`, [`${name} is now yours.`, "", `${env.APP_ORIGIN}/leads/${job.leadId}`]);
  return "sent";
}

/** Queued once for a bulk owner change: the new owner gets one email listing the leads (mock bulk-actions). */
export interface LeadsAssignedJob {
  type: "notify.leads_assigned";
  leadIds: string[];
  ownerId: string;
}

/** Queues the bulk "new leads" email, with the same rule as one lead: nothing when you give leads to yourself. */
export async function queueLeadsAssigned(env: Env, leadIds: string[], ownerId: string | null, actorId: string): Promise<void> {
  if (!ownerId || ownerId === actorId || leadIds.length === 0) return;
  try {
    await env.JOBS.send({ type: "notify.leads_assigned", leadIds, ownerId } satisfies LeadsAssignedJob);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: "notify.leads_assigned", message: error instanceof Error ? error.message : String(error) }));
  }
}

/** How many lead names the bulk email lists before "and N more". */
const LISTED_LEADS = 20;

/** Runs in the queue consumer. Lists only the leads still theirs and live when the job runs. */
export async function sendLeadsAssigned(env: Env, job: LeadsAssignedJob): Promise<"sent" | "skipped"> {
  const names: string[] = [];
  // D1 caps bound parameters per statement, so the ids go in slices of 90.
  for (let start = 0; start < job.leadIds.length; start += 90) {
    const slice = job.leadIds.slice(start, start + 90);
    const { results } = await env.DB.prepare(`SELECT name, email FROM leads WHERE id IN (${slice.map(() => "?").join(",")}) AND owner_id = ? AND archived_at IS NULL`)
      .bind(...slice, job.ownerId)
      .all<{ name: string; email: string | null }>();
    names.push(...results.map((lead) => lead.name || lead.email || "Someone"));
  }
  if (names.length === 0) return "skipped";
  const to = await recipient(env.DB, job.ownerId);
  if (!to) return "skipped";
  const more = names.length > LISTED_LEADS ? [`and ${names.length - LISTED_LEADS} more`] : [];
  const subject = names.length === 1 ? `New lead: ${names[0]}` : `${names.length} new leads`;
  await sendNotification(env, to, subject, [`${names.length === 1 ? "This lead is" : "These leads are"} now yours:`, "", ...names.slice(0, LISTED_LEADS), ...more, "", `${env.APP_ORIGIN}/leads`]);
  return "sent";
}

/** Queued when a lead with a team gets a new owner: the team hears what the owner hears (mock lead-teams, rules). */
export interface LeadTeamOwnerChangedJob {
  type: "notify.lead_team_owner_changed";
  leadId: string;
  ownerId: string;
  /** Who made the change: they get no email about it. */
  actorId: string;
}

/** Queues the team's "new owner" email. Nothing to send for a lead with no team, or one left without an owner. */
export async function queueLeadTeamOwnerChanged(env: Env, leadId: string, ownerId: string | null, actorId: string, teamSize: number): Promise<void> {
  if (!ownerId || teamSize === 0) return;
  try {
    await env.JOBS.send({ type: "notify.lead_team_owner_changed", leadId, ownerId, actorId } satisfies LeadTeamOwnerChangedJob);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: "notify.lead_team_owner_changed", message: error instanceof Error ? error.message : String(error) }));
  }
}

/** Runs in the queue consumer. The team is read now, so someone who left it before the job ran isn't told. */
export async function sendLeadTeamOwnerChanged(env: Env, job: LeadTeamOwnerChangedJob): Promise<number> {
  const lead = await env.DB.prepare(
    "SELECT l.name, l.email, l.owner_id, o.name AS owner_name, o.email AS owner_email FROM leads l LEFT JOIN users o ON o.id = l.owner_id WHERE l.id = ? AND l.archived_at IS NULL",
  )
    .bind(job.leadId)
    .first<{ name: string; email: string | null; owner_id: string | null; owner_name: string | null; owner_email: string | null }>();
  if (!lead || lead.owner_id !== job.ownerId) return 0;
  const { results: team } = await env.DB.prepare("SELECT user_id FROM lead_team WHERE lead_id = ? AND user_id != ? ORDER BY added_at")
    .bind(job.leadId, job.actorId)
    .all<{ user_id: string }>();
  const name = lead.name || lead.email || "Someone";
  const owner = lead.owner_name || lead.owner_email || "someone else";
  let sent = 0;
  for (const member of team) {
    const to = await recipient(env.DB, member.user_id);
    if (!to) continue;
    await sendNotification(env, to, `New owner: ${name}`, [`${name} is now ${owner}'s lead. You're on its team.`, "", `${env.APP_ORIGIN}/leads/${job.leadId}`]);
    sent += 1;
  }
  return sent;
}

interface DueTask {
  id: string;
  subject: string;
  due_at: string;
  owner_id: string | null;
}

/**
 * "Due now" email, once per task (design §5). Each task is claimed by setting reminded_at before the email
 * goes out, so two overlapping cron runs can't both send it; a failed send is not retried (a missed reminder
 * beats a doubled one). Tasks that were already more than a day overdue when first seen are marked without
 * mail, so a long outage doesn't end in a flood.
 */
export async function remindDueTasks(env: Env, now = new Date()): Promise<{ sent: number; skipped: number }> {
  const { results } = await env.DB.prepare(
    `SELECT id, subject, due_at, owner_id FROM activities
      WHERE type = 'task' AND done_at IS NULL AND reminded_at IS NULL AND archived_at IS NULL AND due_at <= ?
      ORDER BY due_at LIMIT 200`,
  )
    .bind(iso(now))
    .all<DueTask>();
  const tooOld = iso(new Date(now.getTime() - DAY));
  // Due times read in the workspace's own time zone (Settings → General).
  const timeZone = await getTimeZone(env.DB);
  const dueTime = (dueAt: string) => new Date(dueAt).toLocaleString("en-GB", { timeZone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  let sent = 0;
  let skipped = 0;
  for (const task of results) {
    const claim = await env.DB.prepare("UPDATE activities SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL").bind(nowIso(), task.id).run();
    if (claim.meta.changes !== 1) continue;
    const to = task.owner_id && task.due_at >= tooOld ? await recipient(env.DB, task.owner_id) : null;
    if (!to) {
      skipped += 1;
      continue;
    }
    try {
      const subject = task.subject || "A task";
      await sendNotification(env, to, `Due now: ${subject}`, [`${subject} is due ${dueTime(task.due_at)} (${timeZone}).`, "", `${env.APP_ORIGIN}/tasks`]);
      sent += 1;
    } catch (error) {
      console.error(JSON.stringify({ level: "error", job: "notify.task_due", message: error instanceof Error ? error.message : String(error) }));
    }
  }
  return { sent, skipped };
}

/**
 * Of the people a queued "please approve" names, those who still may act and see it when the email goes out: an
 * active approver who is named on a waiting row of the step now open, or who can see the invoice's deal.
 */
async function approversToAsk(db: D1Database, invoice: { id: string; deal_id: string | null }, userIds: readonly string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const { results } = await db
    .prepare(
      `SELECT u.id, u.role, u.extra_roles,
              EXISTS (SELECT 1 FROM route_recipients r WHERE r.subject_type = 'invoice' AND r.subject_id = ?1 AND r.status = 'waiting' AND r.user_id = u.id
                        AND r.step = (SELECT min(step) FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ?1 AND status = 'waiting')) AS named
         FROM users u WHERE u.active = 1 AND u.can_approve_invoices = 1 AND u.id IN (SELECT value FROM json_each(?2))`,
    )
    // One JSON value, not one parameter per person: D1 limits the parameters of a statement.
    .bind(invoice.id, JSON.stringify(userIds))
    .all<{ id: string; role: Role; extra_roles: string | null; named: number }>();
  const seeing = new Set(await peopleWhoCanSee(db, results.filter((u) => u.named !== 1), "deals", invoice.deal_id));
  return results.filter((u) => u.named === 1 || seeing.has(u.id)).map((u) => u.id);
}

/** Of these people, those still active and able to see the invoice's deal: a returned notice carries its comment. */
async function peopleStillSeeing(db: D1Database, invoice: { deal_id: string | null }, userIds: readonly string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const { results } = await db
    .prepare("SELECT id, role, extra_roles FROM users WHERE active = 1 AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(userIds))
    .all<{ id: string; role: Role; extra_roles: string | null }>();
  return peopleWhoCanSee(db, results, "deals", invoice.deal_id);
}

/** "Please approve" to each approver of an opened step, or "returned" to the submitter (Plan 9b). */
export async function sendInvoiceApproval(env: Env, job: ApprovalNotifyJob): Promise<void> {
  const invoice = await env.DB.prepare("SELECT id, kind, status, currency, total_minor, bill_to, deal_id FROM invoices WHERE id = ?")
    .bind(job.invoiceId)
    .first<{ id: string; kind: string; status: string; currency: string; total_minor: number; bill_to: string; deal_id: string | null }>();
  if (!invoice) return;
  // Stale job: the invoice was approved, returned or sent back since. Nothing to ask anyone.
  if (job.event === "requested" && invoice.status !== "awaiting_approval") return;
  const customer = (JSON.parse(invoice.bill_to) as { name?: string }).name || "a customer";
  const what = invoice.kind === "credit_note" ? "credit note" : "invoice";
  const amount = `${invoice.currency} ${formatAmount(invoice.total_minor, invoice.currency)}`;
  const link = `${env.APP_ORIGIN}/invoices/${invoice.id}`;
  const userIds = job.event === "requested" ? await approversToAsk(env.DB, invoice, job.userIds) : await peopleStillSeeing(env.DB, invoice, job.userIds);
  for (const userId of userIds) {
    const to = await recipient(env.DB, userId);
    if (!to) continue;
    if (job.event === "requested") {
      await sendNotification(env, to, `Approve ${what} for ${customer}`, [`${what === "invoice" ? "An invoice" : "A credit note"} for ${customer} (${amount}) is waiting for your approval.`, "", `Open it: ${link}`]);
    } else {
      await sendNotification(env, to, `Your ${what} for ${customer} was returned`, [
        `Your ${what} for ${customer} (${amount}) was returned for changes.`,
        ...(job.note ? ["", `Comment: ${job.note}`] : []),
        "",
        `Open it: ${link}`,
      ]);
    }
  }
}
