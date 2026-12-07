import { visibleFilter } from "../crm/visibility";
import { DAY } from "../lib/time";
import { rows } from "./context";
import { median } from "./stats";
import { iso, periodStart, ymd } from "./window";

/** The signing events the timeline draws, in its marker order. */
export const TIMELINE_EVENTS = ["sent", "viewed", "signed", "declined"] as const;
type TimelineEvent = (typeof TIMELINE_EVENTS)[number];
export const LATEST_DOCUMENTS = 3;
/** A signer of document x's live round: rows of earlier rounds stay in the table but don't count (see loadDocRoute). */
const CURRENT_SIGNER = "r.subject_type = 'document' AND r.subject_id = x.id AND r.role = 'sign' AND r.created_at >= x.sent_at";

/**
 * " AND <the document's record is visible>" for a limited Sales rep: a document is seen by whoever sees the lead,
 * contact or deal it was made from, as on the record page.
 */
export function documentVisibleFilter(scope: string | null, alias: string): { sql: string; binds: string[] } {
  if (!scope) return { sql: "", binds: [] };
  const deal = visibleFilter(scope, "deals", "sd");
  const lead = visibleFilter(scope, "leads", "sl");
  const contact = visibleFilter(scope, "contacts", "sc");
  return {
    sql:
      ` AND ((${alias}.subject_type = 'deal' AND EXISTS (SELECT 1 FROM deals sd WHERE sd.id = ${alias}.subject_id${deal.sql}))` +
      ` OR (${alias}.subject_type = 'lead' AND EXISTS (SELECT 1 FROM leads sl WHERE sl.id = ${alias}.subject_id${lead.sql}))` +
      ` OR (${alias}.subject_type = 'contact' AND EXISTS (SELECT 1 FROM contacts sc WHERE sc.id = ${alias}.subject_id${contact.sql})))`,
    binds: [...deal.binds, ...lead.binds, ...contact.binds],
  };
}

interface LatestRow {
  id: string;
  title: string;
  status: string;
  sent_at: string;
  completed_at: string | null;
  last_reminded_at: string | null;
  declined_at: string | null;
  subject_name: string | null;
  signers: number;
  signed: number;
}

/**
 * Reports › Documents: signing events per day over the last `days`, a summary line, and the latest documents sent.
 * Days to sign run from sending to the last signature.
 */
export async function documentsReport(db: D1Database, scope: string | null, days: number, now = Date.now()) {
  const since = iso(periodStart(days, now));
  const visible = documentVisibleFilter(scope, "x");
  const [events, sent, completed, waiting, latest] = await db.batch([
    db
      .prepare(
        `SELECT substr(e.at, 1, 10) AS day, e.kind, COUNT(*) AS n FROM doc_events e JOIN documents x ON x.id = e.document_id
          WHERE e.kind IN ('sent', 'viewed', 'signed', 'declined') AND e.at >= ?${visible.sql} GROUP BY day, e.kind`,
      )
      .bind(since, ...visible.binds),
    db.prepare(`SELECT COUNT(*) AS n FROM documents x WHERE x.sent_at >= ?${visible.sql}`).bind(since, ...visible.binds),
    db.prepare(`SELECT x.sent_at, x.completed_at FROM documents x WHERE x.status = 'completed' AND x.completed_at >= ?${visible.sql}`).bind(since, ...visible.binds),
    db.prepare(`SELECT COUNT(*) AS n FROM documents x WHERE x.status IN ('sent', 'partially_signed')${visible.sql}`).bind(...visible.binds),
    db
      .prepare(
        `SELECT x.id, x.title, x.status, x.sent_at, x.completed_at, x.last_reminded_at,
                (SELECT MIN(e.at) FROM doc_events e WHERE e.document_id = x.id AND e.kind = 'declined' AND e.at >= x.sent_at) AS declined_at,
                CASE x.subject_type
                  WHEN 'deal' THEN (SELECT name FROM deals WHERE id = x.subject_id)
                  WHEN 'lead' THEN (SELECT COALESCE(NULLIF(name, ''), email) FROM leads WHERE id = x.subject_id)
                  ELSE (SELECT TRIM(first_name || ' ' || last_name) FROM contacts WHERE id = x.subject_id) END AS subject_name,
                (SELECT COUNT(*) FROM route_recipients r WHERE ${CURRENT_SIGNER}) AS signers,
                (SELECT COUNT(*) FROM route_recipients r WHERE ${CURRENT_SIGNER} AND r.status = 'signed') AS signed
           FROM documents x WHERE x.sent_at IS NOT NULL${visible.sql} ORDER BY x.sent_at DESC LIMIT ${LATEST_DOCUMENTS}`,
      )
      .bind(...visible.binds),
  ]);

  const perDay = Array.from({ length: days }, (_, k) => ({ day: ymd(now - (days - 1 - k) * DAY), sent: 0, viewed: 0, signed: 0, declined: 0 }));
  for (const { day, kind, n } of rows<{ day: string; kind: TimelineEvent; n: number }>(events)) {
    const bucket = perDay.find((d) => d.day === day);
    if (bucket) bucket[kind] += n;
  }
  const signTimes = rows<{ sent_at: string | null; completed_at: string }>(completed)
    .filter((d) => d.sent_at)
    .map((d) => Math.round(((Date.parse(d.completed_at) - Date.parse(d.sent_at!)) / DAY) * 10));
  const medianTenths = median(signTimes);

  return {
    perDay,
    summary: {
      sent: (sent!.results[0] as { n: number }).n,
      signed: signTimes.length,
      waiting: (waiting!.results[0] as { n: number }).n,
      medianDaysToSign: medianTenths === null ? null : medianTenths / 10,
    },
    latest: rows<LatestRow>(latest).map((d) => ({
      id: d.id,
      title: d.title,
      status: d.status,
      subjectName: d.subject_name ?? "",
      sentAt: d.sent_at,
      completedAt: d.completed_at,
      declinedAt: d.declined_at,
      lastRemindedAt: d.last_reminded_at,
      signers: d.signers,
      signed: d.signed,
    })),
  };
}
