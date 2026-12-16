import { isLimitedSalesperson } from "../auth/roles";
import { auditStatement } from "../audit";
import { splitName } from "../crm/convert";
import { getCurrencies } from "../crm/currencies";
import { type CustomField, type CustomValues, InvalidCustomValue, loadCustomFields, parseTextValue, serialiseCustomValues } from "../crm/custom-fields";
import { newDealStatements } from "../crm/deals";
import { isCurrencyCode } from "../crm/money";
import { isAllowedLinkedInUrl } from "../crm/linkedin-url";
import { InvalidDomainError, normaliseDomain, normaliseEmail } from "../crm/normalise";
import { OWN_RECORDS_KEY, linkableColumn, visibleFilter } from "../crm/visibility";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { getSetting } from "../settings-repo";
import type { SessionUser } from "../types";
import { CsvTooWideError, parseCsv } from "./csv";
import { type ImportKind, autoMapping, customFieldKey, detectPreset, importFieldsOf, parseAmount, parseDate } from "./import-fields";

export const MAX_IMPORT_ROWS = 5_000;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
/** Far past any real export (a CRM export has a few dozen columns), well short of what a crafted file could hold. */
export const MAX_IMPORT_COLUMNS = 200;
/** Rows per D1 batch: a deal is up to four statements, so 50 rows stay well inside one batch. */
const ROWS_PER_BATCH = 50;
const ISSUES_SHOWN = 100;

export type RowOutcome = "create" | "skip" | "error";
export interface RowIssue {
  /** The line in the file, counting the header as line 1, as a spreadsheet shows it. */
  line: number;
  outcome: Exclude<RowOutcome, "create">;
  message: string;
}

export interface ImportAnalysis {
  headers: string[];
  mapping: Record<string, string>;
  preset: "pipedrive" | "hubspot" | "generic";
  counts: { create: number; skip: number; error: number; companiesCreated: number };
  issues: RowIssue[];
  sample: Record<string, string>[];
}

interface PlannedRow {
  line: number;
  outcome: RowOutcome;
  message?: string;
  statements?: (db: D1Database, at: string) => D1PreparedStatement[];
}

/** Everything the rows are checked against, read once up front. */
interface Lookup {
  importer: SessionUser;
  usersByKey: Map<string, string>;
  companyByName: Map<string, string>;
  companyDomains: Set<string>;
  /** Every live contact by email: an email belongs to one contact, so a match is a duplicate whoever owns it. */
  contactByEmail: Map<string, string>;
  /** The contacts a deal row may name as its contact (canLinkRecord): all of them unless the importer is limited. */
  linkableContactByEmail: Map<string, string>;
  openLeadEmails: Set<string>;
  dealKeys: Set<string>;
  stagesByName: Map<string, string>;
  firstStageId: string;
  currencies: { enabled: string[]; default: string };
  /** Companies this import will create, by lower-cased name, so later rows link to them. */
  newCompanies: Map<string, { id: string; name: string }>;
  /** The custom fields of the kind being imported. */
  customFields: CustomField[];
}

const lower = (s: string) => s.trim().toLowerCase();

/**
 * A rep limited to own records sees only their part of the CRM, and the lookups follow: rows link to companies and
 * contacts of their own book only, and an open lead or a deal they can't see doesn't make a row a duplicate (nothing
 * stops two of those). A company domain or a contact email is unique across the CRM, so those are checked against
 * everything, as the forms do.
 */
