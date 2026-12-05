import { type FormEvent, useCallback, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { avatarStyle } from "../../lib/avatar";
import { initials } from "../../lib/initials";
import { EXTRA_ROLES, type ExtraRole, type Me, ROLE_LABEL, type Role } from "../../lib/types";
import { ConfirmSheet, PaneHead, PrimaryAdd, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

export interface Person {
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
  /** False until their first sign-in: the row says "Invited, not signed in yet". */
  hasSignedIn: boolean;
}

interface Visibility {
  ownRecordsOnly: boolean;
  relatedRecordsOfOthers: "hidden" | "visible";
}

interface SignInRules {
  requirePasskeyAdmins: boolean;
  requirePasskeyEveryone: boolean;
  withoutPasskey: { admins: number; everyone: number };
}

const ROLES: Role[] = ["admin", "manager", "sales", "accounts", "viewer"];
/** Role descriptions as the mock words them (M:1815-1821). */
const ROLE_HELP: Record<Role, string> = {
  admin: "Everything, including people, settings, business profile and the audit log.",
  manager: "Everything Sales can do, plus sees all records and reassigns owners. Can approve when allowed.",
  sales: "Works leads, deals, documents and invoices.",
  accounts: "Invoices, payments, credit notes, bank accounts, tax rates and templates. Reads CRM records.",
  viewer: "Reads everything, changes nothing.",
};

type PermissionKey = "canApproveInvoices" | "canApproveDocuments" | "canApplySeal";
/** Granted on top of any role. `summary` is how the row's pill words it. */
const PERMISSIONS: { key: PermissionKey; label: string; help: string; summary: string }[] = [
  { key: "canApproveInvoices", label: "Can approve invoices", help: "Approves invoices before they're sent, when approval is on.", summary: "approves invoices" },
  { key: "canApproveDocuments", label: "Can approve documents", help: "Approves documents in a signing route.", summary: "approves documents" },
  {
    key: "canApplySeal",
    label: "Can apply company seal",
    help: "Puts the company seal on invoices and countersigned documents. Every use is in the audit log.",
    summary: "applies seal",
  },
];

/** The extra roles offered next to a main role: Admin already does everything, so it gets none. */
const extrasFor = (main: Role): ExtraRole[] => (main === "admin" ? [] : EXTRA_ROLES.filter((r) => r !== main));
const withExtra = (extras: readonly ExtraRole[], role: ExtraRole, on: boolean): ExtraRole[] => EXTRA_ROLES.filter((r) => (r === role ? on : extras.includes(r)));
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const personLabel = (p: Person) => p.name || p.email;

/** The row's pill: "Approves invoices, applies seal", "Invited, not signed in yet", or nothing (M:1825). */
export function personPill(p: Person): string {
  if (!p.active) return "Deactivated";
  if (!p.hasSignedIn) return "Invited, not signed in yet";
  const held = PERMISSIONS.filter((perm) => p[perm.key] === 1).map((perm) => perm.summary);
  return held.length ? capitalised(held.join(", ")) : "";
}

function signInNote(p: Person): string {
  if (p.passkeys === 0) return "Signs in with an email link";
  return p.passkeys === 1 ? "Signs in with 1 passkey" : `Signs in with ${p.passkeys} passkeys`;
}

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);
/** "3 people have no passkey yet…" under a switch that's on, so the Admin knows who will be asked. */
function waitingNote(on: boolean, count: number): string {
  if (!on || count === 0) return "";
  return ` ${people(count)} ${count === 1 ? "has" : "have"} no passkey yet and will be asked to add one before they can continue.`;
}

/**
 * Admin. The mock's People: one row per person (avatar, name and email, a pill with what they may approve,
 * the role picker); everything else about a person sits in the sheet a row opens. Below: what each role does,
 * the "Sales see only records they own" switch, and (app-only, from Security) who must sign in with a passkey.
 */
export function PeoplePane({ me }: { me: Me }) {
  const [team, setTeam] = useState<Person[] | null>(null);
  const [visibility, setVisibility] = useState<Visibility | null>(null);
  const [signIn, setSignIn] = useState<SignInRules | null>(null);
  const [inviting, setInviting] = useState(false);
  const [openPersonId, setOpenPersonId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [u, g, s] = await Promise.all([
      api<{ users: Person[] }>("GET", "/api/users"),
      api<Visibility>("GET", "/api/settings/general"),
      api<SignInRules>("GET", "/api/settings/sign-in"),
    ]);
    setTeam(u.users);
    setVisibility({ ownRecordsOnly: g.ownRecordsOnly, relatedRecordsOfOthers: g.relatedRecordsOfOthers });
    setSignIn(s);
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  if (!team || !visibility || !signIn) return <div className="pane">{errorNote}</div>;

  const openPerson = team.find((p) => p.id === openPersonId) ?? null;
  const patchPerson = (id: string, body: Record<string, unknown>) => run(() => api("PATCH", `/api/users/${id}`, body));
  const putVisibility = (patch: Partial<Visibility>) => void run(() => api("PUT", "/api/settings/general", patch));
  const putSignIn = (patch: Partial<Pick<SignInRules, "requirePasskeyAdmins" | "requirePasskeyEveryone">>) => void run(() => api("PUT", "/api/settings/sign-in", patch));

  return (
    <div className="pane">
      <PaneHead title="People">
        <PrimaryAdd label="Invite person" onClick={() => setInviting(true)} />
      </PaneHead>
      <p>Only people on this list can sign in. Roles set what they can do; permissions add approvals and the seal to any role.</p>
      {errorNote}
      <div className="list">
        {team.map((p) => (
          <PersonRow key={p.id} person={p} isMe={p.id === me.user.id} onOpen={() => setOpenPersonId(p.id)} onRole={(role) => void patchPerson(p.id, { role })} />
        ))}
      </div>

      <p className="section-title" style={{ marginTop: 22 }}>
        What each role can do
      </p>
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

      <div className="list gap" style={{ marginTop: 22 }}>
        <label className="item">
          <span className="grow">
            <b>Sales see only records they own</b>
            <span>Off: everyone with access sees all leads and deals. Managers always see everything.</span>
          </span>
          <input
            type="checkbox"
            className="switch"
            checked={visibility.ownRecordsOnly}
            aria-label="Sales see only records they own"
            onChange={(e) => putVisibility({ ownRecordsOnly: e.target.checked })}
          />
        </label>
        {/* App-only: when it's on, whether a rep's own pages show other reps' linked records. */}
        {visibility.ownRecordsOnly && (
          <div className="item">
            <span className="grow">
              <b>Other reps' records on a rep's own pages</b>
              <span>Hidden leaves them out. Visible shows them, but the rep still can't open or change them.</span>
            </span>
            <select
              className="inline"
              aria-label="Other reps' records on a rep's own pages"
              value={visibility.relatedRecordsOfOthers}
              onChange={(e) => putVisibility({ relatedRecordsOfOthers: e.target.value as Visibility["relatedRecordsOfOthers"] })}
            >
              <option value="hidden">Hidden</option>
              <option value="visible">Visible</option>
            </select>
          </div>
        )}
      </div>

      {/* App-only (from Security): the mock has no passkey policy. */}
      <SectionTitle>Signing in</SectionTitle>
      <div className="list">
        <label className="item">
          <span className="grow">
            <b>Require a passkey for Admins</b>
            <span>
              Admins sign in with a passkey only, never an emailed link, so a hijacked mailbox can't take over the workspace.
              {signIn.requirePasskeyEveryone ? " On while a passkey is required for everyone." : ""}
              {waitingNote(signIn.requirePasskeyAdmins && !signIn.requirePasskeyEveryone, signIn.withoutPasskey.admins)}
            </span>
          </span>
          <input
            type="checkbox"
            className="switch"
            checked={signIn.requirePasskeyAdmins}
            disabled={signIn.requirePasskeyEveryone}
            aria-label="Require a passkey for Admins"
            onChange={(e) => putSignIn({ requirePasskeyAdmins: e.target.checked })}
          />
        </label>
        <label className="item">
          <span className="grow">
            <b>Require a passkey for everyone</b>
            <span>
              Someone without one yet, such as a new invitee, signs in once by link and adds one. If someone loses their device, reset their passkeys from
              their row.
              {waitingNote(signIn.requirePasskeyEveryone, signIn.withoutPasskey.everyone)}
            </span>
          </span>
          <input
            type="checkbox"
            className="switch"
            checked={signIn.requirePasskeyEveryone}
            aria-label="Require a passkey for everyone"
            onChange={(e) => putSignIn({ requirePasskeyEveryone: e.target.checked })}
          />
        </label>
      </div>

      <InviteSheet open={inviting} onClose={() => setInviting(false)} onInvite={(invite) => run(() => api("POST", "/api/users", invite))} />
      <PersonSheet person={openPerson} isMe={openPerson?.id === me.user.id} onClose={() => setOpenPersonId(null)} patch={patchPerson} run={run} />
    </div>
  );
}

/** Opening a row is a button over its name, so the role picker beside it stays its own control. */
function PersonRow({ person, isMe, onOpen, onRole }: { person: Person; isMe: boolean; onOpen: () => void; onRole: (role: Role) => void }) {
  const pill = personPill(person);
  return (
    <div className="item">
      <span className="avatar lg" style={avatarStyle(person.id)}>
        {initials(person.name, person.email)}
      </span>
      <button className="grow row-open" type="button" onClick={onOpen} aria-label={`Open ${personLabel(person)}`}>
        <b>
          {personLabel(person)}
          {isMe ? " (you)" : ""}
        </b>
        <span>{person.email}</span>
      </button>
      {pill && <span className="pill hide-m">{pill}</span>}
      {/* Your own role is changed by another Admin; the server refuses it too. */}
      <select className="inline" aria-label={`Role for ${personLabel(person)}`} value={person.role} disabled={isMe} onChange={(e) => onRole(e.target.value as Role)}>
        {ROLES.map((r) => (
          <option key={r} value={r}>
            {ROLE_LABEL[r]}
          </option>
        ))}
      </select>
    </div>
  );
}

interface InviteForm {
  email: string;
  name: string;
  role: Role;
  extraRoles: ExtraRole[];
}
const EMPTY_INVITE: InviteForm = { email: "", name: "", role: "sales", extraRoles: [] };

function InviteSheet({ open, onClose, onInvite }: { open: boolean; onClose: () => void; onInvite: (invite: InviteForm) => Promise<boolean> }) {
  const [invite, setInvite] = useState<InviteForm>(EMPTY_INVITE);

  function submit(event: FormEvent) {
    event.preventDefault();
    onClose();
    void onInvite({ ...invite, extraRoles: invite.extraRoles.filter((r) => extrasFor(invite.role).includes(r)) });
    setInvite(EMPTY_INVITE);
  }

  return (
    <Sheet open={open} title="Invite person" sub="They get an email with a sign-in link that works once, for 3 days." onClose={onClose}>
      <form onSubmit={submit}>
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
                <input type="checkbox" checked={invite.extraRoles.includes(r)} onChange={(e) => setInvite({ ...invite, extraRoles: withExtra(invite.extraRoles, r, e.target.checked) })} />
                {ROLE_LABEL[r]}
              </label>
            ))}
          </fieldset>
        )}
        <SheetActions submitLabel="Send invite" onCancel={onClose} />
      </form>
    </Sheet>
  );
}

