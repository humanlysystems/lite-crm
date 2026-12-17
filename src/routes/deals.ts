import { CustomChangesBody, RECORD_JSON_BYTES, customUpdate, withCustomFieldNames } from "../crm/custom-fields";
import { type Context, Hono } from "hono";
import { dealAttention, usualStageDays } from "../crm/deal-attention";
import { z } from "zod";
import { auditStatement, auditStatementAfterChange } from "../audit";
import { requireUser } from "../auth/require-user";
import { worksDealsSql } from "../auth/roles";
import { ARCHIVE_CONFIG, archiveRoutes } from "../crm/archive";
import { ListPaging, VersionBody, notFound, pageOf, parseQuery, requireWriter, text, updatedSinceBinds, updatedSinceSql } from "../crm/common";
import {
  BOARD_RANKED_SELECT,
  BOARD_SELECT,
  DEAL_SELECT,
  DateOnly,
  type DealRow,
  LIVE_POC_OUTCOMES,
  MinorAmount,
  type PocRow,
  assertEnabledCurrency,
  assertLiveProfile,
  assertLiveRecord,
  dealTeam,
  daysBetween,
  daysPerStage,
  dealJson,
  loadDeal,
  newDealStatements,
  pocProgress,
  resolveStage,
  todayUtc,
} from "../crm/deals";
import { newDealCurrency } from "../crm/currencies";
import { CommonFilterParams, createdSql, customFiltersSql, dealAmountSql, expectedCloseSql, joinSql, ownerSql } from "../crm/list-filters";
import { addMemberStatements, ownerChangeTeamStatements, removeMemberStatements } from "../crm/teams";
import { assertActiveOwner, assertOwnerChangeAllowed } from "../crm/owners";
import { loadTimeline, withRemoveRights } from "../crm/timeline";
import { MAX_DEAL_PRODUCTS, MAX_LINE_MINOR, type ProductRow, dealAmountStatement, dealHasProducts, dealLineAmounts, dealProductJson, lineAmountMinor, loadDealProducts } from "../crm/products";
import { discountProblem } from "../invoices/totals";
import { assertLinkable, assertVisible, canSee, canSeeRecord, guardRecord, ownerScope, relatedScope, visibleFilter, visibleSqlWithParam } from "../crm/visibility";
import { type ColumnValues, type Guard, changeDetail, changedFields, ifWritten, versionedUpdate } from "../crm/versioned-write";
import { dealEventData, dealEventJson, emitSafely } from "../events";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const Id = z.string().max(64);
const Currency = z.string().regex(/^[A-Z]{3}$/);

const DealFields = z.object({
  name: text(200).min(1).optional(),
  companyId: Id.nullable().optional(),
  primaryContactId: Id.nullable().optional(),
  ownerId: Id.nullable().optional(),
  amount: MinorAmount.optional(),
  currency: Currency.optional(),
  businessId: Id.optional(),
  expectedClose: DateOnly.nullable().optional(),
  nextStep: text(500).optional(),
  custom: CustomChangesBody,
});
const CreateBody = DealFields.extend({ name: text(200).min(1), stageId: Id.optional() });
const UpdateBody = DealFields.extend(VersionBody.shape);

const ListParams = ListPaging.extend({
  view: z.enum(["open", "won", "lost", "all"]).default("open"),
  owner: z.enum(["me", "anyone"]).default("anyone"),
  cursor: Id.optional(),
});
/** The board's filters (mock saved-views, frame 6). `amount` and `close` are list-filters ranges. */
const BoardParams = CommonFilterParams.extend({ stage: Id.optional(), amount: z.string().max(80).optional(), close: z.string().max(80).optional() });
const BoardColumnParams = BoardParams.extend({ stage: Id, cursor: z.string().max(128).optional() });
type BoardFilterParams = z.infer<typeof BoardParams>;

/** How many cards each Pipeline column loads at a time (mock external-and-paging, frame 4). */
const BOARD_COLUMN_PAGE = 50;

/**
 * Where a column's next page starts: the last loaded deal's stage_entered_at and id. Keyset, not an offset, so
 * deals moved in or out meanwhile don't shift what comes next.
 */
const boardCursor = (row: { stage_entered_at: string; id: string }) => `${row.stage_entered_at}|${row.id}`;

function parseBoardCursor(cursor: string): { enteredAt: string; id: string } {
  const at = cursor.lastIndexOf("|");
  if (at <= 0) throw new AppError(400, "bad_cursor", "That page link is out of date. Reload the board.");
  return { enteredAt: cursor.slice(0, at), id: cursor.slice(at + 1) };
}

/** One column's head: every open deal in the stage, counted and summed per currency, loaded or not. */
interface BoardColumn {
  count: number;
  byCurrency: Record<string, { count: number; amount: number }>;
  nextCursor: string | null;
}

const StageBody = VersionBody.extend({ stageId: Id });
const PocOutcomeOnClose = z.enum(["passed", "failed"]);
const WonBody = VersionBody.extend({
  reasonId: Id.nullable().optional(),
  note: text(2000).default(""),
  amount: MinorAmount.optional(),
  pocOutcome: PocOutcomeOnClose.optional(),
});
const LostBody = VersionBody.extend({
  reasonId: Id,
  note: text(2000).default(""),
  lostTo: text(200).default(""),
  pocOutcome: PocOutcomeOnClose.optional(),
});
const ReopenBody = VersionBody.extend({ note: text(2000).min(1) });

const DealContactBody = z.object({ role: z.enum(["champion", "buyer", "technical", "other"]).default("other") });

const PocBody = z
  .object({
    startDate: DateOnly,
    plannedEnd: DateOnly,
    actualEnd: DateOnly.nullable().default(null),
    outcome: z.enum(["running", "passed", "failed", "extended"]).default("running"),
    criteria: z.array(z.object({ text: text(300).min(1), met: z.boolean().default(false) })).max(30).default([]),
    notes: text(5000).default(""),
    // Omitted by clients from before paid PoCs: the PoC keeps the fee and choice it has.
    feeMinor: MinorAmount.min(1).nullable().optional(),
    feeOffDealInvoice: z.boolean().optional(),
  })
  .refine((b) => b.plannedEnd >= b.startDate, { message: "planned end before start" })
  .refine((b) => b.actualEnd === null || b.actualEnd >= b.startDate, { message: "actual end before start" });

const Quantity = z.number().int().min(1).max(1_000_000_000);
const LineWithinLimit = { message: "line amount too large" };
const lineWithinLimit = (line: { quantityMilli: number; unitPriceMinor: number }) => lineAmountMinor(line.quantityMilli, line.unitPriceMinor) <= MAX_LINE_MINOR;
// A percentage (1000 = 10%) or an amount off the line (mock discounts, frame 1); null or omitted for none.
const DiscountFields = { discountBp: z.number().int().min(0).max(10_000).nullable().default(null), discountMinor: MinorAmount.nullable().default(null) };
const DealProductBody = z.object({ productId: Id, quantityMilli: Quantity, unitPriceMinor: MinorAmount, ...DiscountFields }).refine(lineWithinLimit, LineWithinLimit);
// A change that leaves both discount fields out keeps the line's discount; sending either sets the discount anew.
const DealProductPatch = z
  .object({ quantityMilli: Quantity, unitPriceMinor: MinorAmount, discountBp: DiscountFields.discountBp.removeDefault().optional(), discountMinor: DiscountFields.discountMinor.removeDefault().optional() })
  .refine(lineWithinLimit, LineWithinLimit);
