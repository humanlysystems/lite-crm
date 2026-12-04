// Rows and loaders shared by the Admin routes (src/routes/intake-admin.ts) and the public intake routes.

export interface SiteRow {
  id: string;
  name: string;
  allowed_origins: string;
  turnstile: number;
  created_at: string;
  archived_at: string | null;
}

export interface FormRow {
  id: string;
  site_id: string;
  name: string;
  field_mapping: string;
  redirect_url: string;
  default_owner_id: string | null;
  created_at: string;
  archived_at: string | null;
}

export interface LiveForm {
  form: FormRow;
  site: SiteRow;
  allowedOrigins: string[];
  mapping: Record<string, string>;
}

const parseList = (json: string): string[] => {
  const value: unknown = JSON.parse(json || "[]");
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};

export const parseMapping = (json: string): Record<string, string> => {
  const value: unknown = JSON.parse(json || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
};

export const siteOrigins = (site: SiteRow) => parseList(site.allowed_origins);

/** A form that can take submissions: neither it nor its site is archived. */
export async function loadLiveForm(db: D1Database, formId: string): Promise<LiveForm | null> {
  const row = await db
    .prepare(
      `SELECT f.*, s.id AS s_id, s.name AS s_name, s.allowed_origins AS s_allowed_origins, s.turnstile AS s_turnstile,
              s.created_at AS s_created_at, s.archived_at AS s_archived_at
         FROM forms f JOIN sites s ON s.id = f.site_id
        WHERE f.id = ? AND f.archived_at IS NULL AND s.archived_at IS NULL`,
    )
    .bind(formId)
    .first<FormRow & { s_id: string; s_name: string; s_allowed_origins: string; s_turnstile: number; s_created_at: string; s_archived_at: null }>();
  if (!row) return null;
  const site: SiteRow = {
    id: row.s_id,
    name: row.s_name,
    allowed_origins: row.s_allowed_origins,
    turnstile: row.s_turnstile,
    created_at: row.s_created_at,
    archived_at: row.s_archived_at,
  };
  return { form: row, site, allowedOrigins: siteOrigins(site), mapping: parseMapping(row.field_mapping) };
}

/**
 * "https://Acme.example/contact" → "https://acme.example". Only https, except plain http for localhost so a
 * developer can test a form locally. Returns null for anything else.
 */
export function normaliseOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export const hostsOf = (origins: string[]) => origins.map((o) => new URL(o).hostname.replace(/^www\./, ""));
