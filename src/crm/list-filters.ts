import { z } from "zod";
import { AppError } from "../lib/errors";
import { type CustomField, loadCustomFields, valuePath } from "./custom-fields";
import { minorDigits } from "./money";
import { visibleFilter } from "./visibility";
import type { RecordTable } from "./versioned-write";

/**
 * The filters a record list takes as query parameters, set from the Filter sheet (mock saved-views). Every filter
 * narrows what the reader can already see: visibility is applied separately and never loosened here.
 *
 * Ranges are written `range:<from>:<to>`, either side may be blank, `from` inclusive and `to` exclusive for numbers,
 * both inclusive for dates. `empty` matches records with no value.
 */

export interface SqlPart {
  sql: string;
  binds: unknown[];
}

const NONE: SqlPart = { sql: "", binds: [] };
const join = (...parts: SqlPart[]): SqlPart => ({ sql: parts.map((p) => p.sql).join(""), binds: parts.flatMap((p) => p.binds) });

const IsoTime = z.iso.datetime({ offset: true });

/** `me`, `anyone`, `none` (no owner) or a person's id. */
export const OwnerParam = z.union([z.enum(["me", "anyone", "none"]), z.string().min(1).max(64)]).default("anyone");

export const CommonFilterParams = z.object({
  owner: OwnerParam,
  createdFrom: IsoTime.optional(),
  createdTo: IsoTime.optional(),
});

/**
 * Owner filter. "Me" on leads and deals means owned or on the team, as the Mine buttons always have; contacts and
 * companies have no team, so it is the owner alone.
 */
export function ownerSql(owner: string, me: string, table: RecordTable, alias: string): SqlPart {
  if (owner === "anyone") return NONE;
  if (owner === "none") return { sql: ` AND ${alias}.owner_id IS NULL`, binds: [] };
  const person = owner === "me" ? me : owner;
  if (table === "leads" || table === "deals") return visibleFilter(person, table, alias);
  return { sql: ` AND ${alias}.owner_id = ?`, binds: [person] };
}

export function createdSql(alias: string, from: string | undefined, to: string | undefined): SqlPart {
  const parts: SqlPart[] = [];
  if (from) parts.push({ sql: ` AND ${alias}.created_at >= ?`, binds: [new Date(from).toISOString()] });
  if (to) parts.push({ sql: ` AND ${alias}.created_at < ?`, binds: [new Date(to).toISOString()] });
  return join(...parts);
}

const badFilter = () => new AppError(400, "invalid_filter", "One of the filters isn't valid. Clear the filters and try again.");

const isDay = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text);
const isNumber = (text: string) => /^-?\d{1,15}(\.\d{1,6})?$/.test(text);

/** A `range:a:b` spec's two ends, each checked by `valid`. */
function rangeEnds(spec: string, valid: (text: string) => boolean): [string | null, string | null] {
  const [kind, from = "", to = "", ...rest] = spec.split(":");
  if (kind !== "range" || rest.length > 0 || (from === "" && to === "")) throw badFilter();
  if ((from !== "" && !valid(from)) || (to !== "" && !valid(to))) throw badFilter();
  return [from || null, to || null];
}

/** A date column (YYYY-MM-DD text): `empty` or a day range, both ends included. */
function dayRangeSql(expression: string, spec: string, binds: unknown[] = []): SqlPart {
  if (spec === "empty") return { sql: ` AND ${expression} IS NULL`, binds };
  const [from, to] = rangeEnds(spec, isDay);
  return {
    sql: `${from ? ` AND ${expression} >= ?` : ""}${to ? ` AND ${expression} <= ?` : ""}`,
    binds: [...(from ? [...binds, from] : []), ...(to ? [...binds, to] : [])],
  };
}

