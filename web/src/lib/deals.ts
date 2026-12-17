// Shapes the Worker's deal routes return (src/routes/deals.ts, stages.ts, settings.ts). Kept by hand.
import type { CustomValues } from "./custom-fields";
import type { InvoiceStatus } from "./invoices";
import { useEffect, useState } from "react";
import { api } from "./api";
import type { Owner, TeamMember, TimelineEntry } from "./crm";
export type { TeamMember } from "./crm";
import type { Role } from "./types";
import type { DealProduct } from "./products";

export interface Stage {
  id: string;
  name: string;
  probability: number;
  openDeals?: number;
}

export type Outcome = "open" | "won" | "lost";

export interface Deal {
  id: string;
  name: string;
  company: { id: string; name: string } | null;
  /** Linked to another rep's company the reader can't see: company is null, but the link is there. */
  companyHidden: boolean;
  primaryContact: { id: string; name: string } | null;
  primaryContactHidden: boolean;
  owner: Owner | null;
  /** The owner's main role ("sales"), for the Team box. */
  ownerRole: Role | null;
  /** People who work the deal with its owner, oldest first. */
  team: TeamMember[];
  stage: { id: string; name: string; probability: number };
  stageEnteredAt: string;
  amount: number;
  currency: string;
  /** Products on the deal; while above 0 its amount is their total (mock products). */
  productCount: number;
  /** The business profile its invoices and documents come from (Settings › Business profiles). */
  businessId: string;
  expectedClose: string | null;
  nextStep: string;
  sourceLeadId: string | null;
  source: Record<string, string>;
  outcome: Outcome;
  closedAt: string | null;
  closeReason: { id: string; label: string } | null;
  closeNote: string;
  lostTo: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** Custom field values by field id (lib/custom-fields.ts). */
  custom: CustomValues;
  /** Board only. */
  nextTask?: { id: string; subject: string; dueAt: string | null } | null;
  /** Board only: why the deal needs attention, by the rule Reports › Pipeline counts. */
  attention?: DealAttention | null;
}

export type DealAttention = "task_overdue" | "stalled" | "close_passed";

export type PocOutcome = "running" | "passed" | "failed" | "extended";

export const POC_LABEL: Record<PocOutcome, string> = { running: "Running", passed: "Passed", failed: "Failed", extended: "Extended" };

export interface Poc {
  startDate: string;
  plannedEnd: string;
  actualEnd: string | null;
  outcome: PocOutcome;
  criteria: { text: string; met: boolean }[];
  notes: string;
  /** The fee in the deal's currency; null for a free PoC (mock poc-invoice). */
  feeMinor: number | null;
  feeOffDealInvoice: boolean;
  /** The live PoC invoice, if one was made. */
  invoice: { id: string; number: string | null; status: InvoiceStatus; paidAt: string | null } | null;
  day: number;
  plannedDays: number;
  overdue: boolean;
}

export type DealRole = "champion" | "buyer" | "technical" | "other";
export const DEAL_ROLE_LABEL: Record<DealRole, string> = { champion: "Champion", buyer: "Buyer", technical: "Technical", other: "Other" };

export type CostCategory = "travel" | "infrastructure" | "people" | "other";
export const COST_LABEL: Record<CostCategory, string> = { travel: "Travel", infrastructure: "Infrastructure", people: "People", other: "Other" };

export interface DealDetail {
  deal: Deal;
  contacts: { id: string; name: string; email: string | null; title: string; role: DealRole; primary: boolean; canOpen: boolean }[];
  stageHistory: { id: string; from: { id: string; name: string } | null; to: { id: string; name: string }; at: string; actorName: string | null }[];
  closures: {
    id: string;
    outcome: "won" | "lost";
    reason: string | null;
    note: string;
    lostTo: string;
    amount: number;
    currency: string;
    closedAt: string;
    closedByName: string | null;
    reopenedAt: string | null;
    reopenedByName: string | null;
    reopenNote: string;
  }[];
  poc: Poc | null;
  costs: {
    items: { id: string; date: string; category: CostCategory; amount: number; currency: string; note: string; createdByName: string | null }[];
    totals: Record<string, number>;
  };
  /** Products on the deal (mock products, frame 3). While there are any, the deal's amount is their total. */
  products: DealProduct[];
  /** The lead the deal was converted from, for the timeline's "Created from lead" line. */
  sourceLead: { name: string } | null;
  cycle: { leadToDealDays: number | null; daysOpen: number; daysInStage: Record<string, number> };
  timeline: TimelineEntry[];
}

export interface CloseReason {
  id: string;
  label: string;
}

export interface CurrencySettings {
  enabled: string[];
  default: string;
  openDeals: Record<string, number>;
}

// Stages, close reasons and currencies change rarely; one fetch per page load, refreshed after Settings saves.
const cache: { stages?: Promise<Stage[]>; reasons?: Promise<{ won: CloseReason[]; lost: CloseReason[] }>; currencies?: Promise<CurrencySettings> } = {};

export const loadStages = () => (cache.stages ??= api<{ stages: Stage[] }>("GET", "/api/stages").then((r) => r.stages));
export const loadCloseReasons = () => (cache.reasons ??= api<{ won: CloseReason[]; lost: CloseReason[] }>("GET", "/api/close-reasons"));
export const loadCurrencies = () => (cache.currencies ??= api<CurrencySettings>("GET", "/api/settings/currencies"));

export function forgetDealSettings(): void {
  delete cache.stages;
  delete cache.currencies;
}

/** The enabled currencies, default first, for pickers. Empty until loaded. */
export function useCurrencies(): CurrencySettings | null {
  const [value, setValue] = useState<CurrencySettings | null>(null);
  useEffect(() => {
    let live = true;
    loadCurrencies()
      .then((v) => live && setValue(v))
      .catch(() => {
        delete cache.currencies;
      });
    return () => {
      live = false;
    };
  }, []);
  return value;
}

/** Plain day count: "0 days", "1 day", "16 days". */
export const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/**
 * "28 Jan 2027" for a YYYY-MM-DD date, read as a calendar date (no time zone shift). With `short`, a date in
 * the current year drops the year ("30 Nov"), as the mock's cost lines do.
 */
export function calendarDate(ymd: string, short = false): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const sameYear = y === new Date().getFullYear();
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(short && sameYear ? {} : { year: "numeric" }) });
}

export const todayYmd = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};
