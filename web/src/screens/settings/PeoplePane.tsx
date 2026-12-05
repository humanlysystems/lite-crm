import { type CSSProperties, type FormEvent, useCallback, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { EXTRA_ROLES, type ExtraRole, ROLE_LABEL, type Me, type Role } from "../../lib/types";
import { initials } from "../../lib/initials";

interface Person {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Roles on top of the main one: what they may do is everything any of their roles allows. */
  extraRoles: ExtraRole[];
  active: number;
  passkeys: number;
  canApproveInvoices: number;
  canApproveDocuments: number;
  canApplySeal: number;
}

const ROLES: Role[] = ["admin", "manager", "sales", "accounts", "viewer"];
const ROLE_HELP: Record<Role, string> = {
  admin: "Everything, including people, settings and the audit log.",
  manager: "Everything Sales can do, plus gives records to anyone.",
  sales: "Works leads and deals, and invoices them.",
  accounts: "Invoices, payments, tax rates and bank accounts. Reads leads, contacts and deals.",
  viewer: "Reads everything, changes nothing.",
};

/** Granted on top of any role. Approvals show only to people who hold one. */
const PERMISSIONS: { key: "canApproveInvoices" | "canApproveDocuments" | "canApplySeal"; label: string; help: string }[] = [
  { key: "canApproveInvoices", label: "Can approve invoices", help: "Approves invoices before they're sent, when approval is on." },
  { key: "canApproveDocuments", label: "Can approve documents", help: "Approves documents in a signing route." },
  { key: "canApplySeal", label: "Can apply company seal", help: "Puts the company seal on invoices and countersigned documents. Every use is in the audit log." },
];

/** The extra roles offered next to a main role: Admin already does everything, so it gets none. */
const extrasFor = (main: Role): ExtraRole[] => (main === "admin" ? [] : EXTRA_ROLES.filter((r) => r !== main));

function accessNote(p: Person): string {
  const roles = p.extraRoles.length;
  const held = PERMISSIONS.filter((perm) => p[perm.key] === 1).length;
  const parts = [roles && `+${roles} ${roles === 1 ? "role" : "roles"}`, held && `${held} ${held === 1 ? "permission" : "permissions"}`].filter(Boolean);
  return parts.length ? parts.join(", ") : "Roles and permissions";
}

function withExtra(extras: readonly ExtraRole[], role: ExtraRole, on: boolean): ExtraRole[] {
  return EXTRA_ROLES.filter((r) => (r === role ? on : extras.includes(r)));
}

function signInNote(p: Person): string {
  if (!p.active) return "Deactivated";
  if (p.passkeys === 0) return "Email link only";
  return p.passkeys === 1 ? "1 passkey" : `${p.passkeys} passkeys`;
}

export function PeoplePane({ me }: { me: Me }) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState("");
  const [inviting, setInviting] = useState(false);
  const [invite, setInvite] = useState({ email: "", name: "", role: "sales" as Role, extraRoles: [] as ExtraRole[] });
  const [deactivating, setDeactivating] = useState<Person | null>(null);
  const [granting, setGranting] = useState<Person | null>(null);
  const [resetting, setResetting] = useState<Person | null>(null);

  const load = useCallback(async () => {
    try {
      setPeople((await api<{ users: Person[] }>("GET", "/api/users")).users);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setError("");
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    }
    // Reload either way, so a refused change (e.g. the last Admin) snaps back to what the server holds.
    await load();
  }

  function sendInvite(event: FormEvent) {
    event.preventDefault();
    setInviting(false);
    void run(() => api("POST", "/api/users", { ...invite, extraRoles: invite.extraRoles.filter((r) => extrasFor(invite.role).includes(r)) }));
    setInvite({ email: "", name: "", role: "sales", extraRoles: [] });
  }

  const label = (p: Person) => p.name || p.email;

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>People</h3>
        <button className="btn primary" type="button" onClick={() => setInviting(true)}>
          <Icon name="plus" />
          Invite person
        </button>
      </div>
      <p>Only people on this list can sign in. An invite emails a link that works once, for 3 days.</p>
      {error && (
        <p className="err" role="alert" style={{ marginTop: -12, marginBottom: 12 }}>
          {error}
        </p>
      )}
      <div className="list">
        {people?.map((p) => (
          <div className="item" key={p.id}>
            <span className="avatar lg" style={{ "--bgc": p.active ? "#2F86FF" : "#8A93A3" } as CSSProperties}>
              {initials(p.name, p.email)}
            </span>
            <span className="grow">
              <b>
                {label(p)}
                {p.id === me.user.id ? " (you)" : ""}
              </b>
              <span>{p.email}</span>
            </span>
            <span className="pill">{signInNote(p)}</span>
            {/* Your own role and access are changed by another Admin (the server refuses it too). */}
            {p.id === me.user.id ? (
              <span className="pill">{ROLE_LABEL[p.role]}</span>
            ) : (
              <select
                className="inline"
                aria-label={`Role for ${label(p)}`}
                value={p.role}
                onChange={(e) => void run(() => api("PATCH", `/api/users/${p.id}`, { role: e.target.value }))}
              >
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
            )}
            {p.extraRoles.length > 0 && <span className="pill">+ {p.extraRoles.map((r) => ROLE_LABEL[r]).join(", ")}</span>}
            <button className="btn quiet" type="button" aria-label={`Roles and permissions for ${label(p)}`} onClick={() => setGranting(p)}>
              {accessNote(p)}
            </button>
            {p.id !== me.user.id && p.active && p.passkeys > 0 ? (
              <button className="btn quiet" type="button" onClick={() => setResetting(p)}>
                Reset passkeys
              </button>
            ) : null}
            {p.id === me.user.id ? null : p.active ? (
              <button className="btn quiet" type="button" onClick={() => setDeactivating(p)}>
                Deactivate
              </button>
            ) : (
              <button className="btn quiet" type="button" onClick={() => void run(() => api("PATCH", `/api/users/${p.id}`, { active: true }))}>
                Reactivate
              </button>
            )}
          </div>
        ))}
      </div>

      <p className="section-title">What each role can do</p>
      <p className="muted" style={{ marginTop: -4 }}>One person can hold more than one: a Sales role with Accounts on top, say. Add roles under Roles and permissions.</p>
      <div className="list">
        {ROLES.map((r) => (
          <div className="item" key={r}>
            <span className="grow">
              <b>{ROLE_LABEL[r]}</b>
              <span>{ROLE_HELP[r]}</span>
            </span>
          </div>
        ))}
      </div>

      <Sheet open={inviting} title="Invite person" sub="They get an email with a sign-in link." onClose={() => setInviting(false)}>
        <form onSubmit={sendInvite}>
          <label className="dlg-field">
            Email
            <input type="email" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} required maxLength={254} autoFocus />
          </label>
          <label className="dlg-field">
            Name
            <input value={invite.name} onChange={(e) => setInvite({ ...invite, name: e.target.value })} maxLength={120} />
          </label>
          <div className="dlg-field">
            {/* Label by id, not by wrapping: a wrapped <select> gets its option texts added to its accessible name. */}
            <label htmlFor="invite-role">Role</label>
            <select id="invite-role" value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value as Role })}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          </div>
          {extrasFor(invite.role).length > 0 && (
            <fieldset className="dlg-field plain">
              <legend>Also works as</legend>
              {extrasFor(invite.role).map((r) => (
                <label key={r} className="check-row">
                  <input
                    type="checkbox"
                    checked={invite.extraRoles.includes(r)}
                    onChange={(e) => setInvite({ ...invite, extraRoles: withExtra(invite.extraRoles, r, e.target.checked) })}
                  />
                  {ROLE_LABEL[r]}
                </label>
              ))}
            </fieldset>
          )}
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={() => setInviting(false)}>
              Cancel
            </button>
            <button className="btn primary" type="submit">
              Send invite
            </button>
          </div>
        </form>
      </Sheet>

      <Sheet open={granting !== null} title={granting ? label(granting) : ""} sub="Extra roles and permissions on top of their main role." onClose={() => setGranting(null)}>
        {granting && <AccessEditor person={people?.find((x) => x.id === granting.id) ?? granting} isMe={granting.id === me.user.id} run={run} />}
      </Sheet>

      <Sheet
        open={deactivating !== null}
        title={`Deactivate ${deactivating ? label(deactivating) : ""}?`}
        sub="They're signed out everywhere and can't sign in until you reactivate them. Their records stay."
        onClose={() => setDeactivating(null)}
      >
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDeactivating(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            type="button"
            onClick={() => {
              const target = deactivating!;
              setDeactivating(null);
              void run(() => api("PATCH", `/api/users/${target.id}`, { active: false }));
            }}
          >
            Deactivate {deactivating ? label(deactivating) : ""}
          </button>
        </div>
      </Sheet>

      <Sheet
        open={resetting !== null}
        title={`Reset passkeys for ${resetting ? label(resetting) : ""}?`}
        sub="For a lost or replaced device. All their passkeys are removed and they're signed out everywhere. They sign in once with an emailed link and add a new passkey. They're emailed about it."
        onClose={() => setResetting(null)}
      >
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setResetting(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            type="button"
            onClick={() => {
              const target = resetting!;
              setResetting(null);
              void run(() => api("POST", `/api/users/${target.id}/reset-passkeys`));
            }}
          >
            Reset passkeys
          </button>
        </div>
      </Sheet>
    </div>
  );
}

