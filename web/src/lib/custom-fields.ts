import { useEffect, useState } from "react";
import { api } from "./api";
import { LOCALE } from "./format";

// Custom fields (Settings › CRM › Custom fields). The rules for each type live on the server
// (src/crm/custom-fields.ts); the form only shapes what it sends and catches a number that isn't one.

export type RecordType = "leads" | "contacts" | "companies" | "deals";
export type FieldType = "text" | "long_text" | "number" | "date" | "dropdown" | "checkbox" | "link";
export type CustomValue = string | number | true;
export type CustomValues = Record<string, CustomValue>;

export interface CustomField {
  id: string;
  name: string;
  type: FieldType;
  choices: string[];
  /** Admins only: how many records hold a value, archived ones included. */
  used?: number;
  /** Admins only, dropdowns: records per choice. */
  choiceCounts?: Record<string, number>;
}

export type CustomFieldLists = Record<RecordType, CustomField[]>;

export const FIELD_TYPE_LABEL: Record<FieldType, string> = {
  text: "Text",
  long_text: "Long text",
  number: "Number",
  date: "Date",
  dropdown: "Dropdown",
  checkbox: "Checkbox",
  link: "Link",
};

let cached: Promise<CustomFieldLists> | undefined;

export const loadCustomFields = () => (cached ??= api<CustomFieldLists>("GET", "/api/custom-fields"));

/** After a change in Settings, so the next form or panel reads the new list. */
export function forgetCustomFields(): void {
  cached = undefined;
}

/** The fields of one record type, in their set order. Empty until loaded, and when loading fails: records still show. */
export function useCustomFields(recordType: RecordType): CustomField[] {
  const [fields, setFields] = useState<CustomField[]>([]);
  useEffect(() => {
    let live = true;
    loadCustomFields()
      .then((lists) => live && setFields(lists[recordType]))
      .catch(() => {
        // A record without its custom fields still works; the next open tries again.
        forgetCustomFields();
      });
    return () => {
      live = false;
    };
  }, [recordType]);
  return fields;
}

/** A value as the record panel shows it: numbers grouped, dates as the app writes them, a ticked checkbox as Yes. */
export function displayValue(field: CustomField, value: CustomValue): string {
  if (value === true) return "Yes";
  if (typeof value === "number") return value.toLocaleString(LOCALE);
  if (field.type === "date") return new Date(`${value}T00:00:00`).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
  return value;
}

/** What a form edits: text for every input, a boolean for a checkbox. */
export type CustomDraft = Record<string, string | boolean>;

export function draftOf(fields: CustomField[], values: CustomValues = {}): CustomDraft {
  return Object.fromEntries(fields.map((f) => [f.id, f.type === "checkbox" ? values[f.id] === true : values[f.id] === undefined ? "" : String(values[f.id])]));
}

/**
 * The fields whose value the form changed, as the API takes them (null clears), or the message for a number that
 * isn't one. Only changed fields are sent, so a save never overwrites a value someone else set meanwhile.
 */
export function customChanges(fields: CustomField[], draft: CustomDraft, values: CustomValues = {}): { changes: Record<string, string | number | boolean | null> } | { error: string } {
  const changes: Record<string, string | number | boolean | null> = {};
  for (const field of fields) {
    const raw = draft[field.id];
    if (raw === undefined) continue;
    let next: CustomValue | null;
    if (field.type === "checkbox") next = raw === true ? true : null;
    else if (String(raw).trim() === "") next = null;
    else if (field.type === "number") {
      const text = String(raw).trim();
      // As the server reads it (parseNumberText): a comma only between groups of three, so "1,5" isn't taken as 15.
      next = /^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(text) ? Number(text.replace(/,/g, "")) : NaN;
      if (!Number.isFinite(next)) return { error: `${field.name} isn't a number. Use digits, like 48000 or 48,000.50.` };
    } else next = String(raw).trim();
    if ((values[field.id] ?? null) !== next) changes[field.id] = next;
  }
  return { changes };
}

/**
 * A record form's custom fields: the list, the draft the inputs edit and the changes to send. The draft starts
 * from the record's values and follows the field list as it loads, until the person types in a custom field.
 */
export function useCustomFieldForm(recordType: RecordType, values: CustomValues | undefined) {
  const fields = useCustomFields(recordType);
  const [edited, setEdited] = useState<CustomDraft | null>(null);
  const draft = edited ?? draftOf(fields, values);
  return {
    fields,
    draft,
    setDraft: setEdited,
    reset: () => setEdited(null),
    changes: () => customChanges(fields, draft, values),
  };
}

/**
 * How a dropdown edit changes its choices. One choice swapped for one new one is a rename (fixing a choice's text),
 * so its records keep the value. Anything more is not guessed: every choice that left is removed and cleared from
 * its records, and the sheet says how many. The server applies exactly the renames sent.
 */
export function choiceEdit(before: string[], after: string[]): { renames: [string, string][]; removed: string[] } {
  const left = before.filter((c) => !after.includes(c));
  const arrived = after.filter((c) => !before.includes(c));
  if (left.length === 1 && arrived.length === 1) return { renames: [[left[0]!, arrived[0]!]], removed: [] };
  return { renames: [], removed: left };
}
