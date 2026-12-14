/** The most records one bulk action changes. Each record costs a few D1 calls, well inside one request's limit. */
export const BULK_LIMIT = 1000;

/**
 * The ids of every record a list's filters match, newest first, for "Select all that match". Stops one past the
 * limit so the caller can say there are too many rather than act on part of them without saying so.
 */
export async function matchingIds(db: D1Database, from: string, alias: string, where: string, binds: unknown[]): Promise<{ ids: string[]; tooMany: boolean }> {
  const { results } = await db
    .prepare(`SELECT ${alias}.id AS id FROM ${from} WHERE ${where} ORDER BY ${alias}.id DESC LIMIT ${BULK_LIMIT + 1}`)
    .bind(...binds)
    .all<{ id: string }>();
  return { ids: results.slice(0, BULK_LIMIT).map((r) => r.id), tooMany: results.length > BULK_LIMIT };
}