/** Everything about one person that isn't their main role: extra roles, permissions, passkeys, access. */
function PersonSheet({
  person,
  isMe,
  onClose,
  patch,
  run,
}: {
  person: Person | null;
  isMe: boolean;
  onClose: () => void;
  patch: (id: string, body: Record<string, unknown>) => Promise<boolean>;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState<"deactivate" | "reset" | null>(null);
  if (!person) return null;
  const label = personLabel(person);

  return (
    <>
      {/* The confirm sheets open on top of this one (native dialogs stack), so it stays open behind them. */}
      <Sheet open title={label} sub={`${person.email}. ${signInNote(person)}.`} onClose={onClose}>
        <AccessEditor person={person} isMe={isMe} patch={(body) => void patch(person.id, body)} />
        {!isMe && (
          <>
            <p className="section-title" style={{ marginTop: 16 }}>
              Access
            </p>
            <div className="list">
              {person.active === 1 && person.passkeys > 0 && (
                <div className="item">
                  <span className="grow">
                    <b>Reset passkeys</b>
                    <span>For a lost or replaced device. They sign in once by email link and add a new one.</span>
                  </span>
                  <button className="btn quiet" type="button" onClick={() => setConfirming("reset")}>
                    Reset passkeys
                  </button>
                </div>
              )}
              <div className="item">
                <span className="grow">
                  <b>{person.active ? "Deactivate" : "Deactivated"}</b>
                  <span>{person.active ? "Signs them out everywhere. Their records stay." : "They can't sign in until you reactivate them."}</span>
                </span>
                {person.active ? (
                  <button className="btn quiet" type="button" onClick={() => setConfirming("deactivate")}>
                    Deactivate
                  </button>
                ) : (
                  <button className="btn quiet" type="button" onClick={() => void patch(person.id, { active: true })}>
                    Reactivate
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </Sheet>
      <ConfirmSheet
        open={confirming === "deactivate"}
        title={`Deactivate ${label}?`}
        sub="They're signed out everywhere and can't sign in until you reactivate them. Their records stay."
        confirmLabel={`Deactivate ${label}`}
        onClose={() => setConfirming(null)}
        onConfirm={() => void patch(person.id, { active: false })}
      />
      <ConfirmSheet
        open={confirming === "reset"}
        title={`Reset passkeys for ${label}?`}
        sub="All their passkeys are removed and they're signed out everywhere. They sign in once with an emailed link and add a new passkey. They're emailed about it."
        confirmLabel="Reset passkeys"
        onClose={() => setConfirming(null)}
        onConfirm={() => void run(() => api("POST", `/api/users/${person.id}/reset-passkeys`))}
      />
    </>
  );
}

/** Extra roles, then permissions, for one person. Each switch saves on its own. */
function AccessEditor({ person, isMe, patch }: { person: Person; isMe: boolean; patch: (body: Record<string, unknown>) => void }) {
  const extras = extrasFor(person.role);
  return (
    <>
      <p className="section-title">Also works as</p>
      {person.role === "admin" ? (
        <p className="muted" style={{ margin: "0 0 14px" }}>
          An Admin can already do everything.
        </p>
      ) : (
        <div className="list">
          {extras.map((role) => (
            <label className="item" key={role}>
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
            </label>
          ))}
        </div>
      )}
      {isMe && person.role !== "admin" && <p className="muted">Another Admin changes your own roles.</p>}
      <p className="section-title" style={{ marginTop: 16 }}>
        Permissions
      </p>
      <div className="list">
        {PERMISSIONS.map((perm) => (
          <label className="item" key={perm.key}>
            <span className="grow">
              <b>{perm.label}</b>
              <span>{perm.help}</span>
            </span>
            <input type="checkbox" className="switch" aria-label={perm.label} checked={person[perm.key] === 1} onChange={(e) => patch({ [perm.key]: e.target.checked })} />
          </label>
        ))}
      </div>
    </>
  );
}
