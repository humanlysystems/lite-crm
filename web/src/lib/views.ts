import { api } from "./api";
import type { CustomField } from "./custom-fields";
import { LEAD_STATUS_LABEL } from "./crm";

// Saved views and the Filter sheet (mock saved-views). Filters are kept as the sheet's choices, with dates relative
// ("last 7 days"), and turned into the list API's query (src/crm/list-filters.ts) each time a list loads.

export type ViewList = "leads" | "contacts" | "companies" | "pipeline";

/** Every choice is a string; "" or a missing key is "any". `custom` is keyed by custom field id. */
export interface Filters {
  /** Leads only: the Open, Unassigned and All buttons. */
  seg?: string;
  owner?: string;
  status?: string;
  /** Leads only: "manual" or "site:<name>". */
  source?: string;
  created?: string;
  company?: string;
  /** Shown in the pill and the sheet only. Never saved or put in the address: it is looked up as the reader. */
  companyName?: string;
  stage?: string;
  amount?: string;
  close?: string;
  custom?: Record<string, string>;
}

export interface SavedView {
  id: string;
  list: ViewList;
  name: string;
  filters: Filters;
  shared: boolean;
  mine: boolean;
  canEdit: boolean;
  maker: string;
}

export interface Choice {
  value: string;
  label: string;
}

export const LIST_NOUN: Record<ViewList, string> = { leads: "leads", contacts: "contacts", companies: "companies", pipeline: "deals" };

export const STATUS_CHOICES: Choice[] = [
  { value: "new,working", label: "New or Working" },
  ...(["new", "working", "qualified", "disqualified", "converted"] as const).map((s) => ({ value: s, label: LEAD_STATUS_LABEL[s] })),
];

export const CREATED_CHOICES: Choice[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
];

/** Number filters as the server's ranges: `range:<from>:<to>`, from included, to excluded. */
export const NUMBER_CHOICES: Choice[] = [
  { value: "range::1000", label: "Under 1k" },
  { value: "range::10000", label: "Under 10k" },
  { value: "range:10000:50000", label: "10k to 50k" },
  { value: "range:10000:", label: "Over 10k" },
  { value: "range:25000:", label: "Over 25k" },
  { value: "range:50000:", label: "Over 50k" },
  { value: "range:100000:", label: "Over 100k" },
];

export const DATE_CHOICES: Choice[] = [
  { value: "past", label: "Before today" },
  { value: "this_month", label: "This month" },
  { value: "next_30d", label: "Next 30 days" },
  { value: "this_quarter", label: "This quarter" },
  { value: "next_quarter", label: "Next quarter" },
];

export const EMPTY_CHOICE: Choice = { value: "empty", label: "Empty" };

/** The custom field types the Filter sheet offers. Text fields aren't filters: Search covers them. */
export const FILTERABLE_TYPES = new Set(["dropdown", "checkbox", "number", "date"]);

