import type { NewLead } from "../crm/leads";

/** Lead fields a submission can fill. Source fields sit beside the contact fields so one mapping covers both. */
export const LEAD_FIELDS = [
  "name",
  "firstName",
  "lastName",
  "email",
  "phone",
  "companyName",
  "title",
  "message",
  "consent",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmTerm",
  "utmContent",
  "referrer",
  "landingPage",
  "channel",
] as const;
export type LeadField = (typeof LEAD_FIELDS)[number];

export const isLeadField = (value: string): value is LeadField => (LEAD_FIELDS as readonly string[]).includes(value);

/** Names people actually give form fields, after normaliseKey. Anything not here (or in a custom mapping) goes to `extra`. */
const AUTO_MATCH: Record<string, LeadField> = {
  name: "name",
  full_name: "name",
  fullname: "name",
  your_name: "name",
  first_name: "firstName",
  firstname: "firstName",
  given_name: "firstName",
  last_name: "lastName",
  lastname: "lastName",
  surname: "lastName",
  family_name: "lastName",
  email: "email",
  email_address: "email",
  your_email: "email",
  work_email: "email",
  phone: "phone",
  phone_number: "phone",
  tel: "phone",
  telephone: "phone",
  mobile: "phone",
  company: "companyName",
  company_name: "companyName",
  organization: "companyName",
  organisation: "companyName",
  title: "title",
  job_title: "title",
  role: "title",
  message: "message",
  comments: "message",
  comment: "message",
  enquiry: "message",
  inquiry: "message",
  notes: "message",
  consent: "consent",
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  utm_campaign: "utmCampaign",
  utm_term: "utmTerm",
  utm_content: "utmContent",
  referrer: "referrer",
  referer: "referrer",
  landing_page: "landingPage",
  page_url: "landingPage",
  channel: "channel",
};

/** "Email Address", "email-address" and "EMAIL_ADDRESS" all become "email_address". */
/** True when a submitted key with this name fills a built-in lead field, so a lead custom field can't use it. */
export const isBuiltInLeadKey = (name: string) => normaliseKey(name) in AUTO_MATCH;

export function normaliseKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** Caps per field, matching what the lead routes accept, so intake can't store more than a person could type. */
const FIELD_MAX: Record<LeadField, number> = {
  name: 200,
  firstName: 100,
  lastName: 100,
  email: 254,
  phone: 40,
  companyName: 200,
  title: 120,
  message: 5000,
  consent: 500,
  utmSource: 200,
  utmMedium: 200,
  utmCampaign: 200,
  utmTerm: 200,
  utmContent: 200,
  referrer: 1000,
  landingPage: 1000,
  channel: 100,
};

const EXTRA_MAX_FIELDS = 50;
const EXTRA_MAX_VALUE = 2000;

export interface MappedSubmission {
  fields: Partial<Record<LeadField, string>>;
  extra: Record<string, string>;
}

/** Turns any submitted value into one line of text: arrays join, objects become JSON, null becomes "". */
export function flatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(flatValue).filter(Boolean).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Splits a flat submission into lead fields and `extra`. A custom mapping (from the form or hook) wins over
 * automatic matching; a mapping to "" drops the field. Values are trimmed and capped.
 */
export function mapFields(submission: Record<string, unknown>, customMapping: Record<string, string> = {}): MappedSubmission {
  const custom = Object.fromEntries(Object.entries(customMapping).map(([k, v]) => [normaliseKey(k), v]));
  const fields: Partial<Record<LeadField, string>> = {};
  const extra: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(submission)) {
    const key = normaliseKey(rawKey);
    const value = flatValue(rawValue).trim();
    if (value === "") continue;
    const target = key in custom ? custom[key] : AUTO_MATCH[key];
    if (target === "") continue;
    if (target && isLeadField(target)) {
      // The first non-empty value wins, so "name" and "full_name" on one form don't overwrite each other.
      fields[target] ??= value.slice(0, FIELD_MAX[target]);
    } else if (Object.keys(extra).length < EXTRA_MAX_FIELDS) {
      extra[rawKey.trim().slice(0, 100)] = value.slice(0, EXTRA_MAX_VALUE);
    }
  }
  return { fields, extra };
}

/** A name from "name", else from first + last name, else "" (the lead then shows its email). */
export function leadName(fields: MappedSubmission["fields"]): string {
  if (fields.name) return fields.name;
  return [fields.firstName, fields.lastName].filter(Boolean).join(" ").slice(0, 200);
}

/** Fields a lead needs: a name or a usable email. Anything else is a submission we can't follow up. */
export function hasContactDetail(fields: MappedSubmission["fields"]): boolean {
  return leadName(fields) !== "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email ?? "");
}

/** The parts of NewLead that come from the submission itself. The caller adds owner and site/form. */
export function leadInputFrom(mapped: MappedSubmission, channel: string): Omit<NewLead, "ownerId" | "source" | "raw"> & {
  source: NewLead["source"];
} {
  const f = mapped.fields;
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email ?? "") ? f.email! : null;
  return {
    name: leadName(f),
    email,
    phone: f.phone ?? "",
    companyName: f.companyName ?? "",
    title: f.title ?? "",
    message: f.message ?? "",
    consent: f.consent ?? "",
    extra: mapped.extra,
    source: {
      channel,
      utmSource: f.utmSource,
      utmMedium: f.utmMedium,
      utmCampaign: f.utmCampaign,
      utmTerm: f.utmTerm,
      utmContent: f.utmContent,
      referrer: f.referrer,
      landingPage: f.landingPage,
    },
  };
}
