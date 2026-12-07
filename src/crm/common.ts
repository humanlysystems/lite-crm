import { z } from "zod";
import { requireRole } from "../auth/require-user";
import { AppError } from "../lib/errors";

/** Reading is open to every role; writing CRM records is Admin, Manager and Sales. */
export const requireWriter = requireRole("admin", "manager", "sales");

export const PAGE_SIZE = 50;

export const VersionBody = z.object({ version: z.number().int().positive() });

/** Optional text field: trimmed, capped, absent stays absent. */
export const text = (max: number) => z.string().trim().max(max);

export const ListQuery = z.object({ cursor: z.string().max(64).optional() });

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

/** Splits a fetched page (PAGE_SIZE + 1 rows) into the page and the cursor for the next one. */
export function pageOf<T extends { id: string }>(rows: T[]): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, PAGE_SIZE);
  return { items, nextCursor: rows.length > PAGE_SIZE ? items.at(-1)!.id : null };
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
