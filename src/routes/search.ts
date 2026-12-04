import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { parseQuery } from "../crm/common";
import { containsPattern } from "../crm/like";
import { ownerScope } from "../crm/visibility";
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
  const [leads, contacts, companies] = await db.batch([
    db
      .prepare(
        `SELECT id, name, email, company_name, status FROM leads
          WHERE archived_at IS NULL AND (?2 IS NULL OR owner_id = ?2)
            AND (name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR company_name LIKE ?1 ESCAPE '\\')
          ORDER BY id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(like, scope),
    db
      .prepare(
        `SELECT p.id, p.first_name, p.last_name, p.email, co.name AS company_name
           FROM contacts p LEFT JOIN companies co ON co.id = p.company_id
          WHERE p.archived_at IS NULL AND (?2 IS NULL OR p.owner_id = ?2)
            AND (p.first_name || ' ' || p.last_name LIKE ?1 ESCAPE '\\' OR p.email LIKE ?1 ESCAPE '\\')
          ORDER BY p.id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(like, scope),
    db
      .prepare(
        `SELECT id, name, domain FROM companies
          WHERE archived_at IS NULL AND (?2 IS NULL OR owner_id = ?2) AND (name LIKE ?1 ESCAPE '\\' OR domain LIKE ?1 ESCAPE '\\')
          ORDER BY id DESC LIMIT ${PER_GROUP}`,
      )
      .bind(like, scope),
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
