// The routing engine (design §8), shared by invoice approval and documents. Pure functions over the
// route_recipients rows of one subject, so every rule is unit tested without D1.
//
// A route is a list of recipients, each with a role and a step. Same step = in parallel; the next step opens
// when every approve/sign row of the current one is done. Copy rows never act: they get the final PDF only.

export type RouteRole = "approve" | "sign" | "copy";
export type RouteStatus = "waiting" | "approved" | "returned" | "signed" | "declined" | "cancelled";

export interface RouteEntry {
  id: string;
  step: number;
  role: RouteRole;
  status: RouteStatus;
}

/** A row someone still has to act on. Copy rows are never "to act on", whatever their status. */
const pending = (row: RouteEntry) => row.role !== "copy" && row.status === "waiting";

/** The lowest step with someone still to act: the only step anyone can act on. Null when nobody is left. */
export function currentStep(rows: readonly RouteEntry[]): number | null {
  let lowest: number | null = null;
  for (const row of rows) if (pending(row) && (lowest === null || row.step < lowest)) lowest = row.step;
  return lowest;
}

/** The rows open right now: waiting approve/sign rows in the current step. */
export function openRows<T extends RouteEntry>(rows: readonly T[]): T[] {
  const step = currentStep(rows);
  return step === null ? [] : rows.filter((r) => pending(r) && r.step === step);
}

/**
 * Where the route stands. `stopped` wins over everything: one Return or Decline ends the route, and the
 * other rows are cancelled by the caller in the same batch.
 */
export function routeState(rows: readonly RouteEntry[]): "open" | "complete" | "stopped" {
  if (rows.some((r) => r.status === "returned" || r.status === "declined")) return "stopped";
  return currentStep(rows) === null ? "complete" : "open";
}

/** True when this action opened a later step, so the people in it need telling. */
export function stepAdvanced(before: number | null, after: number | null): boolean {
  return before !== null && after !== null && after > before;
}

export interface RouteDraftEntry {
  role: RouteRole;
  step: number;
}

/**
 * The "In order" / "All at once" shortcut. In order: approve and sign rows get steps 1, 2, 3… in list order.
 * All at once: every approve and sign row is step 1. Copy rows sit after the last step either way; they
 * never hold a step open, so their number only keeps the list tidy.
 */
export function arrangeSteps<T extends RouteDraftEntry>(entries: readonly T[], mode: "in_order" | "all_at_once"): T[] {
  let step = 0;
  const acting = entries.map((e) => (e.role === "copy" ? e : { ...e, step: mode === "all_at_once" ? 1 : ++step }));
  const last = Math.max(1, ...acting.filter((e) => e.role !== "copy").map((e) => e.step));
  return acting.map((e) => (e.role === "copy" ? { ...e, step: last } : e));
}

/**
 * Steps as the sender typed them, renumbered to 1, 2, 3… with no gaps (2, 5, 5 → 1, 2, 2), so "the next step"
 * always exists. Order within the list is kept.
 */
export function compactSteps<T extends RouteDraftEntry>(entries: readonly T[]): T[] {
  const distinct = [...new Set(entries.filter((e) => e.role !== "copy").map((e) => e.step))].sort((a, b) => a - b);
  const renumber = new Map(distinct.map((step, i) => [step, i + 1]));
  const last = Math.max(1, distinct.length);
  return entries.map((e) => ({ ...e, step: e.role === "copy" ? last : renumber.get(e.step)! }));
}
