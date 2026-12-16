import { z } from "zod";
import { AppError } from "../lib/errors";
import { jsonCapForText } from "../lib/validate";
import type { RecordTable } from "./versioned-write";

/**
 * Custom fields (Settings › CRM › Custom fields). A record keeps its values in `custom_values`, a JSON object keyed
 * by field id; a field with no value has no key. Keys are written sorted, so a form saved unchanged compares equal
 * to what is stored and makes no write.
 */

export const CUSTOM_RECORD_TYPES = ["leads", "contacts", "companies", "deals"] as const satisfies readonly RecordTable[];
export const FIELD_TYPES = ["text", "long_text", "number", "date", "dropdown", "checkbox", "link"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const MAX_FIELDS_PER_TYPE = 30;
export const MAX_FIELD_NAME = 60;
export const MAX_CHOICES = 50;
export const MAX_CHOICE_LENGTH = 100;
const MAX_TEXT: Record<"text" | "long_text" | "link", number> = { text: 500, long_text: 5000, link: 1000 };
/** Above this a double stops holding whole numbers exactly; no CRM value needs more. */
const MAX_NUMBER = 1e15;

export interface CustomField {
  id: string;
  recordType: RecordTable;
  name: string;
  type: FieldType;
  choices: string[];
  position: number;
}

export type CustomValue = string | number | true;
export type CustomValues = Record<string, CustomValue>;

interface CustomFieldRow {
  id: string;
  record_type: RecordTable;
  name: string;
  type: FieldType;
  choices: string;
  position: number;
}

const fieldOf = (row: CustomFieldRow): CustomField => ({
  id: row.id,
  recordType: row.record_type,
  name: row.name,
  type: row.type,
  choices: JSON.parse(row.choices) as string[],
  position: row.position,
});

/** The fields of one record type, in their set order. */
export async function loadCustomFields(db: D1Database, recordType: RecordTable): Promise<CustomField[]> {
  const { results } = await db.prepare("SELECT * FROM custom_fields WHERE record_type = ? ORDER BY position, id").bind(recordType).all<CustomFieldRow>();
  return results.map(fieldOf);
}

export async function loadAllCustomFields(db: D1Database): Promise<CustomField[]> {
  const { results } = await db.prepare("SELECT * FROM custom_fields ORDER BY record_type, position, id").all<CustomFieldRow>();
  return results.map(fieldOf);
}

/** A stored `custom_values` cell. Anything that isn't a JSON object reads as no values rather than failing the record. */
export function parseCustomValues(json: string | null | undefined): CustomValues {
  try {
    const value: unknown = JSON.parse(json || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as CustomValues) : {};
  } catch {
    return {};
  }
}

export const serialiseCustomValues = (values: CustomValues): string =>
  JSON.stringify(Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

/** The JSON path of a field's value in `custom_values`. Field ids are our own ULIDs; the check keeps the path plain. */
export function valuePath(fieldId: string): string {
  if (!/^[0-9A-Za-z_-]+$/.test(fieldId)) throw new Error(`bad custom field id ${fieldId}`);
  return `$."${fieldId}"`;
}

export class InvalidCustomValue extends Error {}

const isRealDate = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(`${text}T00:00:00Z`).toISOString().startsWith(text);

function checkLink(text: string): string {
  if (text.length > MAX_TEXT.link) throw new InvalidCustomValue(`is longer than ${MAX_TEXT.link} characters`);
  // The value is drawn as a link: only web addresses get in, never javascript: or data:.
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidCustomValue("isn't a web address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InvalidCustomValue("must start with https:// or http://");
  return text;
}

/**
 * A value as the app's own forms send it: a string, a number for a number field, a boolean for a checkbox. Null, ""
 * and an unticked checkbox clear the field (null return). Anything else that doesn't fit throws InvalidCustomValue.
 */
export function checkValue(field: CustomField, raw: unknown): CustomValue | null {
  if (raw === null || raw === undefined || raw === "" || raw === false) return null;
  if (field.type === "checkbox") {
    if (raw === true) return true;
    throw new InvalidCustomValue("must be ticked or not");
  }
  if (field.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw) || Math.abs(raw) >= MAX_NUMBER) throw new InvalidCustomValue("isn't a number");
    return raw;
  }
  if (typeof raw !== "string") throw new InvalidCustomValue("isn't text");
  const text = raw.trim();
  if (text === "") return null;
  if (field.type === "date") {
    if (!isRealDate(text)) throw new InvalidCustomValue("isn't a date (YYYY-MM-DD)");
    return text;
  }
  if (field.type === "dropdown") {
    if (!field.choices.includes(text)) throw new InvalidCustomValue("isn't one of its choices");
    return text;
  }
  if (field.type === "link") return checkLink(text);
  if (text.length > MAX_TEXT[field.type]) throw new InvalidCustomValue(`is longer than ${MAX_TEXT[field.type]} characters`);
  return text;
}

/**
 * "1200", "-3.5", "1,200.50" → a number; null otherwise. A comma is only a thousands separator between groups of
 * three, so "1,5" or "12,50" (a decimal comma) is refused rather than read as 15 or 1250. Hex and exponents are refused too.
 */
export function parseNumberText(text: string): number | null {
  if (!/^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(text)) return null;
  const value = Number(text.replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

const TICKED = new Set(["yes", "y", "true", "1", "x", "on", "checked"]);
const UNTICKED = new Set(["no", "n", "false", "0", "off", "unchecked"]);

/**
 * A value that arrives as text: a CSV cell, a form or webhook submission. Numbers drop thousands separators, dates
 * take the usual spreadsheet forms, a dropdown matches its choice ignoring case, a checkbox reads yes/no words.
 */
export function parseTextValue(field: CustomField, raw: string): CustomValue | null {
  const text = raw.trim();
  if (text === "") return null;
  if (field.type === "number") {
    const value = parseNumberText(text);
    if (value === null || Math.abs(value) >= MAX_NUMBER) throw new InvalidCustomValue("isn't a number");
    return value;
  }
  if (field.type === "checkbox") {
    const word = text.toLowerCase();
    if (TICKED.has(word)) return true;
    if (UNTICKED.has(word)) return null;
    throw new InvalidCustomValue("isn't yes or no");
  }
  if (field.type === "date") {
    const iso = text.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? (Number.isNaN(Date.parse(text)) ? null : new Date(Date.parse(text)).toISOString().slice(0, 10));
    if (!iso || !isRealDate(iso)) throw new InvalidCustomValue("isn't a date");
    return iso;
  }
  if (field.type === "dropdown") {
    const choice = field.choices.find((c) => c.toLowerCase() === text.toLowerCase());
    if (!choice) throw new InvalidCustomValue("isn't one of its choices");
    return choice;
  }
  return checkValue(field, text);
}

/**
 * The byte cap for a record create or update body: room for every custom field of one record type filled to the
 * longest text a field takes, escaped, on top of the record's own fields.
 */
export const RECORD_JSON_BYTES = jsonCapForText(MAX_FIELDS_PER_TYPE * MAX_TEXT.long_text);

/** What record create and update bodies carry: field id → value, null to clear. */
export const CustomChangesBody = z
  .record(z.string().max(64), z.union([z.string().max(MAX_TEXT.long_text), z.number(), z.boolean(), z.null()]))
  .refine((changes) => Object.keys(changes).length <= MAX_FIELDS_PER_TYPE * 2, { message: "too many custom fields" })
  .optional();

/**
 * Applies a form's changes to the stored values. Ids of fields removed since the form opened are ignored. A value
 * that doesn't fit its field is a 400 naming the field. Returns the new cell and the names of the fields that changed.
 */
export function applyCustomChanges(fields: CustomField[], currentJson: string, changes: Record<string, unknown>): { json: string; changedNames: string[] } {
  const values = parseCustomValues(currentJson);
  const changedNames: string[] = [];
  for (const field of fields) {
    if (!(field.id in changes)) continue;
    let next: CustomValue | null;
    try {
      next = checkValue(field, changes[field.id]);
    } catch (error) {
      if (error instanceof InvalidCustomValue) throw new AppError(400, "invalid_custom_value", `${field.name} ${error.message}.`);
      throw error;
    }
    if ((values[field.id] ?? null) === next) continue;
    if (next === null) delete values[field.id];
    else values[field.id] = next;
    changedNames.push(field.name);
  }
  return { json: serialiseCustomValues(values), changedNames };
}

/** A record's values keyed by field name, in the fields' order: what the outgoing webhooks carry. */
export function valuesByName(fields: CustomField[], json: string): Record<string, CustomValue> {
  const values = parseCustomValues(json);
  return Object.fromEntries(fields.filter((f) => f.id in values).map((f) => [f.name, values[f.id]!]));
}

/**
 * Intake: submitted keys that name a field (ignoring case) fill it when the value parses. The rest, and any value
 * that doesn't fit, come back in `rest`, so nothing a source sent is lost and no lead is refused over a field.
 */
export function valuesFromNamed(fields: CustomField[], submitted: Record<string, string>): { values: CustomValues; rest: Record<string, string> } {
  const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f]));
  const values: CustomValues = {};
  const rest: Record<string, string> = {};
  for (const [key, raw] of Object.entries(submitted)) {
    const field = byName.get(key.trim().toLowerCase());
    let value: CustomValue | null = null;
    try {
      value = field && !(field.id in values) ? parseTextValue(field, raw) : null;
    } catch (error) {
      if (!(error instanceof InvalidCustomValue)) throw error;
    }
    if (field && value !== null) values[field.id] = value;
    else rest[key] = raw;
  }
  return { values, rest };
}

