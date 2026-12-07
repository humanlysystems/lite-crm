import { type FormEvent, useEffect, useState } from "react";
import { api } from "../lib/api";
import { avatarStyle } from "../lib/avatar";
import type { Owner, TeamMember } from "../lib/crm";
import { personLabel, usePeople } from "../lib/directory";
import { errorMessage } from "../lib/errors";
import { initials } from "../lib/initials";
import { ROLE_LABEL, type Role } from "../lib/types";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

/** The record a Team box belongs to: a deal or a lead, which share one team API under their own path. */
export interface TeamRecord {
  kind: "deal" | "lead";
  id: string;
  owner: Owner | null;
  ownerRole: Role | null;
  team: TeamMember[];
  /** How the Add to team sheet names the record: "Riverbend fleet", "Nora Hunt's lead". */
  label: string;
}

/**
 * Our side of the record: the owner, then the team (mocks deal-teams and lead-teams, frame 1). Anyone who can write
 * may add or remove team members; the owner changes where it always has. `onLeft` runs when the reader took
 * themself off a record they could only see through the team.
 */
export function TeamBox({ record, canWrite, onChanged, onLeft }: { record: TeamRecord; canWrite: boolean; onChanged: () => void; onLeft: () => void }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  async function remove(memberId: string) {
    setError("");
    try {
      const result = await api<Record<string, unknown>>("DELETE", `/api/${record.kind}s/${record.id}/team/${memberId}`);
      if (result[record.kind]) onChanged();
      else onLeft();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <p className="section-title">Team</p>
      <div className="box">
        <ul className="people team">
          {record.owner && (
            <li>
              <span className="avatar" style={avatarStyle(record.owner.id)}>
                {initials(record.owner.name, record.owner.email)}
              </span>
              <div style={{ minWidth: 0 }}>
                {personLabel(record.owner)}
                <div className="faint" style={{ fontSize: ".75rem" }}>
                  {record.ownerRole ? ROLE_LABEL[record.ownerRole] : ""}
                </div>
              </div>
              <span className="role">Owner</span>
            </li>
          )}
          {record.team.map((member) => (
            <li key={member.id}>
              <span className="avatar" style={avatarStyle(member.id)}>
                {initials(member.name, member.email)}
              </span>
              <div style={{ minWidth: 0 }}>
                {personLabel(member)}
                <div className="faint" style={{ fontSize: ".75rem" }}>
                  {ROLE_LABEL[member.role]}
                </div>
              </div>
              {canWrite && (
                <button className="btn quiet remove" type="button" aria-label={`Remove ${personLabel(member)} from the team`} onClick={() => void remove(member.id)}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {!record.owner && record.team.length === 0 && <p className="faint" style={{ margin: 0, fontSize: ".8125rem" }}>No one yet.</p>}
        {canWrite && (
          <button className="btn quiet add-person" type="button" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            Add to team
          </button>
        )}
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <AddToTeamSheet record={record} open={adding} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), onChanged())} />
    </>
  );
}

/** Frame 2: who can work records (Admin, Manager, Sales), less the owner and the team already on it. */
function AddToTeamSheet({ record, open, onClose, onSaved }: { record: TeamRecord; open: boolean; onClose: () => void; onSaved: () => void }) {
  const people = usePeople();
  const taken = new Set([record.owner?.id, ...record.team.map((member) => member.id)]);
  const candidates = people.filter((person) => person.worksDeals && !taken.has(person.id));
  const [personId, setPersonId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setPersonId("");
    setError("");
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const chosen = personId || candidates[0]?.id;
    if (!chosen) return;
    try {
      await api("PUT", `/api/${record.kind}s/${record.id}/team/${chosen}`);
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title="Add to team" sub={`They can see and work ${record.label} as the owner does, and get its notifications.`} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Person
          <select value={personId || candidates[0]?.id || ""} onChange={(e) => setPersonId(e.target.value)} disabled={candidates.length === 0}>
            {candidates.map((person) => (
              <option key={person.id} value={person.id}>
                {personLabel(person)}
              </option>
            ))}
          </select>
        </label>
        {candidates.length === 0 && <p className="faint">Everyone who can work {record.kind}s is on this one already.</p>}
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={candidates.length === 0}>
            Add to team
          </button>
        </div>
      </form>
    </Sheet>
  );
}