async function loadLookup(db: D1Database, importer: SessionUser, customFields: CustomField[]): Promise<Lookup> {
  const scope = isLimitedSalesperson(importer) && (await getSetting(db, OWN_RECORDS_KEY)) === "1" ? importer.id : null;
  const companyLinkable = linkableColumn(scope, "companies", "c");
  const contactLinkable = linkableColumn(scope, "contacts", "c");
  const leadVisible = visibleFilter(scope, "leads", "l");
  const dealVisible = visibleFilter(scope, "deals", "d");
  const [users, companies, contacts, leads, deals, stages] = await db.batch([
    db.prepare("SELECT id, email, name FROM users WHERE active = 1"),
    db.prepare(`SELECT c.id, c.name, c.domain, ${companyLinkable.sql} AS linkable FROM companies c WHERE c.archived_at IS NULL`).bind(...companyLinkable.binds),
    db.prepare(`SELECT c.id, c.email, ${contactLinkable.sql} AS linkable FROM contacts c WHERE c.email IS NOT NULL AND c.archived_at IS NULL`).bind(...contactLinkable.binds),
    db
      .prepare(`SELECT l.email FROM leads l WHERE l.email IS NOT NULL AND l.archived_at IS NULL AND l.status NOT IN ('converted', 'disqualified')${leadVisible.sql}`)
      .bind(...leadVisible.binds),
    db.prepare(`SELECT d.name, d.company_id FROM deals d WHERE d.archived_at IS NULL${dealVisible.sql}`).bind(...dealVisible.binds),
    db.prepare("SELECT id, name FROM stages WHERE archived_at IS NULL ORDER BY position"),
  ]);
  const usersByKey = new Map<string, string>();
  for (const u of users!.results as { id: string; email: string; name: string }[]) {
    usersByKey.set(lower(u.email), u.id);
    if (u.name) usersByKey.set(lower(u.name), u.id);
  }
  const companyRows = companies!.results as { id: string; name: string; domain: string | null; linkable: number }[];
  const contactRows = contacts!.results as { id: string; email: string; linkable: number }[];
  const stageRows = stages!.results as { id: string; name: string }[];
  return {
    importer,
    usersByKey,
    companyByName: new Map(companyRows.filter((c) => c.linkable === 1).map((c) => [lower(c.name), c.id])),
    companyDomains: new Set(companyRows.map((c) => c.domain).filter((d): d is string => !!d)),
    contactByEmail: new Map(contactRows.map((c) => [c.email, c.id])),
    linkableContactByEmail: new Map(contactRows.filter((c) => c.linkable === 1).map((c) => [c.email, c.id])),
    openLeadEmails: new Set((leads!.results as { email: string }[]).map((l) => l.email)),
    dealKeys: new Set((deals!.results as { name: string; company_id: string | null }[]).map((d) => `${lower(d.name)}|${d.company_id ?? ""}`)),
    stagesByName: new Map(stageRows.map((s) => [lower(s.name), s.id])),
    firstStageId: stageRows[0]!.id,
    currencies: await getCurrencies(db),
    newCompanies: new Map(),
    customFields,
  };
}

/** Sales can't give records to others, so what they import is theirs; Admin and Manager can name an owner. */
function ownerFor(value: string, lookup: Lookup): string {
  if (isLimitedSalesperson(lookup.importer) || !value.trim()) return lookup.importer.id;
  return lookup.usersByKey.get(lower(value)) ?? lookup.importer.id;
}

function companyInsert(db: D1Database, id: string, name: string, domain: string | null, extra: Record<string, string>, ownerId: string, actorId: string, at: string, customValues = "{}") {
  return db
    .prepare(
      `INSERT INTO companies (id, name, domain, industry, size, country, owner_id, custom_values, created_at, updated_at, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, name.slice(0, 200), domain, (extra.industry ?? "").slice(0, 120), (extra.size ?? "").slice(0, 60), (extra.country ?? "").slice(0, 120), ownerId, customValues, at, at, actorId, actorId);
}

/** The row's custom field cells as a custom_values cell, or the message for the first cell that doesn't fit its field. */
function customCells(v: Values, fields: CustomField[]): { json: string } | { error: string } {
  const values: CustomValues = {};
  for (const field of fields) {
    const cell = v[customFieldKey(field)];
    if (cell === undefined) continue;
    try {
      const value = parseTextValue(field, cell);
      if (value !== null) values[field.id] = value;
    } catch (error) {
      if (error instanceof InvalidCustomValue) return { error: `${field.name}: “${cell}” ${error.message}.` };
      throw error;
    }
  }
  return { json: serialiseCustomValues(values) };
}

/**
 * The statements for a company named by a contact or deal row that this import creates. Only the first row
 * naming it returns a statement; later rows link to the same id.
 */
function newCompanyStatement(name: string, lookup: Lookup, ownerId: string): ((db: D1Database, at: string) => D1PreparedStatement) | null {
  const key = lower(name);
  if (!key || lookup.companyByName.has(key) || lookup.newCompanies.has(key)) return null;
  const id = newId();
  lookup.newCompanies.set(key, { id, name: name.trim() });
  return (db, at) => companyInsert(db, id, name.trim(), null, {}, ownerId, lookup.importer.id, at);
}

function companyIdFor(name: string, lookup: Lookup): string | null {
  const key = lower(name);
  return key ? (lookup.companyByName.get(key) ?? lookup.newCompanies.get(key)?.id ?? null) : null;
}

type Values = Record<string, string>;

function planCompany(v: Values, line: number, lookup: Lookup): PlannedRow {
  const name = (v.name ?? "").trim();
  if (!name) return { line, outcome: "error", message: "No company name." };
  let domain: string | null;
  try {
    domain = normaliseDomain(v.domain);
  } catch (e) {
    if (!(e instanceof InvalidDomainError)) throw e;
    return { line, outcome: "error", message: `“${v.domain}” isn't a website address.` };
  }
  const custom = customCells(v, lookup.customFields);
  if ("error" in custom) return { line, outcome: "error", message: custom.error };
  if ((domain && lookup.companyDomains.has(domain)) || lookup.companyByName.has(lower(name)) || lookup.newCompanies.has(lower(name))) {
    return { line, outcome: "skip", message: `${name} is already in the CRM.` };
  }
  const id = newId();
  if (domain) lookup.companyDomains.add(domain);
  lookup.newCompanies.set(lower(name), { id, name });
  const ownerId = ownerFor(v.owner ?? "", lookup);
  return { line, outcome: "create", statements: (db, at) => [companyInsert(db, id, name, domain, v, ownerId, lookup.importer.id, at, custom.json)] };
}

