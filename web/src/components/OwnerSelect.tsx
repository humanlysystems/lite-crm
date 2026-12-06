import { personLabel, usePeople } from "../lib/directory";
import type { Owner } from "../lib/crm";
import { type SessionUser, hasAnyRole } from "../lib/types";

interface OwnerSelectProps {
  me: SessionUser;
  owner: Owner | null;
  disabled?: boolean;
  onChange: (ownerId: string | null) => void;
}

/**
 * Mirrors the server's owner rule (src/crm/owners.ts): an Admin or Manager picks anyone; Sales can claim an
 * unassigned record or hand their own back. Choices Sales can't make are shown disabled, not hidden,
 * so the current owner always reads correctly.
 */
export function OwnerSelect({ me, owner, disabled, onChange }: OwnerSelectProps) {
  const people = usePeople();
  const current = owner?.id ?? "";
  const allowed = (target: string) => {
    if (hasAnyRole(me, "admin", "manager") || target === current) return true;
    if (current === "" && target === me.id) return true;
    return current === me.id && target === "";
  };
  const list = owner && !people.some((p) => p.id === owner.id) ? [...people, owner] : people;

  return (
    <select
      className="inline"
      aria-label="Owner"
      value={current}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
    >
      {/* The closed select reads "Owner: Name" or "Assign owner", as in the mock, so the chosen option carries
          that wording and the rest are plain names. "Unassigned" (handing a record back) is app-only. */}
      <option value="" disabled={!allowed("")}>
        {owner ? "Unassigned" : "Assign owner"}
      </option>
      {list.map((p) => (
        <option key={p.id} value={p.id} disabled={!allowed(p.id)}>
          {p.id === current ? `Owner: ${personLabel(p)}` : personLabel(p)}
        </option>
      ))}
    </select>
  );
}
