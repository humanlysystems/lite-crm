import { type CreateLeadResult, createLead } from "../crm/leads";
import { AppError } from "../lib/errors";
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
}

/** The default owner only if they can still sign in; a deactivated owner would hide the lead from everyone's queue. */
async function activeOwnerOrNull(db: D1Database, ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  const row = await db.prepare("SELECT id FROM users WHERE id = ? AND active = 1").bind(ownerId).first<{ id: string }>();
  return row?.id ?? null;
}

export const missingContactDetail = () => new AppError(400, "invalid_input", "Add a name or an email address.");

/**
 * Every intake source ends here (design §5): normalise → validate → dedupe → save. Side effects (webhooks,
 * owner email) come from Plan 6 and never decide whether the lead is saved.
 */
export async function intakeLead(db: D1Database, mapped: MappedSubmission, source: IntakeSource, raw: unknown): Promise<CreateLeadResult> {
  if (!hasContactDetail(mapped.fields)) throw missingContactDetail();
  const channel = mapped.fields.channel || source.channel || deriveChannel(mapped.fields, source.ownHosts);
  const input = leadInputFrom(mapped, channel);
  const ownerId = await activeOwnerOrNull(db, source.defaultOwnerId);
  return createLead(db, { ...input, ownerId, raw, intakeRef: source.ref, source: { ...input.source, site: source.site, form: source.form } }, null);
}
