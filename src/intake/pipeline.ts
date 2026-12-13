import { loadCustomFields, valuesFromNamed } from "../crm/custom-fields";
import { type CreateLeadResult, createLead } from "../crm/leads";
import { emitSafely, leadEventData } from "../events";
import { AppError } from "../lib/errors";
import { queueLeadAssigned } from "../notify";
import { deriveChannel } from "./channel";
import { type MappedSubmission, hasContactDetail, leadInputFrom } from "./fields";

export interface IntakeSource {
  /** Shown as "Received via {site} {form}": a website name, "API", "Google Ads", "Email". */
  site: string;
  form: string;
  defaultOwnerId: string | null;
  /** The site's own hostnames, so a referrer from the same site doesn't count as a referral. */
  ownHosts?: string[];
  /** Id of the form, API key, hook or mailbox, stored on the lead for per-source counts. */
  ref: string;
  /** A fixed channel for sources that know it (Google Ads → Paid search, email → Email). */
  channel?: string;
  /** The signed-in person behind this lead, if any (a forward, a test from Settings): they get no "New lead" email. */
  actorId?: string;
}

/** The default owner only if they can still sign in; a deactivated owner would hide the lead from everyone's queue. */
async function activeOwnerOrNull(db: D1Database, ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  const row = await db.prepare("SELECT id FROM users WHERE id = ? AND active = 1").bind(ownerId).first<{ id: string }>();
  return row?.id ?? null;
}

export const missingContactDetail = () => new AppError(400, "invalid_input", "Add a name or an email address.");

/**
 * Every intake source ends here (design §5): normalise → validate → dedupe → save, then the side effects
 * (the lead.created webhook, the owner's email). Those run after the save and never decide whether the lead
 * is kept. A deduped resubmission is not a new lead, so it triggers neither.
 */
export async function intakeLead(env: Env, mapped: MappedSubmission, source: IntakeSource, raw: unknown): Promise<CreateLeadResult> {
  if (!hasContactDetail(mapped.fields)) throw missingContactDetail();
  const channel = mapped.fields.channel || source.channel || deriveChannel(mapped.fields, source.ownHosts);
  const input = leadInputFrom(mapped, channel);
  const ownerId = await activeOwnerOrNull(env.DB, source.defaultOwnerId);
  // Submitted keys that name a lead custom field fill it; the rest stay in extra as before.
  const { values: customValues, rest: extra } = valuesFromNamed(await loadCustomFields(env.DB, "leads"), mapped.extra);
  const result = await createLead(env.DB, { ...input, extra, customValues, submittedExtra: mapped.extra, ownerId, raw, intakeRef: source.ref, source: { ...input.source, site: source.site, form: source.form } }, null);
  if (!result.deduped) await announceNewLead(env, result.leadId, ownerId, source.actorId ?? null);
  return result;
}

/** lead.created to webhooks, and "New lead" to an owner who didn't create it themselves. */
export async function announceNewLead(env: Env, leadId: string, ownerId: string | null, actorId: string | null): Promise<void> {
  await emitSafely(env, "lead.created", () => leadEventData(env.DB, leadId));
  await queueLeadAssigned(env, leadId, ownerId, actorId);
}