/** Refuses a discount the line can't take, with the reason (both kinds, more than the line). */
function assertDiscount(line: { quantityMilli: number; unitPriceMinor: number; discountBp: number | null; discountMinor: number | null }): void {
  const problem = discountProblem(line);
  if (problem) throw new AppError(400, "bad_discount", problem);
}
/** Guards a write to a deal's lines on the deal (bound as the last parameter) still being open and live. */
const OPEN_LIVE_DEAL_SQL = "EXISTS (SELECT 1 FROM deals WHERE id = ? AND outcome = 'open' AND archived_at IS NULL)";

const CostBody = z.object({
  date: DateOnly,
  category: z.enum(["travel", "infrastructure", "people", "other"]),
  amount: MinorAmount.refine((n) => n > 0),
  currency: Currency,
  note: text(500).default(""),
});

/** "Mine" on the deals list and board: deals the reader owns or is on the team of (bind the reader twice). */
const OWNER_ME_SQL = " AND (d.owner_id = ? OR EXISTS (SELECT 1 FROM deal_team mt WHERE mt.deal_id = d.id AND mt.user_id = ?))";

const VIEW_SQL = { open: "d.outcome = 'open'", won: "d.outcome = 'won'", lost: "d.outcome = 'lost'", all: "1 = 1" } as const;

/** The board's open, live deals the reader may see, narrowed by the board's filters. */
async function boardFilter(c: Context<AppEnv>, params: BoardFilterParams, owner: string | null): Promise<{ sql: string; binds: unknown[] }> {
  const scope = visibleFilter(owner, "deals", "d");
  const filters = joinSql(
    ownerSql(params.owner, c.get("user").id, "deals", "d"),
    params.stage ? { sql: " AND d.stage_id = ?", binds: [params.stage] } : { sql: "", binds: [] },
    dealAmountSql(params.amount),
    expectedCloseSql("d", params.close),
    createdSql("d", params.createdFrom, params.createdTo),
    await customFiltersSql(c.env.DB, "deals", c.req.query(), "d"),
  );
  return { sql: `d.archived_at IS NULL AND d.outcome = 'open'${filters.sql}${scope.sql}`, binds: [...filters.binds, ...scope.binds] };
}

/** Board rows as cards: the deal, plus whether it needs attention (an overdue task, a long stay). */
async function boardCards(c: Context<AppEnv>, owner: string | null, rows: DealRow[]) {
  const [related, usual] = await Promise.all([relatedScope(c), usualStageDays(c.env.DB, owner)]);
  const now = Date.now();
  return rows.map((row) => ({ ...dealJson(row, related), attention: dealAttention(row, usual, now) }));
}

function assertOpenAndLive(deal: DealRow): void {
  if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
  if (deal.outcome !== "open") throw new AppError(409, "locked", "This deal is closed. Reopen it to make changes.");
}

/** A deal's PoC with its live (not voided) PoC invoice, if one exists. */
type PocWithInvoice = PocRow & { invoice_id: string | null; invoice_number: string | null; invoice_status: string | null; invoice_paid_at: string | null };

async function loadPoc(db: D1Database, dealId: string): Promise<PocWithInvoice | null> {
  return db
    .prepare(
      `SELECT p.start_date, p.planned_end, p.actual_end, p.outcome, p.criteria, p.notes, p.fee_minor, p.fee_off_deal_invoice,
              i.id AS invoice_id, i.number AS invoice_number, i.status AS invoice_status, i.paid_at AS invoice_paid_at
         FROM deal_pocs p LEFT JOIN invoices i ON i.poc_deal_id = p.deal_id AND i.status != 'void'
        WHERE p.deal_id = ?`,
    )
    .bind(dealId)
    .first<PocWithInvoice>();
}

/** A live (not voided) PoC invoice of the deal bound as the parameter. */
const LIVE_POC_INVOICE_SQL = "poc_deal_id = ? AND status != 'void'";

const pocFeeInvoiced = () => new AppError(409, "poc_invoiced", "The PoC fee is on its invoice. Delete that draft, or credit the sent invoice, to change the fee.");

async function assertCloseReason(db: D1Database, reasonId: string, kind: "won" | "lost"): Promise<void> {
  const row = await db.prepare("SELECT 1 AS yes FROM close_reasons WHERE id = ? AND kind = ? AND active = 1").bind(reasonId, kind).first();
  if (!row) throw new AppError(400, "invalid_reason", "Pick a reason from the list.");
}

/**
 * A running or extended PoC has to end when the deal closes, and the person closing says how it went.
 * Returns the statement that records it (guarded on the close), or nothing when there's no live PoC.
 */
function pocCloseStatement(
  db: D1Database,
  dealId: string,
  poc: PocRow | null,
  pocOutcome: "passed" | "failed" | undefined,
  guard: Guard,
  actorId: string,
  at: string,
): D1PreparedStatement[] {
  if (!poc || !(LIVE_POC_OUTCOMES as readonly string[]).includes(poc.outcome)) return [];
  if (!pocOutcome) throw new AppError(409, "poc_running", "The PoC is still running. Say whether it passed or failed.");
  return [
    db
      .prepare(
        `UPDATE deal_pocs SET outcome = ?, actual_end = COALESCE(actual_end, ?), updated_at = ?, updated_by = ?
          WHERE deal_id = ? AND ${guard.sql}`,
      )
      .bind(pocOutcome, at.slice(0, 10), at, actorId, dealId, ...guard.binds),
  ];
}

/**
 * `access`: the reader's ownerScope and relatedScope. With other reps' records hidden, the deal's contacts and
 * activities that belong to another rep are left out (as on lead, contact and company pages); visible, contacts
 * are listed with canOpen so the page doesn't link what the reader can't open.
 */
