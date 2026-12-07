import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { parseQuery } from "../crm/common";
import { containsPattern } from "../crm/like";
import { ownerScope, visibleColumn, visibleFilter, visibleSqlWithParam } from "../crm/visibility";
import type { AppEnv } from "../types";

const SearchQuery = z.object({ q: z.string().trim().min(2).max(80) });
const PER_GROUP = 5;

/**
 * ⌘K search across live leads, contacts and companies. A LIKE scan is plenty for the size of one
 * organisation's CRM; if lists reach six figures, D1 FTS5 is the upgrade path.
 */
export const searchRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const { q } = parseQuery(SearchQuery, c.req.query());
  const like = containsPattern(q);
  const db = c.env.DB;
  // ?2 is the owner a Sales user is limited to; NULL means no limit.
  const scope = await ownerScope(c);
  // Leads count their team, and contacts and companies count deal teams (src/crm/visibility.ts).
  const contactScope = visibleFilter(scope, "contacts", "p");
  const companyScope = visibleFilter(scope, "companies", "co");
  // A contact seen through a deal the rep works may sit at a company they can't see: its name is left out.
  const contactCompanyVisible = visibleColumn(scope, "companies", "co");
  const [leads, contacts, companies] = await db.batch([
    db
      .prepare(
        `SELECT id, name, email, company_name, status FROM leads
          WHERE archived_at IS NULL AND (?2 IS NULL OR ${visibleSqlWithParam("leads", "leads", "?2")})
            AND (name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR company_name LIKE ?1 ESCAPE '\\')
          ORDER BY id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(like, scope),
    db
      .prepare(
        `SELECT p.id, p.first_name, p.last_name, p.email, CASE WHEN ${contactCompanyVisible.sql} = 1 THEN co.name END AS company_name
           FROM contacts p LEFT JOIN companies co ON co.id = p.company_id
          WHERE p.archived_at IS NULL${contactScope.sql}
            AND (p.first_name || ' ' || p.last_name LIKE ? ESCAPE '\\' OR p.email LIKE ? ESCAPE '\\')
          ORDER BY p.id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(...contactCompanyVisible.binds, ...contactScope.binds, like, like),
    db
      .prepare(
        `SELECT co.id, co.name, co.domain FROM companies co
          WHERE co.archived_at IS NULL${companyScope.sql} AND (co.name LIKE ? ESCAPE '\\' OR co.domain LIKE ? ESCAPE '\\')
          ORDER BY co.id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(...companyScope.binds, like, like),
  ]);
  type LeadHit = { id: string; name: string; email: string | null; company_name: string; status: string };
  type ContactHit = { id: string; first_name: string; last_name: string; email: string | null; company_name: string | null };
  type CompanyHit = { id: string; name: string; domain: string | null };
  return c.json({
    leads: (leads!.results as LeadHit[]).map((l) => ({ id: l.id, name: l.name || l.email || "", detail: l.company_name || l.email || "", status: l.status })),
    contacts: (contacts!.results as ContactHit[]).map((p) => ({
      id: p.id,
      name: `${p.first_name} ${p.last_name}`.trim() || p.email || "",
      detail: p.company_name ?? p.email ?? "",
    })),
    companies: (companies!.results as CompanyHit[]).map((co) => ({ id: co.id, name: co.name, detail: co.domain ?? "" })),
  });
});
