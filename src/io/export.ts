import { type CustomField, loadCustomFields, parseCustomValues } from "../crm/custom-fields";
import { minorDigits } from "../crm/money";
import { visibleColumn, visibleFilter } from "../crm/visibility";
import { toCsv } from "./csv";

export const EXPORT_KINDS = ["leads", "contacts", "companies", "deals"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/** Enough for any one organisation's CRM; a bigger export would need streaming from R2 instead. */
export const MAX_EXPORT_ROWS = 50_000;

/** 123456 minor units of EUR → "1234.56": what a spreadsheet and our own import both read back. */
export function majorAmount(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return (minor / 10 ** digits).toFixed(digits);
}

interface ExportSpec {
  header: string[];
  /** SELECT … FROM … WHERE <live rows>; the visibility scope and LIMIT are appended. */
  sql: string;
  /** The main table's alias in `sql`, for the scope and the ordering. */
  alias: string;
  /**
   * The alias of a joined company whose name the row prints. A limited rep may see a contact (through a deal they
   * work) without its company, so the query adds company_visible and the row leaves the name out when it is 0.
   */
  companyAlias?: string;
  row: (r: Record<string, unknown>) => unknown[];
}

/** A record's team as `team_emails`: the members' emails, oldest first, separated by "; ". */
const teamEmailsColumn = (team: string, key: string, alias: string) =>
  `(SELECT group_concat(m.email, '; ') FROM (SELECT u.email FROM ${team} t JOIN users u ON u.id = t.user_id
      WHERE t.${key} = ${alias}.id ORDER BY t.added_at, u.id) m) AS team_emails`;

const SPECS: Record<ExportKind, ExportSpec> = {
  leads: {
    header: ["Name", "Email", "Phone", "Company", "Title", "Status", "Owner", "Team", "Channel", "Site", "Form", "UTM source", "UTM medium", "UTM campaign", "Message", "Created"],
    // Team: as on deals, the team members' emails, oldest first, separated by "; " (import ignores the column).
    sql: `SELECT l.*, o.email AS owner_email, ${teamEmailsColumn("lead_team", "lead_id", "l")}
            FROM leads l LEFT JOIN users o ON o.id = l.owner_id WHERE l.archived_at IS NULL`,
    alias: "l",
    row: (r) => [r.name, r.email, r.phone, r.company_name, r.title, r.status, r.owner_email, r.team_emails ?? "", r.source_channel, r.source_site, r.source_form, r.utm_source, r.utm_medium, r.utm_campaign, r.message, r.created_at],
  },
  contacts: {
    header: ["First name", "Last name", "Email", "Phone", "Title", "Company", "LinkedIn", "Owner", "Created"],
    sql: `SELECT p.*, co.name AS company_name, o.email AS owner_email{companyVisible}
            FROM contacts p LEFT JOIN companies co ON co.id = p.company_id LEFT JOIN users o ON o.id = p.owner_id
           WHERE p.archived_at IS NULL`,
    alias: "p",
    companyAlias: "co",
    row: (r) => [r.first_name, r.last_name, r.email, r.phone, r.title, r.company_visible === 0 ? "" : r.company_name, r.linkedin_url, r.owner_email, r.created_at],
  },
  companies: {
    header: ["Name", "Domain", "Industry", "Size", "Country", "Owner", "Created"],
    sql: `SELECT c.*, o.email AS owner_email FROM companies c LEFT JOIN users o ON o.id = c.owner_id WHERE c.archived_at IS NULL`,
    alias: "c",
    row: (r) => [r.name, r.domain, r.industry, r.size, r.country, r.owner_email, r.created_at],
  },
  deals: {
    header: ["Name", "Company", "Stage", "Amount", "Currency", "Outcome", "Expected close", "Closed", "Close reason", "Lost to", "Owner", "Team", "Created"],
    // Team: the team members' emails, oldest first, separated by "; " (import ignores the column).
    sql: `SELECT d.*, co.name AS company_name, s.name AS stage_name, r.label AS reason_label, o.email AS owner_email,
                 ${teamEmailsColumn("deal_team", "deal_id", "d")}
            FROM deals d LEFT JOIN companies co ON co.id = d.company_id LEFT JOIN stages s ON s.id = d.stage_id
            LEFT JOIN close_reasons r ON r.id = d.close_reason_id LEFT JOIN users o ON o.id = d.owner_id
           WHERE d.archived_at IS NULL`,
    alias: "d",
    row: (r) => [
      r.name,
      r.company_name,
      r.stage_name,
      majorAmount(r.amount as number, r.currency as string),
      r.currency,
      r.outcome,
      r.expected_close,
      r.closed_at,
      r.reason_label,
      r.lost_to,
      r.owner_email,
      r.team_emails ?? "",
      r.created_at,
    ],
  },
};

/** One cell per custom field, in their order. A ticked checkbox reads "Yes", as the import reads it back. */
function customCells(fields: CustomField[], cell: unknown): string[] {
  const values = parseCustomValues(typeof cell === "string" ? cell : "{}");
  return fields.map((f) => {
    const value = values[f.id];
    return value === undefined ? "" : value === true ? "Yes" : String(value);
  });
}

/** The CSV and its row count. Newest records first. Custom fields follow the built-in columns, named as in Settings. */
export async function exportCsv(db: D1Database, kind: ExportKind, scope: string | null): Promise<{ csv: string; rows: number }> {
  const spec = SPECS[kind];
  const filter = visibleFilter(scope, kind, spec.alias);
  const companyVisible = spec.companyAlias ? visibleColumn(scope, "companies", spec.companyAlias) : { sql: "", binds: [] };
  const sql = spec.sql.replace("{companyVisible}", spec.companyAlias ? `, ${companyVisible.sql} AS company_visible` : "");
  const { results } = await db
    .prepare(`${sql}${filter.sql} ORDER BY ${spec.alias}.id DESC LIMIT ${MAX_EXPORT_ROWS}`)
    .bind(...companyVisible.binds, ...filter.binds)
    .all<Record<string, unknown>>();
  const customFields = await loadCustomFields(db, kind);
  const header = [...spec.header, ...customFields.map((f) => f.name)];
  return { csv: toCsv(header, results.map((r) => [...spec.row(r), ...customCells(customFields, r.custom_values)])), rows: results.length };
}