async function dealDetail(db: D1Database, row: DealRow, access: { scope: string | null; related: string | null } = { scope: null, related: null }) {
  const id = row.id;
  const team = dealTeam(row);
  // The owner and the team work the deal together: each sees everyone's notes and tasks on it, and all of its
  // people (the rule in visibility.ts lets them open those contacts).
  const worksDeal = access.scope !== null && (row.owner_id === access.scope || team.some((member) => member.id === access.scope));
  const contactsRelated = worksDeal ? null : access.related;
  const workers = worksDeal ? [row.owner_id, ...team.map((member) => member.id)].filter((v): v is string => v !== null) : [];
  const [contacts, history, closures, costs, poc, lead, products] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, p.first_name, p.last_name, p.email, p.title, p.owner_id, dc.role
           FROM deal_contacts dc JOIN contacts p ON p.id = dc.contact_id
          WHERE dc.deal_id = ?1 AND (?2 IS NULL OR p.owner_id = ?2) ORDER BY dc.created_at`,
      )
      .bind(id, contactsRelated)
      .all<{ id: string; first_name: string; last_name: string; email: string | null; title: string; owner_id: string | null; role: string }>(),
    db
      .prepare(
        `SELECT h.write_id, h.from_stage_id, f.name AS from_name, h.to_stage_id, t.name AS to_name, h.at, u.name AS actor_name
           FROM deal_stage_history h
           LEFT JOIN stages f ON f.id = h.from_stage_id
           JOIN stages t ON t.id = h.to_stage_id
           LEFT JOIN users u ON u.id = h.actor_id
          WHERE h.deal_id = ? ORDER BY h.at`,
      )
      .bind(id)
      .all<{ write_id: string; from_stage_id: string | null; from_name: string | null; to_stage_id: string; to_name: string; at: string; actor_name: string | null }>(),
    db
      .prepare(
        `SELECT c.write_id, c.outcome, r.label AS reason, c.note, c.lost_to, c.amount, c.currency, c.closed_at,
                cb.name AS closed_by_name, c.reopened_at, rb.name AS reopened_by_name, c.reopen_note
           FROM deal_closures c
           LEFT JOIN close_reasons r ON r.id = c.reason_id
           LEFT JOIN users cb ON cb.id = c.closed_by
           LEFT JOIN users rb ON rb.id = c.reopened_by
          WHERE c.deal_id = ? ORDER BY c.closed_at DESC`,
      )
      .bind(id)
      .all<{
        write_id: string;
        outcome: "won" | "lost";
        reason: string | null;
        note: string;
        lost_to: string;
        amount: number;
        currency: string;
        closed_at: string;
        closed_by_name: string | null;
        reopened_at: string | null;
        reopened_by_name: string | null;
        reopen_note: string;
      }>(),
    db
      .prepare(
        `SELECT c.id, c.date, c.category, c.amount, c.currency, c.note, u.name AS created_by_name
           FROM deal_costs c LEFT JOIN users u ON u.id = c.created_by
          WHERE c.deal_id = ? AND c.archived_at IS NULL ORDER BY c.date DESC, c.created_at DESC`,
      )
      .bind(id)
      .all<{ id: string; date: string; category: string; amount: number; currency: string; note: string; created_by_name: string | null }>(),
    loadPoc(db, id),
    row.source_lead_id
      ? db
          .prepare(`SELECT created_at, name, email, COALESCE(${visibleSqlWithParam("leads", "leads", "?2")}, 0) AS can_open FROM leads WHERE id = ?1`)
          .bind(row.source_lead_id, access.scope)
          .first<{ created_at: string; name: string; email: string | null; can_open: number }>()
      : Promise.resolve(null),
    loadDealProducts(db, id),
  ]);

  const now = nowIso();
  const stageDays = daysPerStage(history.results, row.closed_at, now);
  // Costs are added up per currency and never across currencies (design §3).
  const costTotals: Record<string, number> = {};
  for (const cost of costs.results) costTotals[cost.currency] = (costTotals[cost.currency] ?? 0) + cost.amount;

  return {
    deal: dealJson(row, access.related),
    contacts: contacts.results.map((p) => ({
      id: p.id,
      name: `${p.first_name} ${p.last_name}`.trim() || (p.email ?? ""),
      email: p.email,
      title: p.title,
      role: p.role,
      primary: p.id === row.primary_contact_id,
      canOpen: worksDeal || canSee(access.scope, p.owner_id),
    })),
    stageHistory: history.results.map((h) => ({
      id: h.write_id,
      from: h.from_stage_id ? { id: h.from_stage_id, name: h.from_name ?? "" } : null,
      to: { id: h.to_stage_id, name: h.to_name },
      at: h.at,
      actorName: h.actor_name,
    })),
    closures: closures.results.map((c) => ({
      id: c.write_id,
      outcome: c.outcome,
      reason: c.reason,
      note: c.note,
      lostTo: c.lost_to,
      amount: c.amount,
      currency: c.currency,
      closedAt: c.closed_at,
      closedByName: c.closed_by_name,
      reopenedAt: c.reopened_at,
      reopenedByName: c.reopened_by_name,
      reopenNote: c.reopen_note,
    })),
    poc: poc && {
      startDate: poc.start_date,
      plannedEnd: poc.planned_end,
      actualEnd: poc.actual_end,
      outcome: poc.outcome,
      criteria: JSON.parse(poc.criteria) as { text: string; met: boolean }[],
      notes: poc.notes,
      feeMinor: poc.fee_minor,
      feeOffDealInvoice: poc.fee_off_deal_invoice === 1,
      invoice: poc.invoice_id ? { id: poc.invoice_id, number: poc.invoice_number, status: poc.invoice_status, paidAt: poc.invoice_paid_at } : null,
      ...pocProgress(poc, todayUtc()),
    },
    costs: {
      items: costs.results.map((c) => ({
        id: c.id,
        date: c.date,
        category: c.category,
        amount: c.amount,
        currency: c.currency,
        note: c.note,
        createdByName: c.created_by_name,
      })),
      totals: costTotals,
    },
    products: products.results.map(dealProductJson),
    // The timeline's first line reads "Created from lead <name>" (mock), so the page needs the lead's name; only
    // when the reader could open that lead themself (another rep's lead stays unnamed under own-records).
    sourceLead: lead && (access.scope === null || lead.can_open === 1) ? { name: lead.name || lead.email || "" } : null,
    cycle: {
      leadToDealDays: lead ? daysBetween(lead.created_at, row.created_at) : null,
      daysOpen: daysBetween(row.created_at, row.closed_at ?? now),
      daysInStage: stageDays,
    },
    timeline: await loadTimeline(db, "deal", id, access.related, workers),
  };
}

export type DealUpdate = z.infer<typeof UpdateBody>;

/** Applies one edit to an open deal with every rule the deal page's Save has. Shared by PATCH /:id and bulk actions. */
export async function updateDeal(c: Context<AppEnv>, id: string, body: DealUpdate): Promise<DealRow> {
  const actor = c.get("user");
  const db = c.env.DB;
  const current = await loadDeal(db, id);
  assertOpenAndLive(current);

  const next: ColumnValues = {};
  if (body.name !== undefined) next.name = body.name;
  if (body.amount !== undefined) next.amount = body.amount;
  if (body.expectedClose !== undefined) next.expected_close = body.expectedClose;
  if (body.nextStep !== undefined) next.next_step = body.nextStep;
  const custom = await customUpdate(db, "deals", current.custom_values ?? "{}", body.custom);
  if (custom) next.custom_values = custom.json;
  if (body.currency !== undefined) {
    await assertEnabledCurrency(db, body.currency);
    next.currency = body.currency;
  }
  // The PoC fee is in the deal's currency, and its invoice fixes it: the currency stays while that invoice lives.
  const currencyChanges = body.currency !== undefined && body.currency !== current.currency;
  if (currencyChanges && (await db.prepare(`SELECT 1 AS yes FROM invoices WHERE ${LIVE_POC_INVOICE_SQL}`).bind(id).first())) {
    throw new AppError(409, "poc_invoiced", "The PoC fee is invoiced in this currency. Delete that draft, or credit the sent invoice, to change it.");
  }
  await assertAmountNotFromProducts(db, current, next);
  if (body.businessId !== undefined) {
    await assertLiveProfile(db, body.businessId);
    next.business_id = body.businessId;
  }
  // An Admin may have linked another rep's company or contact, which the rep can't pick themselves. With other
  // reps' records visible, the form sends that link back unchanged on every save, so an unchanged link the
  // reader is shown passes. Anything else is checked: with them hidden the form leaves the link out, and
  // skipping the check for a matching id would let a rep test guesses of which hidden record is linked.
  const related = await relatedScope(c);
  const keepsShownLink = (id: string | null, currentId: string | null, currentOwner: string | null) => id !== null && id === currentId && canSee(related, currentOwner);
  // The link already on the deal needs only to be visible (a team member sees it through this deal); a new link
  // must come from the reader's own book (assertLinkable).
  const assertKeepableOrLinkable = (table: "companies" | "contacts", id: string | null, currentId: string | null) =>
    id === currentId ? assertVisible(c, table, id) : assertLinkable(c, table, id);
  if (body.companyId !== undefined && !keepsShownLink(body.companyId, current.company_id, current.company_owner_id)) {
    await assertLiveRecord(db, "companies", body.companyId);
    await assertKeepableOrLinkable("companies", body.companyId, current.company_id);
    next.company_id = body.companyId;
  }
  if (body.primaryContactId !== undefined && !keepsShownLink(body.primaryContactId, current.primary_contact_id, current.primary_owner_id)) {
    await assertLiveRecord(db, "contacts", body.primaryContactId);
    await assertKeepableOrLinkable("contacts", body.primaryContactId, current.primary_contact_id);
    next.primary_contact_id = body.primaryContactId;
  }
  if (body.ownerId !== undefined) {
    assertOwnerChangeAllowed(actor, current.owner_id, body.ownerId);
    await assertActiveOwner(db, body.ownerId);
    next.owner_id = body.ownerId;
  }
  const changed = changedFields(current as unknown as ColumnValues, next);
  if (Object.keys(changed).length === 0) return current;

  const newPrimary = typeof changed.primary_contact_id === "string" ? changed.primary_contact_id : null;
  await versionedUpdate(db, {
    table: "deals",
    id,
    expectedVersion: body.version,
    set: changed,
    actorId: actor.id,
    audit: { action: "deal.updated", objectType: "deal", detail: withCustomFieldNames(changeDetail(current.owner_id, changed), custom?.changedNames ?? []) },
    // Checked again in the write: a PoC invoice made since the read above keeps the currency.
    extraWhere: currencyChanges ? `outcome = 'open' AND archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM invoices WHERE ${LIVE_POC_INVOICE_SQL.replace("?", "deals.id")})` : "outcome = 'open' AND archived_at IS NULL",
    // The primary contact is always one of the deal's people. A new owner leaves the team (the owner is never a
    // team row) and the previous owner joins it, so no one loses a deal they were working.
    followUps: (writeId, at) => {
      const guard = ifWritten("deals", id, writeId);
      const statements: D1PreparedStatement[] = [];
      if (newPrimary) {
        statements.push(
          db
            .prepare(`INSERT OR IGNORE INTO deal_contacts (deal_id, contact_id, role, created_at) SELECT ?, ?, 'other', ? WHERE ${guard.sql}`)
            .bind(id, newPrimary, at, ...guard.binds),
        );
      }
      if ("owner_id" in changed) statements.push(...ownerChangeTeamStatements(db, "deals", id, { previousOwner: current.owner_id, nextOwner: body.ownerId ?? null }, actor.id, at, guard));
      return statements;
    },
  });
  return loadDeal(db, id);
}

export type StageMove = z.infer<typeof StageBody>;

/** Moves an open deal to another stage and records the move in stage history, in one guarded batch. Shared by POST /:id/stage and bulk actions. */
export async function moveDealStage(c: Context<AppEnv>, id: string, body: StageMove): Promise<DealRow> {
  const db = c.env.DB;
  const current = await loadDeal(db, id);
  assertOpenAndLive(current);
  const stageId = await resolveStage(db, body.stageId);
  if (stageId === current.stage_id) return current;
  const target = await db.prepare("SELECT name FROM stages WHERE id = ?").bind(stageId).first<{ name: string }>();
  const actorId = c.get("user").id;
  await versionedUpdate(db, {
    table: "deals",
    id,
    expectedVersion: body.version,
    set: { stage_id: stageId },
    actorId,
    audit: { action: "deal.stage_changed", objectType: "deal", detail: { stage: { from: current.stage_name, to: target?.name ?? "" } } },
    extraWhere: "outcome = 'open' AND archived_at IS NULL",
    followUps: (writeId, at) => {
      const guard = ifWritten("deals", id, writeId);
      return [
        db.prepare("UPDATE deals SET stage_entered_at = ? WHERE id = ? AND last_write_id = ?").bind(at, id, writeId),
        // The history row's key is the write id, so the same write can never be recorded twice.
        db
          .prepare(
            `INSERT INTO deal_stage_history (write_id, deal_id, from_stage_id, to_stage_id, actor_id, at)
             SELECT ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
          )
          .bind(writeId, id, current.stage_id, stageId, actorId, at, ...guard.binds),
      ];
    },
  });
  // The audit detail stores stage names, not ids, so the timeline still reads right after a rename.
  const moved = await loadDeal(db, id);
  await emitSafely(c.env, "deal.stage_changed", async () => ({
    deal: await dealEventJson(db, moved),
    from: { id: current.stage_id, name: current.stage_name },
    to: { id: stageId, name: target?.name ?? "" },
  }));
  return moved;
}

