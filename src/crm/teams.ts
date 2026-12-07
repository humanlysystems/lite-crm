import { worksDealsSql } from "../auth/roles";
import { type Guard, guardedAuditStatement } from "./versioned-write";
import { visibleFilter } from "./visibility";

/**
 * Deal and lead teams: people who work a record with its owner (migrations 0022 and 0024). The owner stays on the
 * record's owner_id and is never a team row. Both kinds follow the same rules, so the SQL lives here once.
 */
export type TeamKind = "deals" | "leads";

const TEAM = {
  deals: { team: "deal_team", key: "deal_id", object: "deal", live: "dx.archived_at IS NULL" },
  // A converted lead is history: its team moved to the deal, so the lead's own team no longer changes.
  leads: { team: "lead_team", key: "lead_id", object: "lead", live: "dx.archived_at IS NULL AND dx.status != 'converted'" },
} as const;

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  /** The person's main role, for the Team box's second line. */
  role: string;
}

/** A SELECT column (`team_json`) with the record's team as a JSON array, oldest first. `alias` is the record's alias. */
export function teamJsonColumn(kind: TeamKind, alias: string): string {
  const { team, key } = TEAM[kind];
  return `(SELECT json_group_array(json_object('id', m.id, 'name', m.name, 'email', m.email, 'role', m.role))
     FROM (SELECT u.id, u.name, u.email, u.role FROM ${team} t JOIN users u ON u.id = t.user_id WHERE t.${key} = ${alias}.id ORDER BY t.added_at, u.id) m) AS team_json`;
}

export const parseTeam = (row: { team_json: string }): TeamMember[] => JSON.parse(row.team_json || "[]") as TeamMember[];

/**
 * Team rows that follow an owner change: the new owner leaves the team and the previous owner joins it, if they
 * are still active and in a role that works records. Guarded by the record's write, so a refused change touches neither.
 */
export function ownerChangeTeamStatements(
  db: D1Database,
  kind: TeamKind,
  recordId: string,
  change: { previousOwner: string | null; nextOwner: string | null },
  actorId: string,
  at: string,
  guard: Guard,
): D1PreparedStatement[] {
  const { team, key } = TEAM[kind];
  const statements: D1PreparedStatement[] = [];
  if (change.nextOwner) statements.push(db.prepare(`DELETE FROM ${team} WHERE ${key} = ? AND user_id = ? AND ${guard.sql}`).bind(recordId, change.nextOwner, ...guard.binds));
  if (change.previousOwner) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ${team} (${key}, user_id, added_by, added_at)
           SELECT ?, ?, ?, ? WHERE ${guard.sql} AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.active = 1 AND ${worksDealsSql("u")})`,
        )
        .bind(recordId, change.previousOwner, actorId, at, ...guard.binds, change.previousOwner),
    );
  }
  return statements;
}

/**
 * Adds a member and audits it. The insert re-checks everything the route's checks read, so a record archived (or a
 * lead converted), a person made owner, a person turned off or moved out of a working role, or a limited rep taken
 * off the record in the meantime doesn't end up on the team. The audit row is written only when this request's own
 * row went in, and once: its detail carries the row's added_at, so a same-millisecond repeat finds the first entry.
 * `callerScope` is the caller's ownerScope.
 */
export function addMemberStatements(db: D1Database, kind: TeamKind, recordId: string, userId: string, actorId: string, at: string, callerScope: string | null): D1PreparedStatement[] {
  const { team, key, object, live } = TEAM[kind];
  const callerSees = visibleFilter(callerScope, kind, "dx");
  const added: Guard = {
    sql: `EXISTS (SELECT 1 FROM ${team} WHERE ${key} = ? AND user_id = ? AND added_at = ? AND added_by = ?)
      AND NOT EXISTS (SELECT 1 FROM audit_log WHERE object_type = '${object}' AND object_id = ? AND action = '${object}.team_added'
                        AND json_extract(detail, '$.member') = ? AND json_extract(detail, '$.addedAt') = ?)`,
    binds: [recordId, userId, at, actorId, recordId, userId, at],
  };
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO ${team} (${key}, user_id, added_by, added_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ${kind} dx WHERE dx.id = ? AND ${live} AND dx.owner_id IS NOT ?${callerSees.sql})
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.active = 1 AND ${worksDealsSql("u")})`,
      )
      .bind(recordId, userId, actorId, at, recordId, userId, ...callerSees.binds, userId),
    guardedAuditStatement(db, added, { actorId, action: `${object}.team_added`, objectType: object, objectId: recordId, detail: { member: userId, addedAt: at } }),
  ];
}

/** Removes a member and audits it, both re-checking that the record is still live and the caller can still see it. */
export function removeMemberStatements(db: D1Database, kind: TeamKind, recordId: string, userId: string, actorId: string, callerScope: string | null): D1PreparedStatement[] {
  const { team, key, object, live } = TEAM[kind];
  const callerSees = visibleFilter(callerScope, kind, "dx");
  const stillLive = `EXISTS (SELECT 1 FROM ${kind} dx WHERE dx.id = ? AND ${live}${callerSees.sql})`;
  const liveBinds = [recordId, ...callerSees.binds];
  const onTeam: Guard = { sql: `EXISTS (SELECT 1 FROM ${team} WHERE ${key} = ? AND user_id = ?) AND ${stillLive}`, binds: [recordId, userId, ...liveBinds] };
  return [
    guardedAuditStatement(db, onTeam, { actorId, action: `${object}.team_removed`, objectType: object, objectId: recordId, detail: { member: userId } }),
    db.prepare(`DELETE FROM ${team} WHERE ${key} = ? AND user_id = ? AND ${stillLive}`).bind(recordId, userId, ...liveBinds),
  ];
}