/** Extra roles, then permissions, for one person. Each switch saves on its own. */
function AccessEditor({ person, isMe, run }: { person: Person; isMe: boolean; run: (action: () => Promise<unknown>) => Promise<void> }) {
  const extras = extrasFor(person.role);
  const patch = (body: Record<string, unknown>) => void run(() => api("PATCH", `/api/users/${person.id}`, body));
  return (
    <>
      <p className="section-title">Also works as</p>
      {person.role === "admin" ? (
        <p className="muted">An Admin can already do everything.</p>
      ) : (
        <div className="list">
          {extras.map((role) => (
            <div className="item" key={role}>
              <span className="grow">
                <b>{ROLE_LABEL[role]}</b>
                <span>{ROLE_HELP[role]}</span>
              </span>
              <input
                type="checkbox"
                className="switch"
                aria-label={`Also ${ROLE_LABEL[role]}`}
                checked={person.extraRoles.includes(role)}
                // Your own roles are changed by another Admin; the server refuses it too.
                disabled={isMe}
                onChange={(e) => patch({ extraRoles: withExtra(person.extraRoles, role, e.target.checked) })}
              />
            </div>
          ))}
        </div>
      )}
      {isMe && person.role !== "admin" && <p className="muted">Another Admin changes your own roles.</p>}
      <p className="section-title">Permissions</p>
      <div className="list">
        {PERMISSIONS.map((perm) => (
          <div className="item" key={perm.key}>
            <span className="grow">
              <b>{perm.label}</b>
              <span>{perm.help}</span>
            </span>
            <input
              type="checkbox"
              className="switch"
              aria-label={perm.label}
              checked={person[perm.key] === 1}
              onChange={(e) => patch({ [perm.key]: e.target.checked })}
            />
          </div>
        ))}
      </div>
    </>
  );
}