function personName(v: Values): { first: string; last: string } {
  if (v.firstName?.trim() || v.lastName?.trim()) return { first: (v.firstName ?? "").trim(), last: (v.lastName ?? "").trim() };
  return splitName(v.name ?? "");
}

function planContact(v: Values, line: number, lookup: Lookup): PlannedRow {
  const { first, last } = personName(v);
  const email = normaliseEmail(v.email);
  if (!first && !last && !email) return { line, outcome: "error", message: "No name or email." };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { line, outcome: "error", message: `“${v.email}” isn't an email address.` };
  // Same rule as the contact form (LinkedInUrlSchema): the link is rendered as a link, so only https gets in.
  // A bad cell fails the row, like a bad email does, rather than being silently dropped.
  const linkedinUrl = (v.linkedin ?? "").trim();
  if (!isAllowedLinkedInUrl(linkedinUrl)) return { line, outcome: "error", message: `“${linkedinUrl}” isn't an https LinkedIn link.` };
  const custom = customCells(v, lookup.customFields);
  if ("error" in custom) return { line, outcome: "error", message: custom.error };
  if (email && lookup.contactByEmail.has(email)) return { line, outcome: "skip", message: `${email} is already a contact.` };
  const ownerId = ownerFor(v.owner ?? "", lookup);
  const company = newCompanyStatement(v.company ?? "", lookup, ownerId);
  const companyId = companyIdFor(v.company ?? "", lookup);
  const id = newId();
  if (email) {
    lookup.contactByEmail.set(email, id);
    lookup.linkableContactByEmail.set(email, id);
  }
  return {
    line,
    outcome: "create",
    statements: (db, at) => [
      ...(company ? [company(db, at)] : []),
      db
        .prepare(
          `INSERT INTO contacts (id, first_name, last_name, email, phone, title, linkedin_url, company_id, owner_id, custom_values, created_at, updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, first.slice(0, 100), last.slice(0, 100), email, (v.phone ?? "").trim().slice(0, 50), (v.title ?? "").trim().slice(0, 120), linkedinUrl, companyId, ownerId, custom.json, at, at, lookup.importer.id, lookup.importer.id),
    ],
  };
}

function planLead(v: Values, line: number, lookup: Lookup, fileName: string): PlannedRow {
  const { first, last } = personName(v);
  const name = `${first} ${last}`.trim();
  const email = normaliseEmail(v.email);
  if (!name && !email) return { line, outcome: "error", message: "No name or email." };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { line, outcome: "error", message: `“${v.email}” isn't an email address.` };
  const custom = customCells(v, lookup.customFields);
  if ("error" in custom) return { line, outcome: "error", message: custom.error };
  if (email && lookup.openLeadEmails.has(email)) return { line, outcome: "skip", message: `${email} already has an open lead.` };
  if (email) lookup.openLeadEmails.add(email);
  const ownerId = ownerFor(v.owner ?? "", lookup);
  const matched = email ? (lookup.linkableContactByEmail.get(email) ?? null) : null;
  const id = newId();
  return {
    line,
    outcome: "create",
    statements: (db, at) => [
      db
        .prepare(
          `INSERT INTO leads (id, name, email, phone, company_name, title, message, owner_id, source_site, source_form, source_channel,
             matched_contact_id, custom_values, created_at, updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Import', ?, 'Import', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, name.slice(0, 200), email, (v.phone ?? "").trim().slice(0, 50), (v.company ?? "").trim().slice(0, 200), (v.title ?? "").trim().slice(0, 120), (v.message ?? "").slice(0, 10_000), ownerId, fileName.slice(0, 120), matched, custom.json, at, at, lookup.importer.id, lookup.importer.id),
    ],
  };
}

function planDeal(v: Values, line: number, lookup: Lookup): PlannedRow {
  const name = (v.name ?? "").trim();
  if (!name) return { line, outcome: "error", message: "No deal name." };
  const currency = (v.currency ?? "").trim().toUpperCase() || lookup.currencies.default;
  if (!isCurrencyCode(currency)) return { line, outcome: "error", message: `“${v.currency}” isn't a currency code.` };
  if (!lookup.currencies.enabled.includes(currency)) return { line, outcome: "error", message: `${currency} isn't turned on in Settings → General → Currencies.` };
  const amount = parseAmount(v.amount ?? "", currency);
  if (amount === null) return { line, outcome: "error", message: `“${v.amount}” isn't an amount.` };
  const expectedClose = parseDate(v.expectedClose ?? "");
  if (expectedClose === undefined) return { line, outcome: "error", message: `“${v.expectedClose}” isn't a date.` };
  const custom = customCells(v, lookup.customFields);
  if ("error" in custom) return { line, outcome: "error", message: custom.error };
  const ownerId = ownerFor(v.owner ?? "", lookup);
  const existingCompanyId = companyIdFor(v.company ?? "", lookup);
  if (lookup.dealKeys.has(`${lower(name)}|${existingCompanyId ?? ""}`)) return { line, outcome: "skip", message: `${name} is already a deal.` };
  const company = newCompanyStatement(v.company ?? "", lookup, ownerId);
  const companyId = companyIdFor(v.company ?? "", lookup);
  lookup.dealKeys.add(`${lower(name)}|${companyId ?? ""}`);
  const contactEmail = normaliseEmail(v.contactEmail);
  const stageId = lookup.stagesByName.get(lower(v.stage ?? "")) ?? lookup.firstStageId;
  const deal = {
    id: newId(),
    name: name.slice(0, 200),
    companyId,
    primaryContactId: contactEmail ? (lookup.linkableContactByEmail.get(contactEmail) ?? null) : null,
    ownerId,
    stageId,
    amount,
    currency,
    expectedClose,
    nextStep: (v.nextStep ?? "").trim().slice(0, 300),
    sourceLeadId: null,
    source: { site: "Import" },
    customValues: custom.json,
  };
  return { line, outcome: "create", statements: (db, at) => [...(company ? [company(db, at)] : []), ...newDealStatements(db, deal, lookup.importer.id, at)] };
}

export class ImportFileError extends Error {}

function parseWithinWidth(csv: string): string[][] {
  try {
    return parseCsv(csv, { keepBlankRows: true, maxColumns: MAX_IMPORT_COLUMNS });
  } catch (error) {
    if (error instanceof CsvTooWideError) throw new ImportFileError(`A row has more than ${MAX_IMPORT_COLUMNS} columns. Remove the columns you don't import.`);
    throw error;
  }
}

function readFile(csv: string, kind: ImportKind, mapping: Record<string, string> | undefined, customFields: CustomField[]) {
  if (csv.length > MAX_IMPORT_BYTES) throw new ImportFileError("The file is over 5 MB. Split it and import each part.");
  // Blank rows are kept until here so each row's line number is the one a spreadsheet shows; then dropped.
  const all = parseWithinWidth(csv);
  while (all.length && all.at(-1)!.every((cell) => cell.trim() === "")) all.pop();
  const rows = all;
  if (rows.filter((r) => r.some((cell) => cell.trim() !== "")).length < 2) throw new ImportFileError("The file needs a header row and at least one row of data.");
  const headers = rows[0]!.map((h) => h.trim());
  if (rows.length - 1 > MAX_IMPORT_ROWS) throw new ImportFileError(`The file has ${rows.length - 1} rows. Import up to ${MAX_IMPORT_ROWS} at a time.`);
  const fieldKeys = new Set(importFieldsOf(kind, customFields).map((f) => f.key));
  const map = mapping ?? autoMapping(kind, headers, customFields);
  for (const field of Object.values(map)) if (field && !fieldKeys.has(field)) throw new ImportFileError(`Unknown field “${field}”.`);
  const valuesOf = (row: string[]): Values => {
    const values: Values = {};
    headers.forEach((h, i) => {
      const field = map[h];
      // When two columns map to one field, the first non-empty wins.
      if (field && !values[field]?.trim()) values[field] = (row[i] ?? "").trim();
    });
    return values;
  };
  const data = rows
    .slice(1)
    .map((row, i) => ({ line: i + 2, values: valuesOf(row), blank: row.every((cell) => cell.trim() === "") }))
    .filter((r) => !r.blank);
  return { headers, mapping: Object.fromEntries(headers.map((h) => [h, map[h] ?? ""])), data };
}

async function plan(db: D1Database, importer: SessionUser, kind: ImportKind, csv: string, mapping: Record<string, string> | undefined, fileName: string) {
  const customFields = await loadCustomFields(db, kind);
  const file = readFile(csv, kind, mapping, customFields);
  const lookup = await loadLookup(db, importer, customFields);
  const companiesBefore = lookup.newCompanies.size;
  const rows = file.data.map(({ line, values: v }) => {
    if (kind === "companies") return planCompany(v, line, lookup);
    if (kind === "contacts") return planContact(v, line, lookup);
    if (kind === "leads") return planLead(v, line, lookup, fileName);
    return planDeal(v, line, lookup);
  });
  // A company import's own rows aren't "companies created along the way".
  const companiesCreated = kind === "companies" ? 0 : lookup.newCompanies.size - companiesBefore;
  return { file, rows, companiesCreated };
}

/** The dry run: what would happen, row by row, without writing anything. */
export async function analyseImport(db: D1Database, importer: SessionUser, kind: ImportKind, csv: string, mapping?: Record<string, string>, fileName = ""): Promise<ImportAnalysis> {
  const { file, rows, companiesCreated } = await plan(db, importer, kind, csv, mapping, fileName);
  const count = (o: RowOutcome) => rows.filter((r) => r.outcome === o).length;
  return {
    headers: file.headers,
    mapping: file.mapping,
    preset: detectPreset(file.headers),
    counts: { create: count("create"), skip: count("skip"), error: count("error"), companiesCreated },
    issues: rows
      .filter((r) => r.outcome !== "create")
      .slice(0, ISSUES_SHOWN)
      .map((r) => ({ line: r.line, outcome: r.outcome as RowIssue["outcome"], message: r.message ?? "" })),
    sample: file.data.slice(0, 5).map((r) => r.values),
  };
}

/**
 * Imports the rows that passed, in batches. The checks run again here, on the data as it is now, so a
 * duplicate added since the dry run is still skipped. Rows with a problem are left out; the rest go in.
 */
export async function runImport(db: D1Database, importer: SessionUser, kind: ImportKind, csv: string, mapping: Record<string, string> | undefined, fileName: string) {
  const { rows, companiesCreated } = await plan(db, importer, kind, csv, mapping, fileName);
  const toWrite = rows.filter((r) => r.outcome === "create");
  const at = nowIso();
  for (let i = 0; i < toWrite.length; i += ROWS_PER_BATCH) {
    await db.batch(toWrite.slice(i, i + ROWS_PER_BATCH).flatMap((r) => r.statements!(db, at)));
  }
  const counts = {
    created: toWrite.length,
    skipped: rows.filter((r) => r.outcome === "skip").length,
    failed: rows.filter((r) => r.outcome === "error").length,
    companiesCreated,
  };
  await auditStatement(db, { actorId: importer.id, action: "import.completed", objectType: kind, detail: { file: fileName, ...counts } }).run();
  return counts;
}
