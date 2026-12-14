import { api } from "./api";

/** The record lists bulk actions run on. The Pipeline's records are deals. */
export type BulkList = "leads" | "contacts" | "companies" | "deals";

export type BulkAction =
  | { type: "owner"; ownerId: string | null }
  | { type: "status"; status: string }
  | { type: "stage"; stageId: string }
  | { type: "field"; fieldId: string; value: string | number | boolean | null }
  | { type: "archive" }
  | { type: "restore" };

export interface BulkOutcome {
  changed: number;
  changedIds: string[];
  skipped: { reason: string; count: number }[];
}

/** The server's limit for one action (src/crm/bulk-ids.ts). */
export const BULK_LIMIT = 1000;

export const SINGULAR: Record<BulkList, string> = { leads: "lead", contacts: "contact", companies: "company", deals: "deal" };

/** "1 lead", "3 leads". */
export const countOf = (list: BulkList, n: number) => `${n.toLocaleString()} ${n === 1 ? SINGULAR[list] : list}`;

export const runBulk = (list: BulkList, ids: string[], action: BulkAction) => api<BulkOutcome>("POST", "/api/bulk", { list, ids, action });

/** Every id the list's filters match, for "Select all that match". */
export const matchingIds = (list: Exclude<BulkList, "deals">, query: string) => api<{ ids: string[]; tooMany: boolean }>("GET", `/api/${list}/ids?${query}`);

/**
 * The result line after an action (mock frame 6): what changed, then every skipped count with its reason, so a
 * record that didn't change is never left out in silence.
 */
export function outcomeText(list: BulkList, done: string, outcome: BulkOutcome): string {
  const skipped = outcome.skipped.map((s) => `${s.count.toLocaleString()} ${s.count === 1 ? "was" : "were"} skipped: ${s.reason}`);
  return [`${done.replace("{n}", countOf(list, outcome.changed))}.`, ...skipped].join(" ");
}
