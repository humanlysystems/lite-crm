import { parseCustomValues } from "./custom-fields";
import { z } from "zod";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { DAY } from "../lib/time";
import { type OwnerColumns, notFound, ownerJson } from "./common";
import { type TeamMember, parseTeam, teamJsonColumn } from "./teams";
export type { TeamMember } from "./teams";
import { canSee } from "./visibility";
import { assertEnabledCurrency } from "./currencies";
import { DEFAULT_PROFILE_ID_SQL } from "../invoices/billing-settings";
import { MAX_MINOR } from "./money";
import { type Guard, guardedAuditStatement } from "./versioned-write";

export interface DealRow extends OwnerColumns {
  id: string;
  name: string;
  company_id: string | null;
  company_name: string | null;
  company_owner_id: string | null;
  primary_contact_id: string | null;
  primary_first: string | null;
  primary_last: string | null;
  primary_owner_id: string | null;
  stage_id: string;
  stage_name: string;
  stage_probability: number;
  stage_entered_at: string;
  amount: number;
  currency: string;
  /** The business profile it invoices from. NULL only on rows from before migration 0021: the default. */
  business_id: string | null;
  expected_close: string | null;
  next_step: string;
  source_lead_id: string | null;
  source_json: string;
  outcome: "open" | "won" | "lost";
  closed_at: string | null;
  close_reason_id: string | null;
  close_reason_label: string | null;
  close_note: string;
  lost_to: string;
  custom_values?: string;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  next_task_subject?: string | null;
  next_task_due?: string | null;
  next_task_id?: string | null;
  /** JSON array of the team (deal_team), oldest first: [{ id, name, email, role }]. */
  team_json: string;
  owner_role: string | null;
  /** Products on the deal: while there are any, its amount is their total (src/crm/products.ts). */
  product_count?: number;
}


const DEAL_COLUMNS = `d.*, o.name AS owner_name, o.email AS owner_email, o.role AS owner_role,
  co.name AS company_name, co.owner_id AS company_owner_id,
  p.first_name AS primary_first, p.last_name AS primary_last, p.owner_id AS primary_owner_id,
  s.name AS stage_name, s.probability AS stage_probability, r.label AS close_reason_label,
  (SELECT count(*) FROM deal_products dp WHERE dp.deal_id = d.id) AS product_count,
  ${teamJsonColumn("deals", "d")}`;

const DEAL_FROM = `FROM deals d
  LEFT JOIN users o ON o.id = d.owner_id
  LEFT JOIN companies co ON co.id = d.company_id
  LEFT JOIN contacts p ON p.id = d.primary_contact_id
  JOIN stages s ON s.id = d.stage_id
  LEFT JOIN close_reasons r ON r.id = d.close_reason_id`;

export const DEAL_SELECT = `SELECT ${DEAL_COLUMNS} ${DEAL_FROM}`;

/** The deal's (alias d) next open task: soonest due first, undated last. Reports read it as the board does. */
export const NEXT_TASK_COLUMNS = `(SELECT a.subject FROM activities a WHERE a.deal_id = d.id AND a.type = 'task' AND a.done_at IS NULL AND a.archived_at IS NULL
    ORDER BY a.due_at IS NULL, a.due_at, a.created_at LIMIT 1) AS next_task_subject,
  (SELECT a.due_at FROM activities a WHERE a.deal_id = d.id AND a.type = 'task' AND a.done_at IS NULL AND a.archived_at IS NULL
    ORDER BY a.due_at IS NULL, a.due_at, a.created_at LIMIT 1) AS next_task_due,
  (SELECT a.id FROM activities a WHERE a.deal_id = d.id AND a.type = 'task' AND a.done_at IS NULL AND a.archived_at IS NULL
    ORDER BY a.due_at IS NULL, a.due_at, a.created_at LIMIT 1) AS next_task_id`;

/** The board card shows the deal's next open task, so the board query carries it along. */
export const BOARD_SELECT = `SELECT ${DEAL_COLUMNS},
  ${NEXT_TASK_COLUMNS}
  ${DEAL_FROM}`;

/**
 * BOARD_SELECT plus each deal's place in its stage, oldest in the stage first (`stage_rank`, from 1). The board's
 * first load keeps the first page of every column in one query.
 */
export const BOARD_RANKED_SELECT = `SELECT ${DEAL_COLUMNS},
  ${NEXT_TASK_COLUMNS},
  ROW_NUMBER() OVER (PARTITION BY d.stage_id ORDER BY d.stage_entered_at, d.id) AS stage_rank
  ${DEAL_FROM}`;

export const dealTeam = (row: Pick<DealRow, "team_json">): TeamMember[] => parseTeam(row);

