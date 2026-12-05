import { avatarStyle } from "../lib/avatar";
import { personLabel } from "../lib/directory";
import { initials } from "../lib/initials";

/** A list's Owner cell, as the mock draws it: the owner's avatar in their own colour, or a faint "Unassigned". */
export function OwnerAvatar({ owner }: { owner: { id: string; name: string; email: string } | null }) {
  if (!owner) return <span className="faint">Unassigned</span>;
  return (
    <span className="avatar" style={avatarStyle(owner.id)} title={personLabel(owner)}>
      {initials(owner.name, owner.email)}
    </span>
  );
}
