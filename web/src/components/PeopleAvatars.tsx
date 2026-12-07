import { avatarStyle } from "../lib/avatar";
import type { Owner, TeamMember } from "../lib/crm";
import { personLabel } from "../lib/directory";
import { initials } from "../lib/initials";

const SHOWN = 3;

/**
 * Owner first, then the team, overlapping; past three, "+N" (mocks deal-teams frame 3, lead-teams frame 4).
 * Hovering names them all. With no one, a faint "Unassigned".
 */
export function PeopleAvatars({ owner, team }: { owner: Owner | null; team: TeamMember[] }) {
  const people = [...(owner ? [owner] : []), ...team];
  if (people.length === 0) return <span className="faint">Unassigned</span>;
  const title = people.map((person, i) => (i === 0 && owner ? `${personLabel(person)} (owner)` : personLabel(person))).join(", ");
  const hidden = people.length - SHOWN;
  return (
    <span className="avatars" title={title}>
      {people.slice(0, SHOWN).map((person) => (
        <span key={person.id} className="avatar" style={avatarStyle(person.id)}>
          {initials(person.name, person.email)}
        </span>
      ))}
      {hidden > 0 && <span className="more-n">+{hidden}</span>}
    </span>
  );
}