/**
 * `related` is relatedScope() of the reader (null: no limit, as for webhooks); when set it is the reader's own id.
 * An Admin can link a rep's deal to another rep's company or contact; with other reps' records hidden, those
 * aren't named, and companyHidden / primaryContactHidden tell the deal form to leave the links alone rather than
 * send them back as "none". Whoever works the deal (its owner or team) always sees its company and primary contact:
 * the rule in visibility.ts lets them open both.
 */
export function dealJson(row: DealRow, related: string | null = null) {
  const team = dealTeam(row);
  const works = related !== null && (row.owner_id === related || team.some((member) => member.id === related));
  const companyHidden = row.company_id !== null && !works && !canSee(related, row.company_owner_id);
  const primaryContactHidden = row.primary_contact_id !== null && !works && !canSee(related, row.primary_owner_id);
  return {
    id: row.id,
    name: row.name,
    company: row.company_id && !companyHidden ? { id: row.company_id, name: row.company_name ?? "" } : null,
    companyHidden,
    primaryContact:
      row.primary_contact_id && !primaryContactHidden
        ? { id: row.primary_contact_id, name: `${row.primary_first ?? ""} ${row.primary_last ?? ""}`.trim() }
        : null,
    primaryContactHidden,
    owner: ownerJson(row),
    /** The owner's main role, for the Team box's owner row. */
    ownerRole: row.owner_id ? row.owner_role : null,
    team,
    stage: { id: row.stage_id, name: row.stage_name, probability: row.stage_probability },
    stageEnteredAt: row.stage_entered_at,
    amount: row.amount,
    currency: row.currency,
    /** More than 0: the amount is the products' total and can't be typed; the currency can't change. */
    productCount: row.product_count ?? 0,
    businessId: row.business_id,
    expectedClose: row.expected_close,
    nextStep: row.next_step,
    sourceLeadId: row.source_lead_id,
    source: JSON.parse(row.source_json) as Record<string, string>,
    outcome: row.outcome,
    closedAt: row.closed_at,
    closeReason: row.close_reason_id ? { id: row.close_reason_id, label: row.close_reason_label ?? "" } : null,
    closeNote: row.close_note,
    lostTo: row.lost_to,
    /** Custom field values by field id (src/crm/custom-fields.ts). */
    custom: parseCustomValues(row.custom_values),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    // Only the board query selects the next task; elsewhere the key is left out rather than sent as null.
    ...(row.next_task_subject !== undefined
      ? { nextTask: row.next_task_subject ? { id: row.next_task_id ?? "", subject: row.next_task_subject, dueAt: row.next_task_due ?? null } : null }
      : {}),
  };
}

export async function loadDeal(db: D1Database, id: string): Promise<DealRow> {
  const row = await db.prepare(`${DEAL_SELECT} WHERE d.id = ?`).bind(id).first<DealRow>();
  if (!row) throw notFound();
  return row;
}

// ---------- validation shared by create, edit and conversion ----------

export const DateOnly = z.iso.date();
export const MinorAmount = z.number().int().min(0).max(MAX_MINOR);

/** A live stage, or the first live stage when none is given. */
export async function resolveStage(db: D1Database, stageId: string | undefined): Promise<string> {
  const row = stageId
    ? await db.prepare("SELECT id FROM stages WHERE id = ? AND archived_at IS NULL").bind(stageId).first<{ id: string }>()
    : await db.prepare("SELECT id FROM stages WHERE archived_at IS NULL ORDER BY position LIMIT 1").first<{ id: string }>();
  if (!row) throw new AppError(400, "invalid_stage", "Pick a stage from the pipeline.");
  return row.id;
}

/** A company or contact a deal points at must exist and not be archived. */
export async function assertLiveRecord(db: D1Database, table: "companies" | "contacts", id: string | null | undefined): Promise<void> {
  if (!id) return;
  const row = await db.prepare(`SELECT archived_at FROM ${table} WHERE id = ?`).bind(id).first<{ archived_at: string | null }>();
  if (!row || row.archived_at) {
    throw new AppError(400, "invalid_link", table === "companies" ? "Pick a company that exists." : "Pick a contact that exists.");
  }
}

export { assertEnabledCurrency };

// ---------- creating a deal (by hand or from a lead) ----------

export interface NewDeal {
  id: string;
  name: string;
  companyId: string | null;
  primaryContactId: string | null;
  ownerId: string | null;
  stageId: string;
  amount: number;
  currency: string;
  /** Omitted: the default business profile. */
  businessId?: string | null;
  expectedClose: string | null;
  nextStep: string;
  sourceLeadId: string | null;
  source: Record<string, string>;
  /** The `custom_values` cell, already checked (src/crm/custom-fields.ts). Omitted: none. */
  customValues?: string;
}

const ALWAYS: Guard = { sql: "1 = 1", binds: [] };

