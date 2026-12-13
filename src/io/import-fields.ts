import type { CustomField } from "../crm/custom-fields";
import { minorDigits } from "../crm/money";

export const IMPORT_KINDS = ["companies", "contacts", "leads", "deals"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export interface ImportField {
  key: string;
  label: string;
  /** Header names this field is matched from, after normaliseHeader. Generic, HubSpot and Pipedrive names. */
  aliases: string[];
  /** Headers that start with one of these also match ("personemailwork" → email). */
  prefixes?: string[];
}

const OWNER: ImportField = {
  key: "owner",
  label: "Owner (email or name)",
  aliases: ["owner", "owneremail", "contactowner", "companyowner", "dealowner", "leadowner", "organizationowner", "personowner"],
};

/** The fields each kind can take, in the order the mapping step lists them. */
export const IMPORT_FIELDS: Record<ImportKind, ImportField[]> = {
  companies: [
    { key: "name", label: "Name", aliases: ["name", "companyname", "company", "organization", "organizationname", "organisation", "account", "accountname"] },
    { key: "domain", label: "Website or domain", aliases: ["domain", "website", "companydomainname", "websiteurl", "url", "organizationwebsite"] },
    { key: "industry", label: "Industry", aliases: ["industry", "organizationindustry"] },
    { key: "size", label: "Size", aliases: ["size", "employees", "numberofemployees", "organizationnumberofemployees", "companysize"] },
    { key: "country", label: "Country", aliases: ["country", "countryregion", "organizationcountry"], prefixes: ["organizationaddresscountry"] },
    OWNER,
  ],
  contacts: [
    { key: "firstName", label: "First name", aliases: ["firstname", "givenname", "personfirstname"] },
    { key: "lastName", label: "Last name", aliases: ["lastname", "surname", "familyname", "personlastname"] },
    { key: "name", label: "Full name", aliases: ["name", "fullname", "personname", "contactname", "contact"] },
    { key: "email", label: "Email", aliases: ["email", "emailaddress", "workemail"], prefixes: ["personemail"] },
    { key: "phone", label: "Phone", aliases: ["phone", "phonenumber", "mobile", "mobilephonenumber", "telephone"], prefixes: ["personphone"] },
    { key: "title", label: "Job title", aliases: ["title", "jobtitle", "position", "personjobtitle"] },
    { key: "company", label: "Company", aliases: ["company", "companyname", "organization", "organizationname", "associatedcompany", "personorganization"] },
    { key: "linkedin", label: "LinkedIn", aliases: ["linkedin", "linkedinurl", "linkedinprofile"] },
    OWNER,
  ],
  leads: [
    { key: "name", label: "Name", aliases: ["name", "fullname", "leadname", "personname", "contactname"] },
    { key: "firstName", label: "First name", aliases: ["firstname", "givenname"] },
    { key: "lastName", label: "Last name", aliases: ["lastname", "surname", "familyname"] },
    { key: "email", label: "Email", aliases: ["email", "emailaddress", "workemail"], prefixes: ["personemail"] },
    { key: "phone", label: "Phone", aliases: ["phone", "phonenumber", "mobile", "telephone"], prefixes: ["personphone"] },
    { key: "company", label: "Company", aliases: ["company", "companyname", "organization", "organizationname"] },
    { key: "title", label: "Job title", aliases: ["title", "jobtitle", "position"] },
    { key: "message", label: "Notes", aliases: ["message", "notes", "note", "description", "comments", "leadtitle"] },
    OWNER,
  ],
  deals: [
    { key: "name", label: "Name", aliases: ["name", "dealname", "dealtitle", "title", "opportunity", "opportunityname"] },
    { key: "amount", label: "Amount", aliases: ["amount", "value", "dealvalue", "dealamount"] },
    { key: "currency", label: "Currency", aliases: ["currency", "dealcurrency", "currencycode", "dealcurrencycode"] },
    { key: "stage", label: "Stage", aliases: ["stage", "dealstage", "pipelinestage"] },
    { key: "expectedClose", label: "Expected close", aliases: ["expectedclose", "closedate", "expectedclosedate", "dealexpectedclosedate", "dealclosedate"] },
    { key: "company", label: "Company", aliases: ["company", "companyname", "organization", "organizationname", "dealorganization", "associatedcompany"] },
    { key: "contactEmail", label: "Contact email", aliases: ["contactemail", "personemail"], prefixes: ["personemail"] },
    { key: "nextStep", label: "Next step", aliases: ["nextstep", "nextactivity"] },
    OWNER,
  ],
};

/** The mapping key of a custom field: "custom:<field id>". */
export const customFieldKey = (field: CustomField) => `custom:${field.id}`;

/** The built-in fields of a kind, then its custom fields under their names, as the mapping step lists them. */
export function importFieldsOf(kind: ImportKind, customFields: CustomField[]): { key: string; label: string }[] {
  return [...IMPORT_FIELDS[kind].map((f) => ({ key: f.key, label: f.label })), ...customFields.map((f) => ({ key: customFieldKey(f), label: f.name }))];
}

/** "Person - Email - Work" → "personemailwork": case, spaces and punctuation don't matter when matching. */
export const normaliseHeader = (header: string) => header.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A header that only Pipedrive or HubSpot exports have, to tell the person what we recognised. */
export function detectPreset(headers: string[]): "pipedrive" | "hubspot" | "generic" {
  const keys = headers.map(normaliseHeader);
  if (keys.some((k) => /^(person|organization|deal)[a-z]/.test(k) && headers.some((h) => / - /.test(h)))) return "pipedrive";
  if (keys.some((k) => ["recordid", "contactowner", "companyowner", "dealowner", "associatedcompany", "companydomainname", "dealstage"].includes(k))) return "hubspot";
  return "generic";
}

/** header → field key ("" = not imported). Each field is taken by the first header that matches it. */
export function autoMapping(kind: ImportKind, headers: string[], customFields: CustomField[] = []): Record<string, string> {
  const taken = new Set<string>();
  const mapping: Record<string, string> = {};
  for (const header of headers) {
    const key = normaliseHeader(header);
    const field = IMPORT_FIELDS[kind].find(
      (f) => !taken.has(f.key) && (f.aliases.includes(key) || (f.prefixes ?? []).some((p) => key.startsWith(p))),
    );
    // A header no built-in field takes matches a custom field of the same name: our own export reads back.
    const custom = field ? undefined : customFields.find((f) => !taken.has(customFieldKey(f)) && normaliseHeader(f.name) === key);
    const mapped = field?.key ?? (custom ? customFieldKey(custom) : "");
    mapping[header] = mapped;
    if (mapped) taken.add(mapped);
  }
  return mapping;
}

/**
 * "1,234.56", "1.234,56", "€ 1 234", "1234" → minor units of the currency, or null if it isn't a number.
 * When both separators appear the last one is the decimal point; a lone comma is decimal only when followed
 * by exactly the currency's decimal places.
 */
export function parseAmount(raw: string, currency: string): number | null {
  let text = raw.replace(/[^\d.,-]/g, "");
  if (text === "") return 0;
  if (text.includes("-")) return null;
  const digits = minorDigits(currency);
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  if (lastComma !== -1 && lastDot !== -1) {
    const decimal = lastComma > lastDot ? "," : ".";
    const thousands = decimal === "," ? "." : ",";
    text = text.split(thousands).join("").replace(decimal, ".");
  } else if (lastComma !== -1) {
    const tail = text.length - lastComma - 1;
    text = text.indexOf(",") === lastComma && digits > 0 && tail === digits ? text.replace(",", ".") : text.split(",").join("");
  } else if (lastDot !== -1 && text.indexOf(".") !== lastDot) {
    text = text.split(".").join("");
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 10 ** digits);
}

/** "2026-12-31", "2026-12-31 00:00:00", "12/31/2026" → "2026-12-31"; null when empty; undefined when unreadable. */
export function parseDate(raw: string): string | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString().slice(0, 10);
}