/** A number column: `empty` or a range, `from` included and `to` excluded. `scale` turns the spec's units into the column's. */
function numberRangeSql(expression: string, spec: string, binds: unknown[] = [], scale = ""): SqlPart {
  if (spec === "empty") return { sql: ` AND ${expression} IS NULL`, binds };
  const [from, to] = rangeEnds(spec, isNumber);
  return {
    sql: `${from ? ` AND ${expression} >= ?${scale}` : ""}${to ? ` AND ${expression} < ?${scale}` : ""}`,
    binds: [...(from ? [...binds, Number(from)] : []), ...(to ? [...binds, Number(to)] : [])],
  };
}

export const expectedCloseSql = (alias: string, spec: string | undefined): SqlPart => (spec ? dayRangeSql(`${alias}.expected_close`, spec) : NONE);

/**
 * Minor units per major unit, by currency, as SQL. Deal amounts are stored in minor units; the filter is in whole
 * units so "Over 25k" means the same in every currency. The codes come from Intl, never from the request.
 */
const MINOR_SCALE_SQL = (() => {
  // Without Intl's list, the currencies that don't use two decimals are named here (ISO 4217).
  const fallback = ["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF", "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("currency") ?? fallback;
  const byDigits = new Map<number, string[]>();
  for (const code of supported.filter((c) => /^[A-Z]{3}$/.test(c))) {
    const digits = minorDigits(code);
    if (digits !== 2) byDigits.set(digits, [...(byDigits.get(digits) ?? []), code]);
  }
  const cases = [...byDigits].map(([digits, codes]) => `WHEN d.currency IN (${codes.map((c) => `'${c}'`).join(",")}) THEN ${10 ** digits}`);
  return cases.length ? ` * (CASE ${cases.join(" ")} ELSE 100 END)` : " * 100";
})();

/** Deal amount in whole units of the deal's own currency. Only for alias `d`. */
export const dealAmountSql = (spec: string | undefined): SqlPart => (spec ? numberRangeSql("d.amount", spec, [], MINOR_SCALE_SQL) : NONE);

const CUSTOM_PREFIX = "cf_";

/** One custom field's filter: dropdown `is:<choice>`, checkbox `checked`/`unchecked`, number and date ranges, or `empty`. */
function customFieldSql(field: CustomField, spec: string, alias: string): SqlPart {
  const value = `json_extract(${alias}.custom_values, ?)`;
  const path = valuePath(field.id);
  if (field.type === "checkbox") {
    if (spec === "checked") return { sql: ` AND ${value} = 1`, binds: [path] };
    if (spec === "unchecked") return { sql: ` AND ${value} IS NULL`, binds: [path] };
    throw badFilter();
  }
  if (field.type === "dropdown") {
    if (spec === "empty") return { sql: ` AND ${value} IS NULL`, binds: [path] };
    if (!spec.startsWith("is:")) throw badFilter();
    return { sql: ` AND ${value} = ?`, binds: [path, spec.slice(3)] };
  }
  if (field.type === "number") return numberRangeSql(value, spec, [path]);
  if (field.type === "date") return dayRangeSql(value, spec, [path]);
  // Text, long text and links aren't filters: Search covers them.
  throw badFilter();
}

/** Every `cf_<fieldId>` parameter on the request, for this record type's fields. An unknown field is refused. */
export async function customFiltersSql(db: D1Database, recordType: RecordTable, query: Record<string, string>, alias: string): Promise<SqlPart> {
  const wanted = Object.entries(query).filter(([key]) => key.startsWith(CUSTOM_PREFIX));
  if (wanted.length === 0) return NONE;
  if (wanted.length > 20) throw badFilter();
  const fields = new Map((await loadCustomFields(db, recordType)).map((f) => [f.id, f]));
  return join(
    ...wanted.map(([key, spec]) => {
      const field = fields.get(key.slice(CUSTOM_PREFIX.length));
      if (!field || spec.length > 200) throw badFilter();
      return customFieldSql(field, spec, alias);
    }),
  );
}

export { join as joinSql };