/**
 * The statements that create a deal: the row, its first stage-history entry, the primary contact in
 * deal_contacts, and the audit entry. Each is an INSERT … SELECT … WHERE <guard>, so conversion can make all
 * of them depend on the lead update having happened (design §3); a hand-made deal passes no guard.
 */
export function newDealStatements(db: D1Database, deal: NewDeal, actorId: string, at: string, guard: Guard = ALWAYS): D1PreparedStatement[] {
  const statements = [
    db
      .prepare(
        `INSERT INTO deals (id, name, company_id, primary_contact_id, owner_id, stage_id, stage_entered_at, amount, currency, business_id,
           expected_close, next_step, source_lead_id, source_json, custom_values, created_at, updated_at, created_by, updated_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, ${DEFAULT_PROFILE_ID_SQL}), ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      )
      .bind(
        deal.id,
        deal.name,
        deal.companyId,
        deal.primaryContactId,
        deal.ownerId,
        deal.stageId,
        at,
        deal.amount,
        deal.currency,
        deal.businessId ?? null,
        deal.expectedClose,
        deal.nextStep,
        deal.sourceLeadId,
        JSON.stringify(deal.source),
        deal.customValues ?? "{}",
        at,
        at,
        actorId,
        actorId,
        ...guard.binds,
      ),
    db
      .prepare(
        `INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, actor_id, at)
         SELECT ?, ?, NULL, ?, ?, ? WHERE ${guard.sql}`,
      )
      .bind(newId(), deal.id, deal.stageId, actorId, at, ...guard.binds),
    guardedAuditStatement(db, guard, {
      actorId,
      action: "deal.created",
      objectType: "deal",
      objectId: deal.id,
      detail: { via: deal.sourceLeadId ? "conversion" : "manual", ...(deal.ownerId ? { owner: { from: null, to: deal.ownerId } } : {}) },
    }),
  ];
  if (deal.primaryContactId) {
    statements.splice(
      2,
      0,
      db
        .prepare(`INSERT INTO deal_contacts (deal_id, contact_id, role, created_at) SELECT ?, ?, 'other', ? WHERE ${guard.sql}`)
        .bind(deal.id, deal.primaryContactId, at, ...guard.binds),
    );
  }
  return statements;
}

// ---------- derived figures (design §3: cycle times are computed, never typed) ----------

/** Whole days between two instants, never negative. */
export function daysBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.floor((Date.parse(toIso) - Date.parse(fromIso)) / DAY));
}

interface HistoryStay {
  to_stage_id: string;
  at: string;
}

/**
 * Days spent in each stage. Each history row starts a stay that lasts until the next move, the close, or
 * now. A deal that was closed and reopened counts the closed spell in the stage it sat in; the closures list
 * shows that spell separately.
 */
export function daysPerStage(history: HistoryStay[], closedAt: string | null, now: string): Record<string, number> {
  const sorted = [...history].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const totals: Record<string, number> = {};
  sorted.forEach((stay, index) => {
    const end = sorted[index + 1]?.at ?? closedAt ?? now;
    totals[stay.to_stage_id] = (totals[stay.to_stage_id] ?? 0) + daysBetween(stay.at, end);
  });
  return totals;
}

export interface PocRow {
  start_date: string;
  planned_end: string;
  actual_end: string | null;
  outcome: "running" | "passed" | "failed" | "extended";
  criteria: string;
  notes: string;
  /** The PoC's fee in the deal's currency; null for a free PoC. */
  fee_minor: number | null;
  fee_off_deal_invoice: number;
}

export const LIVE_POC_OUTCOMES = ["running", "extended"] as const;

/** "Day N of M", counting both the first and last day, and whether a live PoC has run past its planned end. */
export function pocProgress(poc: Pick<PocRow, "start_date" | "planned_end" | "actual_end" | "outcome">, today: string) {
  const lastDay = poc.actual_end ?? today;
  const day = Math.max(0, Math.round((Date.parse(lastDay) - Date.parse(poc.start_date)) / DAY) + 1);
  const plannedDays = Math.round((Date.parse(poc.planned_end) - Date.parse(poc.start_date)) / DAY) + 1;
  const live = (LIVE_POC_OUTCOMES as readonly string[]).includes(poc.outcome);
  return { day, plannedDays, overdue: live && today > poc.planned_end };
}

export const todayUtc = (now = new Date()) => now.toISOString().slice(0, 10);

/** A business profile a deal can pick: one that exists and isn't archived. */
export async function assertLiveProfile(db: D1Database, id: string): Promise<void> {
  const row = await db.prepare("SELECT 1 AS yes FROM business_profiles WHERE id = ? AND archived_at IS NULL").bind(id).first();
  if (!row) throw new AppError(400, "unknown_business", "Pick a business profile that exists.");
}