export const dealRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .use("/:id", guardRecord("deals"))
  .use("/:id/*", guardRecord("deals"))

  .get("/", async (c) => {
    const params = parseQuery(ListParams, c.req.query());
    const mine = params.owner === "me";
    const owner = await ownerScope(c);
    const scope = visibleFilter(owner, "deals", "d");
    const { results } = await c.env.DB.prepare(
      `${DEAL_SELECT} WHERE d.archived_at IS NULL AND ${VIEW_SQL[params.view]}${mine ? OWNER_ME_SQL : ""}${scope.sql}${updatedSinceSql("d")} AND (? IS NULL OR d.id < ?)
        ORDER BY d.id DESC LIMIT ${params.limit + 1}`,
    )
      .bind(
        ...(mine ? [c.get("user").id, c.get("user").id] : []),
        ...scope.binds,
        ...updatedSinceBinds(params.updatedSince),
        params.cursor ?? null,
        params.cursor ?? null,
      )
      .all<DealRow>();
    const page = pageOf(results, params.limit);
    const related = await relatedScope(c);
    return c.json({ deals: page.items.map((row) => dealJson(row, related)), nextCursor: page.nextCursor });
  })

  /**
   * The pipeline board: the live stages, the first page of open deals in each (oldest in the stage first), and
   * each column's head counted over all its open deals. A column's later pages come from /board/column.
   */
  .get("/board", async (c) => {
    const params = parseQuery(BoardParams, c.req.query());
    const owner = await ownerScope(c);
    const filter = await boardFilter(c, params, owner);
    const [stages, ranked, sums] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT id, name, probability FROM stages WHERE archived_at IS NULL ORDER BY position"),
      c.env.DB.prepare(
        `SELECT * FROM (${BOARD_RANKED_SELECT} WHERE ${filter.sql})
          WHERE stage_rank <= ${BOARD_COLUMN_PAGE + 1} ORDER BY stage_entered_at, id`,
      ).bind(...filter.binds),
      c.env.DB.prepare(`SELECT d.stage_id, d.currency, COUNT(*) AS deals, SUM(d.amount) AS amount FROM deals d WHERE ${filter.sql} GROUP BY d.stage_id, d.currency`).bind(
        ...filter.binds,
      ),
    ]);
    const rows = ranked!.results as unknown as (DealRow & { stage_rank: number })[];
    const columns: Record<string, BoardColumn> = {};
    for (const sum of sums!.results as { stage_id: string; currency: string; deals: number; amount: number }[]) {
      const column = (columns[sum.stage_id] ??= { count: 0, byCurrency: {}, nextCursor: null });
      column.count += sum.deals;
      column.byCurrency[sum.currency] = { count: sum.deals, amount: sum.amount };
    }
    // A column with a row past the page has more: its cursor is the page's last row.
    // The batch reads one snapshot, so every ranked row's stage has a column from the sums.
    const shown = rows.filter((row) => row.stage_rank <= BOARD_COLUMN_PAGE);
    const hasMore = new Set(rows.filter((row) => row.stage_rank > BOARD_COLUMN_PAGE).map((row) => row.stage_id));
    for (const row of shown) if (row.stage_rank === BOARD_COLUMN_PAGE && hasMore.has(row.stage_id)) columns[row.stage_id]!.nextCursor = boardCursor(row);
    const cards = await boardCards(c, owner, shown);
    return c.json({ stages: stages!.results, deals: cards, columns });
  })

  // A Pipeline column's next page, after its cursor (Show more at the column's foot).
  .get("/board/column", async (c) => {
    const params = parseQuery(BoardColumnParams, c.req.query());
    const owner = await ownerScope(c);
    const filter = await boardFilter(c, params, owner);
    const after = params.cursor ? parseBoardCursor(params.cursor) : null;
    const { results } = await c.env.DB.prepare(
      `${BOARD_SELECT} WHERE ${filter.sql} AND d.stage_id = ?${after ? " AND (d.stage_entered_at > ? OR (d.stage_entered_at = ? AND d.id > ?))" : ""}
        ORDER BY d.stage_entered_at, d.id LIMIT ${BOARD_COLUMN_PAGE + 1}`,
    )
      .bind(...filter.binds, params.stage, ...(after ? [after.enteredAt, after.enteredAt, after.id] : []))
      .all<DealRow>();
    const page = results.slice(0, BOARD_COLUMN_PAGE);
    return c.json({ deals: await boardCards(c, owner, page), nextCursor: results.length > BOARD_COLUMN_PAGE ? boardCursor(page.at(-1)!) : null });
  })

  // For the sidebar badge: open deals the person can see.
  .get("/counts", async (c) => {
    const owner = await ownerScope(c);
    const scope = visibleFilter(owner, "deals", "d");
    const row = await c.env.DB.prepare(`SELECT COUNT(*) AS open FROM deals d WHERE d.archived_at IS NULL AND d.outcome = 'open'${scope.sql}`)
      .bind(...scope.binds)
      .first<{ open: number }>();
    return c.json({ open: row?.open ?? 0 });
  })

  .post("/", requireWriter, async (c) => {
    const body = await parseJson(c, CreateBody, RECORD_JSON_BYTES);
    const actor = c.get("user");
    const db = c.env.DB;
    // A deal you create is yours unless you say otherwise, as with leads.
    const ownerId = body.ownerId === undefined ? actor.id : body.ownerId;
    assertOwnerChangeAllowed(actor, null, ownerId);
    const currency = body.currency ?? (await newDealCurrency(db));
    if (body.businessId) await assertLiveProfile(db, body.businessId);
    const [stageId] = await Promise.all([
      resolveStage(db, body.stageId),
      assertActiveOwner(db, ownerId),
      assertEnabledCurrency(db, currency),
      assertLiveRecord(db, "companies", body.companyId),
      assertLiveRecord(db, "contacts", body.primaryContactId),
      assertLinkable(c, "companies", body.companyId),
      assertLinkable(c, "contacts", body.primaryContactId),
    ]);
    const custom = await customUpdate(db, "deals", "{}", body.custom);
    const id = newId();
    await db.batch(
      newDealStatements(
        db,
        {
          id,
          name: body.name,
          companyId: body.companyId ?? null,
          primaryContactId: body.primaryContactId ?? null,
          ownerId,
          stageId,
          amount: body.amount ?? 0,
          currency,
          businessId: body.businessId ?? null,
          expectedClose: body.expectedClose ?? null,
          nextStep: body.nextStep ?? "",
          sourceLeadId: null,
          source: {},
          customValues: custom?.json,
        },
        actor.id,
        nowIso(),
      ),
    );
    await emitSafely(c.env, "deal.created", () => dealEventData(db, id));
    return c.json({ deal: dealJson(await loadDeal(db, id), await relatedScope(c)) }, 201);
  })

  .get("/:id", async (c) => {
    const detail = await dealDetail(c.env.DB, await loadDeal(c.env.DB, c.req.param("id")), { scope: await ownerScope(c), related: await relatedScope(c) });
    return c.json({ ...detail, timeline: withRemoveRights(detail.timeline, c.get("user")) });
  })

  .patch("/:id", requireWriter, async (c) => c.json({ deal: dealJson(await updateDeal(c, c.req.param("id"), await parseJson(c, UpdateBody, RECORD_JSON_BYTES)), await relatedScope(c)) }))

  /** Moves an open deal to another stage and records the move in stage history, in one guarded batch. */
  .post("/:id/stage", requireWriter, async (c) => c.json({ deal: dealJson(await moveDealStage(c, c.req.param("id"), await parseJson(c, StageBody)), await relatedScope(c)) }))

  .post("/:id/won", requireWriter, async (c) => {
    const body = await parseJson(c, WonBody);
    if (body.reasonId) await assertCloseReason(c.env.DB, body.reasonId, "won");
    const closed = await closeDeal(c.env.DB, c.req.param("id"), c.get("user").id, { outcome: "won", ...body, lostTo: "" });
    await emitSafely(c.env, "deal.won", async () => ({ deal: await dealEventJson(c.env.DB, closed) }));
    return c.json({ deal: dealJson(closed, await relatedScope(c)) });
  })

  .post("/:id/lost", requireWriter, async (c) => {
    const body = await parseJson(c, LostBody);
    await assertCloseReason(c.env.DB, body.reasonId, "lost");
    const closed = await closeDeal(c.env.DB, c.req.param("id"), c.get("user").id, { outcome: "lost", ...body, amount: undefined });
    await emitSafely(c.env, "deal.lost", async () => ({ deal: await dealEventJson(c.env.DB, closed) }));
    return c.json({ deal: dealJson(closed, await relatedScope(c)) });
  })

  /** Reopening keeps the closure on record (stamped as reopened, with the reason why) and clears the close. */
  .post("/:id/reopen", requireWriter, async (c) => {
    const body = await parseJson(c, ReopenBody);
    const db = c.env.DB;
    const id = c.req.param("id");
    const actorId = c.get("user").id;
    const current = await loadDeal(db, id);
    if (current.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    if (current.outcome === "open") throw new AppError(409, "not_closed", "This deal is already open.");
    await versionedUpdate(db, {
      table: "deals",
      id,
      expectedVersion: body.version,
      set: { outcome: "open", closed_at: null, close_reason_id: null, close_note: "", lost_to: "" },
      actorId,
      audit: { action: "deal.reopened", objectType: "deal", detail: { from: current.outcome, note: body.note } },
      extraWhere: "outcome != 'open' AND archived_at IS NULL",
      followUps: (writeId, at) => {
        const guard = ifWritten("deals", id, writeId);
        return [
          db
            .prepare(
              `UPDATE deal_closures SET reopened_at = ?, reopened_by = ?, reopen_note = ?
                WHERE deal_id = ? AND reopened_at IS NULL AND ${guard.sql}`,
            )
            .bind(at, actorId, body.note, id, ...guard.binds),
        ];
      },
    });
    return c.json({ deal: dealJson(await loadDeal(db, id), await relatedScope(c)) });
  })

  // ---------- the team: people who work the deal with its owner ----------

  .put("/:id/team/:userId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const userId = c.req.param("userId");
    const actorId = c.get("user").id;
    const deal = await loadDeal(db, id);
    if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    if (deal.owner_id === userId) throw new AppError(400, "already_owner", "They own this deal already.");
    const person = await db.prepare(`SELECT u.id FROM users u WHERE u.id = ? AND u.active = 1 AND ${worksDealsSql("u")}`).bind(userId).first();
    if (!person) throw new AppError(400, "invalid_team_member", "Pick an active Admin, Manager or Sales person.");
    await db.batch(addMemberStatements(db, "deals", id, userId, actorId, nowIso(), await ownerScope(c)));
    return c.json({ deal: dealJson(await loadDeal(db, id), await relatedScope(c)) });
  })

  .delete("/:id/team/:userId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const userId = c.req.param("userId");
    const actorId = c.get("user").id;
    const deal = await loadDeal(db, id);
    if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    await db.batch(removeMemberStatements(db, "deals", id, userId, actorId, await ownerScope(c)));
    // Taking yourself off a deal you can only see through the team leaves nothing to show you.
    if (!(await canSeeRecord(db, await ownerScope(c), "deals", id))) return c.json({ deal: null });
    return c.json({ deal: dealJson(await loadDeal(db, id), await relatedScope(c)) });
  })

  // ---------- people on the deal ----------

  .put("/:id/contacts/:contactId", requireWriter, async (c) => {
    const { role } = await parseJson(c, DealContactBody);
    const db = c.env.DB;
    const id = c.req.param("id");
    const contactId = c.req.param("contactId");
    // Changing the role of someone already on this deal links nothing new; adding someone must be linkable.
    const onDeal = await db.prepare("SELECT 1 AS yes FROM deal_contacts WHERE deal_id = ? AND contact_id = ?").bind(id, contactId).first();
    if (onDeal) await assertVisible(c, "contacts", contactId);
    else await assertLinkable(c, "contacts", contactId);
    const deal = await loadDeal(db, id);
    if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    await assertLiveRecord(db, "contacts", contactId);
    await db.batch([
      db
        .prepare(
          `INSERT INTO deal_contacts (deal_id, contact_id, role, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (deal_id, contact_id) DO UPDATE SET role = excluded.role`,
        )
        .bind(id, contactId, role, nowIso()),
      auditStatement(db, { actorId: c.get("user").id, action: "deal.contact_added", objectType: "deal", objectId: id, detail: { contactId, role } }),
    ]);
    return c.json({ ok: true });
  })

  .delete("/:id/contacts/:contactId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const contactId = c.req.param("contactId");
    const deal = await loadDeal(db, id);
    if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    if (deal.primary_contact_id === contactId) {
      throw new AppError(409, "primary_contact", "This is the deal's primary contact. Pick another primary contact first.");
    }
    const [result] = await db.batch([
      db.prepare("DELETE FROM deal_contacts WHERE deal_id = ? AND contact_id = ?").bind(id, contactId),
      auditStatement(db, { actorId: c.get("user").id, action: "deal.contact_removed", objectType: "deal", objectId: id, detail: { contactId } }),
    ]);
    if (result!.meta.changes === 0) throw notFound();
    return c.json({ ok: true });
  })

  // ---------- PoC ----------

  /**
   * One PoC per deal, replaced whole. Not versioned like the deal: it's edited from one card by the deal's
   * people, and last-save-wins is acceptable there. Closing the deal ends a live PoC (see closeDeal).
   */
  .put("/:id/poc", requireWriter, async (c) => {
    const body = await parseJson(c, PocBody);
    const db = c.env.DB;
    const id = c.req.param("id");
    const actorId = c.get("user").id;
    const deal = await loadDeal(db, id);
    assertOpenAndLive(deal);
    const before = await loadPoc(db, id);
    const feeGiven = body.feeMinor !== undefined;
    const feeMinor = feeGiven ? body.feeMinor! : (before?.fee_minor ?? null);
    const feeChanged = feeMinor !== (before?.fee_minor ?? null);
    // Any live PoC invoice, draft included, fixes the fee: the invoice bills the amount it was made with, so a
    // changed fee would leave the card and the invoice disagreeing (mock poc-invoice, frame 1).
    if (feeChanged && before?.invoice_id) throw pocFeeInvoiced();
    // An omitted fee or choice keeps what the row holds at write time, not what this request read, and a given fee is
    // compared with the stored one inside the write: a PoC invoice made, or a fee changed, since the read above
    // cannot be overwritten by a stale value.
    const feeLocked = `EXISTS (SELECT 1 FROM invoices WHERE poc_deal_id = ? AND status != 'void')
      AND ? IS NOT (SELECT fee_minor FROM deal_pocs WHERE deal_id = ?)`;
    const at = nowIso();
    const [write] = await db.batch([
      db
        .prepare(
          `INSERT INTO deal_pocs (deal_id, start_date, planned_end, actual_end, outcome, criteria, notes, fee_minor, fee_off_deal_invoice, created_at, updated_at, updated_by)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT (? AND ${feeLocked})
           ON CONFLICT (deal_id) DO UPDATE SET start_date = excluded.start_date, planned_end = excluded.planned_end,
             actual_end = excluded.actual_end, outcome = excluded.outcome, criteria = excluded.criteria, notes = excluded.notes,
             fee_minor = CASE WHEN ? THEN excluded.fee_minor ELSE deal_pocs.fee_minor END,
             fee_off_deal_invoice = CASE WHEN ? THEN excluded.fee_off_deal_invoice ELSE deal_pocs.fee_off_deal_invoice END,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        )
        .bind(
          id, body.startDate, body.plannedEnd, body.actualEnd, body.outcome, JSON.stringify(body.criteria), body.notes,
          feeMinor, (body.feeOffDealInvoice ?? true) ? 1 : 0, at, at, actorId,
          feeGiven ? 1 : 0, id, feeMinor, id,
          feeGiven ? 1 : 0, body.feeOffDealInvoice !== undefined ? 1 : 0,
        ),
      auditStatementAfterChange(db, {
        actorId,
        action: before ? "deal.poc_updated" : "deal.poc_started",
        objectType: "deal",
        objectId: id,
        detail: {
          ...(before && before.outcome !== body.outcome ? { poc: { from: before.outcome, to: body.outcome } } : {}),
          ...(feeChanged ? { fee: { from: before?.fee_minor ?? null, to: feeMinor, currency: deal.currency } } : {}),
        },
      }),
    ]);
    if (write!.meta.changes === 0) throw pocFeeInvoiced();
    return c.json((await dealDetail(db, await loadDeal(db, id))).poc);
  })

  // ---------- products (mock products, frames 3 and 4) ----------

  .post("/:id/products", requireWriter, async (c) => {
    const body = await parseJson(c, DealProductBody);
    assertDiscount(body);
    const db = c.env.DB;
    const id = c.req.param("id");
    const deal = await loadDeal(db, id);
    assertOpenAndLive(deal);
    const product = await db.prepare("SELECT * FROM products WHERE id = ? AND archived_at IS NULL").bind(body.productId).first<ProductRow>();
    if (!product) throw new AppError(400, "unknown_product", "That product is no longer on the price list. Pick another.");
    if ((JSON.parse(product.prices) as Record<string, number>)[deal.currency] === undefined) {
      throw new AppError(400, "no_price", `${product.name} has no ${deal.currency} price. Add one in Settings › Products first.`);
    }
    const lineId = newId();
    const actorId = c.get("user").id;
    const now = nowIso();
    // A rate archived since the product was saved isn't carried onto the deal, and so not onto its invoice.
    const taxRateId = product.tax_rate_id && (await isLiveTaxRate(db, product.tax_rate_id)) ? product.tax_rate_id : null;
    // Guarded on the deal still being open and under the line limit. The amount and the audit row follow only a
    // row actually added (dealAmountStatement), so a refused add leaves the deal and its timeline as they were.
    const [inserted] = await db.batch([
      db
        .prepare(
          `INSERT INTO deal_products (id, deal_id, product_id, name, quantity_milli, unit_price_minor, tax_rate_id, discount_bp, discount_minor, created_at, created_by)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM deal_products WHERE deal_id = ?) < ${MAX_DEAL_PRODUCTS}
             AND ${OPEN_LIVE_DEAL_SQL}`,
        )
        .bind(lineId, id, product.id, product.name, body.quantityMilli, body.unitPriceMinor, taxRateId, body.discountBp || null, body.discountMinor || null, now, actorId, id, id),
      dealAmountStatement(db, id, actorId, now),
      dealProductAudit(db, actorId, id, "deal.product_added", product.name, body, deal.currency),
    ]);
    if (inserted!.meta.changes === 0) {
      assertOpenAndLive(await loadDeal(db, id));
      throw new AppError(409, "products_full", `A deal holds up to ${MAX_DEAL_PRODUCTS} products.`);
    }
    return c.json(await dealDetail(db, await loadDeal(db, id), { scope: await ownerScope(c), related: await relatedScope(c) }), 201);
  })

  .patch("/:id/products/:lineId", requireWriter, async (c) => {
    const patch = await parseJson(c, DealProductPatch);
    const db = c.env.DB;
    const id = c.req.param("id");
    const deal = await loadDeal(db, id);
    assertOpenAndLive(deal);
    const line = await db
      .prepare("SELECT name, discount_bp, discount_minor FROM deal_products WHERE id = ? AND deal_id = ?")
      .bind(c.req.param("lineId"), id)
      .first<{ name: string; discount_bp: number | null; discount_minor: number | null }>();
    if (!line) throw notFound();
    const keepsDiscount = patch.discountBp === undefined && patch.discountMinor === undefined;
    const body = {
      ...patch,
      discountBp: keepsDiscount ? line.discount_bp : (patch.discountBp ?? null),
      discountMinor: keepsDiscount ? line.discount_minor : (patch.discountMinor ?? null),
    };
    assertDiscount(body);
    const actorId = c.get("user").id;
    const now = nowIso();
    const [changed] = await db.batch([
      db
        // A kept discount is written back only while it is still the one read, so a discount set meanwhile stands.
        .prepare(
          `UPDATE deal_products SET quantity_milli = ?, unit_price_minor = ?, discount_bp = ?, discount_minor = ?
            WHERE id = ? AND deal_id = ? AND (? = 0 OR (discount_bp IS ? AND discount_minor IS ?)) AND ${OPEN_LIVE_DEAL_SQL}`,
        )
        .bind(body.quantityMilli, body.unitPriceMinor, body.discountBp || null, body.discountMinor || null, c.req.param("lineId"), id, keepsDiscount ? 1 : 0, line.discount_bp, line.discount_minor, id),
      dealAmountStatement(db, id, actorId, now),
      dealProductAudit(db, actorId, id, "deal.product_changed", line.name, body, deal.currency),
    ]);
    if (changed!.meta.changes === 0) {
      assertOpenAndLive(await loadDeal(db, id));
      if (keepsDiscount && (await db.prepare("SELECT 1 AS yes FROM deal_products WHERE id = ? AND deal_id = ?").bind(c.req.param("lineId"), id).first()))
        throw new AppError(409, "line_changed", "Someone changed this line's discount. Reload and try again.");
      throw notFound();
    }
    return c.json(await dealDetail(db, await loadDeal(db, id), { scope: await ownerScope(c), related: await relatedScope(c) }));
  })

  .delete("/:id/products/:lineId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const deal = await loadDeal(db, id);
    assertOpenAndLive(deal);
    const line = await db.prepare("SELECT name FROM deal_products WHERE id = ? AND deal_id = ?").bind(c.req.param("lineId"), id).first<{ name: string }>();
    if (!line) throw notFound();
    const actorId = c.get("user").id;
    const now = nowIso();
    const [removed] = await db.batch([
      db.prepare(`DELETE FROM deal_products WHERE id = ? AND deal_id = ? AND ${OPEN_LIVE_DEAL_SQL}`).bind(c.req.param("lineId"), id, id),
      dealAmountStatement(db, id, actorId, now),
      auditStatementAfterChange(db, { actorId, action: "deal.product_removed", objectType: "deal", objectId: id, detail: { product: line.name } }),
    ]);
    if (removed!.meta.changes === 0) refusedLineWrite(await loadDeal(db, id));
    return c.json(await dealDetail(db, await loadDeal(db, id), { scope: await ownerScope(c), related: await relatedScope(c) }));
  })

  // ---------- costs ----------

  .post("/:id/costs", requireWriter, async (c) => {
    const body = await parseJson(c, CostBody);
    const db = c.env.DB;
    const id = c.req.param("id");
    const deal = await loadDeal(db, id);
    if (deal.archived_at) throw new AppError(409, "archived", "Restore this deal before changing it.");
    await assertEnabledCurrency(db, body.currency);
    const costId = newId();
    const actorId = c.get("user").id;
    await db.batch([
      db
        .prepare("INSERT INTO deal_costs (id, deal_id, date, category, amount, currency, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(costId, id, body.date, body.category, body.amount, body.currency, body.note, actorId, nowIso()),
      auditStatement(db, {
        actorId,
        action: "deal.cost_added",
        objectType: "deal",
        objectId: id,
        detail: { costId, amount: body.amount, currency: body.currency, category: body.category },
      }),
    ]);
    return c.json({ cost: { id: costId, ...body } }, 201);
  })

  // Costs are archived, not deleted, so the audit trail can still point at them.
  .delete("/:id/costs/:costId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const costId = c.req.param("costId");
    const live = await db.prepare("SELECT 1 AS yes FROM deal_costs WHERE id = ? AND deal_id = ? AND archived_at IS NULL").bind(costId, id).first();
    if (!live) throw notFound();
    await db.batch([
      db.prepare("UPDATE deal_costs SET archived_at = ? WHERE id = ?").bind(nowIso(), costId),
      auditStatement(db, { actorId: c.get("user").id, action: "deal.cost_removed", objectType: "deal", objectId: id, detail: { costId } }),
    ]);
    return c.json({ ok: true });
  })

  .route("/", archiveRoutes(ARCHIVE_CONFIG.deals));

/** The timeline line for a product added or changed: "Added Installation day, 4 at USD 1,200.00". */
/** The audit row for an added or changed line; written only if the amount statement before it ran (changes() = 1). */
function dealProductAudit(
  db: D1Database,
  actorId: string,
  dealId: string,
  action: string,
  name: string,
  line: { quantityMilli: number; unitPriceMinor: number; discountBp: number | null; discountMinor: number | null },
  currency: string,
) {
  const { amountMinor, discountOffMinor } = dealLineAmounts(line);
  return auditStatementAfterChange(db, {
    actorId,
    action,
    objectType: "deal",
    objectId: dealId,
    detail: {
      product: name,
      quantityMilli: line.quantityMilli,
      unitPriceMinor: line.unitPriceMinor,
      ...(discountOffMinor ? { discountBp: line.discountBp, discountOffMinor } : {}),
      amountMinor,
      currency,
    },
  });
}

/** A line write that changed nothing: the deal was closed or archived in between (409), or the line removed (404). */
function refusedLineWrite(deal: DealRow): never {
  assertOpenAndLive(deal);
  throw notFound();
}

const isLiveTaxRate = async (db: D1Database, id: string) => (await db.prepare("SELECT 1 AS yes FROM tax_rates WHERE id = ? AND archived_at IS NULL").bind(id).first()) !== null;

/**
 * A deal with products takes its amount from them (mock products, frame 5): the amount can't be set another way,
 * and the currency can't change, since the lines are priced in it. Unchanged values pass, as the form sends them.
 */
async function assertAmountNotFromProducts(db: D1Database, current: DealRow, next: { amount?: unknown; currency?: unknown }): Promise<void> {
  const changesAmount = next.amount !== undefined && next.amount !== current.amount;
  const changesCurrency = next.currency !== undefined && next.currency !== current.currency;
  if (!changesAmount && !changesCurrency) return;
  if (!(await dealHasProducts(db, current.id))) return;
  if (changesAmount) throw new AppError(409, "amount_from_products", "This deal's amount is the total of its products. Change the products instead.");
  throw new AppError(409, "currency_from_products", "Remove this deal's products to change its currency.");
}

interface CloseInput {
  outcome: "won" | "lost";
  version: number;
  reasonId?: string | null;
  note: string;
  lostTo: string;
  amount?: number;
  pocOutcome?: "passed" | "failed";
}

/**
 * Won and lost share one shape: set the deal's close fields, write a deal_closures row keyed by the write id,
 * and end a live PoC, all guarded on the same write so a stale or repeated click changes nothing.
 */
async function closeDeal(db: D1Database, id: string, actorId: string, input: CloseInput) {
  const current = await loadDeal(db, id);
  assertOpenAndLive(current);
  const poc = await loadPoc(db, id);
  // Validate the PoC answer before writing, so the 409 comes back without touching anything.
  pocCloseStatement(db, id, poc, input.pocOutcome, { sql: "0", binds: [] }, actorId, nowIso());
  const amount = input.amount ?? current.amount;
  await assertAmountNotFromProducts(db, current, { amount });

  await versionedUpdate(db, {
    table: "deals",
    id,
    expectedVersion: input.version,
    set: {
      outcome: input.outcome,
      closed_at: nowIso(),
      close_reason_id: input.reasonId ?? null,
      close_note: input.note,
      lost_to: input.lostTo,
      amount,
    },
    actorId,
    audit: {
      action: input.outcome === "won" ? "deal.won" : "deal.lost",
      objectType: "deal",
      detail: { amount, currency: current.currency, ...(input.lostTo ? { lostTo: input.lostTo } : {}) },
    },
    extraWhere: "outcome = 'open' AND archived_at IS NULL",
    followUps: (writeId, at) => {
      const guard = ifWritten("deals", id, writeId);
      return [
        // closed_at above and here can differ by a millisecond; the closure keeps the write's own time.
        db.prepare("UPDATE deals SET closed_at = ? WHERE id = ? AND last_write_id = ?").bind(at, id, writeId),
        db
          .prepare(
            `INSERT INTO deal_closures (write_id, deal_id, outcome, reason_id, note, lost_to, amount, currency, closed_at, closed_by)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
          )
          .bind(writeId, id, input.outcome, input.reasonId ?? null, input.note, input.lostTo, amount, current.currency, at, actorId, ...guard.binds),
        ...pocCloseStatement(db, id, poc, input.pocOutcome, guard, actorId, at),
      ];
    },
  });
  return loadDeal(db, id);
}
