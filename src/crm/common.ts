import { z } from "zod";
import { requireRole } from "../auth/require-user";
import { AppError } from "../lib/errors";

/** Reading is open to every role; writing CRM records is Admin, Manager and Sales. */
export const requireWriter = requireRole("admin", "manager", "sales");

export const PAGE_SIZE = 50;

export const VersionBody = z.object({ version: z.number().int().positive() });

/** Optional text field: trimmed, capped, absent stays absent. */
export const text = (max: number) => z.string().trim().max(max);

/**
 * Paging every record list shares. `limit` and `updatedSince` are for the records API (docs/api.md): the app always
 * asks for the default page, and `updatedSince` lets a sync fetch only what changed.
 */
export const ListPaging = z.object({
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(PAGE_SIZE),
  updatedSince: z.iso.datetime({ offset: true }).optional(),
});

export const ListQuery = ListPaging;

/** The list's filter on `updated_at`, bound as two copies of the same value (null matches everything). */
export const updatedSinceSql = (alias: string) => ` AND (? IS NULL OR ${alias}.updated_at >= ?)`;
export const updatedSinceBinds = (since: string | undefined) => {
  const iso = since ? new Date(since).toISOString() : null;
  return [iso, iso];
};

export interface OwnerJson {
  id: string;
  name: string;
  email: string;
}

/** Rows that LEFT JOIN users AS o carry these three columns. */
export interface OwnerColumns {
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
}

export function ownerJson(row: OwnerColumns): OwnerJson | null {
  return row.owner_id ? { id: row.owner_id, name: row.owner_name ?? "", email: row.owner_email ?? "" } : null;
}

/** Splits a fetched page (size + 1 rows) into the page and the cursor for the next one. */
export function pageOf<T extends { id: string }>(rows: T[], size = PAGE_SIZE): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, size);
  return { items, nextCursor: rows.length > size ? items.at(-1)!.id : null };
}

/**
 * How many rows a list's filter matches in all, for "50 of 1,284" at the list's foot. Counted on the first page
 * only: later pages return null and the list keeps the first page's count. `where` is the list's filter without
 * its cursor or offset.
 */
export async function firstPageTotal(db: D1Database, isFirstPage: boolean, from: string, where: string, binds: unknown[]): Promise<number | null> {
  if (!isFirstPage) return null;
  const row = await db.prepare(`SELECT COUNT(*) AS total FROM ${from} WHERE ${where}`).bind(...binds).first<{ total: number }>();
  return row?.total ?? 0;
}

export const notFound = () => new AppError(404, "not_found", "Not found.");

export function parseQuery<T extends z.ZodType>(schema: T, query: Record<string, string>): z.infer<T> {
  const result = schema.safeParse(query);
  if (!result.success) throw new AppError(400, "invalid_input", "Some fields are missing or not valid.");
  return result.data;
}