/**
 * How a dropdown's choice list changed. Renames are given by the editor as [from, to] pairs, never guessed: a
 * rename must take a choice that left to one that arrived. Every other choice that left is removed and cleared
 * from the records that had it. Returns null when a rename doesn't fit the two lists.
 */
export function choiceChanges(before: string[], after: string[], renames: [string, string][] = []): { renamed: [string, string][]; removed: string[] } | null {
  const left = before.filter((c) => !after.includes(c));
  const arrived = after.filter((c) => !before.includes(c));
  const froms = renames.map(([from]) => from);
  const tos = renames.map(([, to]) => to);
  const fits = renames.every(([from, to]) => left.includes(from) && arrived.includes(to)) && new Set(froms).size === froms.length && new Set(tos).size === tos.length;
  if (!fits) return null;
  return { renamed: renames, removed: left.filter((c) => !froms.includes(c)) };
}

/** A record's JSON as webhooks send it: values keyed by field name in `fields`, in place of the ids in `custom`. */
export function withNamedFields<T extends { custom: CustomValues }>(json: T, fields: CustomField[], cell: string): Omit<T, "custom"> & { fields: Record<string, CustomValue> } {
  const { custom: _byId, ...rest } = json;
  return { ...rest, fields: valuesByName(fields, cell) };
}

/** An edit's audit detail plus the names of the custom fields it changed (never their values). */
export const withCustomFieldNames = (detail: Record<string, unknown>, names: string[]) => (names.length ? { ...detail, customFields: names } : detail);

/**
 * A create or update body's `custom` against the record type's fields: the new cell and the changed names, or
 * null when the body has none, so callers skip loading the fields.
 */
export async function customUpdate(db: D1Database, recordType: RecordTable, currentJson: string, changes: Record<string, unknown> | undefined) {
  if (!changes) return null;
  return applyCustomChanges(await loadCustomFields(db, recordType), currentJson, changes);
}