export function customChoices(field: CustomField): Choice[] {
  if (field.type === "checkbox") return [{ value: "checked", label: "Checked" }, { value: "unchecked", label: "Not checked" }];
  if (field.type === "dropdown") return [...field.choices.map((c) => ({ value: `is:${c}`, label: c })), EMPTY_CHOICE];
  if (field.type === "number") return [...NUMBER_CHOICES, EMPTY_CHOICE];
  return [...DATE_CHOICES, EMPTY_CHOICE];
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** A relative date choice as a day range in the person's own calendar, both ends included. */
export function dateRange(token: string, now = new Date()): string {
  if (token === "empty") return "empty";
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const quarter = Math.floor(today.getMonth() / 3) * 3;
  const span = (from: Date | null, to: Date) => `range:${from ? day(from) : ""}:${day(to)}`;
  if (token === "past") return span(null, addDays(today, -1));
  if (token === "this_month") return span(new Date(today.getFullYear(), today.getMonth(), 1), new Date(today.getFullYear(), today.getMonth() + 1, 0));
  if (token === "next_30d") return span(today, addDays(today, 30));
  if (token === "this_quarter") return span(new Date(today.getFullYear(), quarter, 1), new Date(today.getFullYear(), quarter + 3, 0));
  return span(new Date(today.getFullYear(), quarter + 3, 1), new Date(today.getFullYear(), quarter + 6, 0));
}

/** The start of a "Received" or "Added" choice, as an instant. */
export function createdFrom(token: string, now = new Date()): string {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = { today: 0, "7d": 7, "30d": 30, "90d": 90 }[token] ?? 0;
  return (days === 0 ? midnight : new Date(now.getTime() - days * 86_400_000)).toISOString();
}

/** The list API's query for these filters. Custom fields not in `fields` (deleted since) are left out. */
export function filterQuery(list: ViewList, filters: Filters, fields: CustomField[]): URLSearchParams {
  const q = new URLSearchParams();
  if (list === "leads") q.set("view", filters.seg || "open");
  if (filters.owner) q.set("owner", filters.owner);
  if (filters.status) q.set("status", filters.status);
  if (filters.source) q.set("site", filters.source === "manual" ? "" : filters.source.replace(/^site:/, ""));
  if (filters.created) q.set("createdFrom", createdFrom(filters.created));
  if (filters.company) q.set("company", filters.company);
  if (filters.stage) q.set("stage", filters.stage);
  if (filters.amount) q.set("amount", filters.amount);
  if (filters.close) q.set("close", dateRange(filters.close));
  for (const field of fields) {
    const choice = filters.custom?.[field.id];
    if (choice) q.set(`cf_${field.id}`, field.type === "date" ? dateRange(choice) : choice);
  }
  return q;
}

/** Filters without "any" choices and without custom fields that no longer exist, so two equal views compare equal. */
export function cleanFilters(filters: Filters, fields: CustomField[] | null): Filters {
  // Filters can come from the address, so anything that isn't a string is dropped rather than trusted.
  const given = filters.custom && typeof filters.custom === "object" ? filters.custom : {};
  // With the field list known, only fields the sheet can filter on stay; the server refuses the others.
  const custom = Object.fromEntries(
    Object.entries(given).filter(([id, v]) => typeof v === "string" && v !== "" && (!fields || fields.some((f) => f.id === id && FILTERABLE_TYPES.has(f.type)))),
  );
  const plain = Object.fromEntries(Object.entries(filters).filter(([k, v]) => k !== "custom" && typeof v === "string" && v !== ""));
  if (!plain.company) delete plain.companyName;
  // "" is a name that couldn't be looked up; keep it so the lookup isn't repeated.
  if (plain.company && filters.companyName === "") plain.companyName = "";
  return { ...plain, ...(Object.keys(custom).length ? { custom } : {}) } as Filters;
}

const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

/** What a view stores and the address carries: the choices, without the company's display name. */
export function storedFilters(filters: Filters): Filters {
  const { companyName: _shownOnly, ...stored } = filters;
  return stored;
}

// The Open, Unassigned and All choice is part of a view (mock frame 1: a view remembers it), so it counts here.
export const sameFilters = (a: Filters, b: Filters) => sortedJson(storedFilters(a)) === sortedJson(storedFilters(b));

/** Whether any filter is set. The Open, Unassigned and All buttons are not filters: they have their own control. */
export const hasFilters = (filters: Filters) => Object.keys(filters).some((k) => k !== "seg");

export const loadViews = (list: ViewList) => api<{ views: SavedView[] }>("GET", `/api/views?list=${list}`).then((r) => r.views);

export const createView = (body: { list: ViewList; name: string; filters: Filters; shared: boolean }) =>
  api<{ view: SavedView }>("POST", "/api/views", { ...body, filters: storedFilters(body.filters) }).then((r) => r.view);

export const updateView = (id: string, body: { name?: string; filters?: Filters; shared?: boolean }) =>
  api<{ view: SavedView }>("PATCH", `/api/views/${encodeURIComponent(id)}`, body.filters ? { ...body, filters: storedFilters(body.filters) } : body).then((r) => r.view);

export const deleteView = (id: string) => api<{ ok: true }>("DELETE", `/api/views/${encodeURIComponent(id)}`);

// The last view opened on each list opens again next time, on this browser.
const lastViewKey = (list: ViewList) => `lite-crm.view.${list}`;

export function rememberView(list: ViewList, id: string | null): void {
  try {
    if (id) localStorage.setItem(lastViewKey(list), id);
    else localStorage.removeItem(lastViewKey(list));
  } catch {
    // Storage can be off (private windows); the list then opens unfiltered, as before.
  }
}

export function rememberedView(list: ViewList): string | null {
  try {
    return localStorage.getItem(lastViewKey(list));
  } catch {
    return null;
  }
}

/** Filters in the address: base64url JSON, so a copied link opens the same list. */
export function encodeFilters(filters: Filters): string {
  const bytes = new TextEncoder().encode(JSON.stringify(storedFilters(filters)));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeFilters(text: string): Filters | null {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0))));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Filters) : null;
  } catch {
    return null;
  }
}
