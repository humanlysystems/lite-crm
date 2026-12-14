import { type Context, Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { ARCHIVE_CONFIG, setArchived } from "../crm/archive";
import { BULK_LIMIT } from "../crm/bulk-ids";
import { requireWriter } from "../crm/common";
import { loadCustomFields } from "../crm/custom-fields";
import { assertVisible } from "../crm/visibility";
import { AppError } from "../lib/errors";
import { parseJson } from "../lib/validate";
import { queueLeadsAssigned } from "../notify";
import type { AppEnv } from "../types";
import { updateCompany } from "./companies";
import { updateContact } from "./contacts";
import { moveDealStage, updateDeal } from "./deals";
import { EditableStatus, updateLead } from "./leads";

type BulkList = "leads" | "contacts" | "companies" | "deals";
const Id = z.string().min(1).max(64);

const Action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("owner"), ownerId: Id.nullable() }),
  z.object({ type: z.literal("status"), status: EditableStatus }),
  z.object({ type: z.literal("stage"), stageId: Id }),
  // The value is checked against the field's type record by record, by the same code as a single save.
  z.object({ type: z.literal("field"), fieldId: Id, value: z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]) }),
  z.object({ type: z.literal("archive") }),
  // Undo after Archive: the ids the archive answered with.
  z.object({ type: z.literal("restore") }),
]);
type BulkAction = z.infer<typeof Action>;

const BulkBody = z.object({
  list: z.enum(["leads", "contacts", "companies", "deals"]),
  ids: z.array(Id).min(1).max(BULK_LIMIT),
  action: Action,
});

/** Status is a lead's, stage a deal's; every list has the rest. */
const ACTIONS_BY_LIST: Record<BulkList, ReadonlySet<BulkAction["type"]>> = {
  leads: new Set(["owner", "status", "field", "archive", "restore"]),
  contacts: new Set(["owner", "field", "archive", "restore"]),
  companies: new Set(["owner", "field", "archive", "restore"]),
  deals: new Set(["owner", "stage", "field", "archive", "restore"]),
};

/** Plainer words for the two failures whose own message speaks to one record on its page. */
const REASON_BY_CODE: Record<string, string> = {
  not_found: "They were deleted, or you can't see them.",
  stale: "Someone else changed them at the same moment.",
};

const FAULT_REASON = "Something went wrong with these. Try them again.";

interface Before {
  version: number;
  owner_id: string | null;
}

/**
 * Runs one action on one record through the same function its own page uses, so every rule (owner changes,
 * locks, required fields, versioning, the audit entry) is the same as a single change.
 */
async function applyToRecord(c: Context<AppEnv>, list: BulkList, id: string, version: number, action: BulkAction): Promise<void> {
  if (action.type === "archive" || action.type === "restore") {
    await setArchived(c, ARCHIVE_CONFIG[list], id, version, action.type === "archive");
    return;
  }
  if (action.type === "stage") {
    await moveDealStage(c, id, { stageId: action.stageId, version });
    return;
  }
  if (action.type === "status") {
    await updateLead(c, id, { status: action.status, version }, { notifyOwner: false });
    return;
  }
  const change = action.type === "owner" ? { ownerId: action.ownerId, version } : { custom: { [action.fieldId]: action.value }, version };
  if (list === "leads") await updateLead(c, id, change, { notifyOwner: false });
  else if (list === "contacts") await updateContact(c, id, change);
  else if (list === "companies") await updateCompany(c, id, change);
  else await updateDeal(c, id, change);
}

/** Bulk actions (mock bulk-actions): one action on up to BULK_LIMIT records, each checked as if changed alone. */
export const bulkRoutes = new Hono<AppEnv>().use("*", requireUser).post("/", requireWriter, async (c) => {
  const { list, ids, action } = await parseJson(c, BulkBody);
  if (!ACTIONS_BY_LIST[list].has(action.type)) throw new AppError(400, "invalid_input", "That change isn't available for this list.");
  // A deleted field would otherwise be ignored record by record and reported as a change.
  if (action.type === "field" && !(await loadCustomFields(c.env.DB, list)).some((f) => f.id === action.fieldId)) {
    throw new AppError(400, "invalid_input", "That field no longer exists. Reload the page.");
  }

  const changedIds: string[] = [];
  const newlyOwned: string[] = [];
  const skipped = new Map<string, number>();
  for (const id of new Set(ids)) {
    try {
      await assertVisible(c, list, id);
      // The version is read now, not taken from the list: a bulk action applies to each record as it is when
      // the action runs, with the same rules as a single change. A write between this read and the update still 409s.
      const before = await c.env.DB.prepare(`SELECT version, owner_id FROM ${list} WHERE id = ?`).bind(id).first<Before>();
      if (!before) throw new AppError(404, "not_found", "Not found.");
      await applyToRecord(c, list, id, before.version, action);
      changedIds.push(id);
      if (action.type === "owner" && before.owner_id !== action.ownerId) newlyOwned.push(id);
    } catch (error) {
      // A fault on one record is counted like a refusal, so the records already changed are still reported and
      // their new owner still gets the email. The cause is logged; the person sees only that these didn't change.
      const refused = error instanceof AppError && error.status < 500;
      if (!refused) console.error(JSON.stringify({ level: "error", requestId: c.get("requestId"), message: "bulk record failed", cause: error instanceof Error ? error.message : String(error) }));
      const reason = refused ? (REASON_BY_CODE[error.code] ?? error.message) : FAULT_REASON;
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    }
  }
  if (list === "leads" && action.type === "owner") await queueLeadsAssigned(c.env, newlyOwned, action.ownerId, c.get("user").id);
  return c.json({ changed: changedIds.length, changedIds, skipped: [...skipped].map(([reason, count]) => ({ reason, count })) });
});
