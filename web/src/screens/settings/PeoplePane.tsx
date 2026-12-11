import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { dueDay } from "../../lib/format";
import { avatarStyle } from "../../lib/avatar";
import { initials } from "../../lib/initials";
import { signInMark } from "../../lib/sign-in-mark";
import { domainOutsideWorkspace, useWorkspaceDomain } from "../../lib/workspace-domain";
import { EXTRA_ROLES, type ExtraRole, type Me, ROLE_LABEL, type Role } from "../../lib/types";
import { ConfirmSheet, PaneHead, type PaneRun, PrimaryAdd, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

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
  /** Before their first sign-in, when their last unused invite link runs out; null once every link has. */
  inviteLinkUntil: string | null;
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
  {
    key: "canApproveInvoices",
    label: "Can approve invoices",
    help: "Approves invoices before they're sent, when approval is on.",
    summary: "approves invoices",
  },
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
const withExtra = (extras: readonly ExtraRole[], role: ExtraRole, on: boolean): ExtraRole[] =>
  EXTRA_ROLES.filter((r) => (r === role ? on : extras.includes(r)));
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const personLabel = (p: Person) => p.name || p.email;

/** The row's pill: "Approves invoices, applies seal", "Invited, not signed in yet", "Invite expired", or nothing (M:1825). */
export function personPill(p: Person): string {
  if (!p.active) return "Deactivated";
  if (!p.hasSignedIn) return p.inviteLinkUntil ? "Invited, not signed in yet" : "Invite expired";
  const held = PERMISSIONS.filter((perm) => p[perm.key] === 1).map((perm) => perm.summary);
  return held.length ? capitalised(held.join(", ")) : "";
}

/**
 * Escape closes a hovered tooltip even when focus is elsewhere (WCAG 1.4.13). The document listener lives only while the
 * pointer is over the icon; leaving the icon removes it and lets the tooltip show again on the next hover.
 */
function hushOnEscapeWhileHovered(mark: HTMLElement) {
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && mark.classList.add("hushed");
  document.addEventListener("keydown", onKey);
  mark.addEventListener(
    "mouseleave",
    () => {
      document.removeEventListener("keydown", onKey);
      mark.classList.remove("hushed");
    },
    { once: true },
  );
}

function signInNote(p: Person): string {
  if (p.passkeys === 0) return "Signs in with an email link";
  return p.passkeys === 1 ? "Signs in with 1 passkey" : `Signs in with ${p.passkeys} passkeys`;
}

export type PeopleTab = "people" | "roles";

/**
 * Settings › People (Admin). People: one row per person (avatar, name and email, a pill with what they may
 * approve, the role picker, Edit and Delete); everything else about a person sits in the sheet Edit opens. Roles: what each
 * role can do. Visibility and the passkey rules moved to General and Security (settings-regroup mock).
 */
export function PeoplePane({ me, tab }: { me: Me; tab: PeopleTab }) {
  const [team, setTeam] = useState<Person[] | null>(null);
  const [inviting, setInviting] = useState(false);
  const [openPersonId, setOpenPersonId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const workspaceDomain = useWorkspaceDomain();

  const load = useCallback(async () => {
    setTeam((await api<{ users: Person[] }>("GET", "/api/users")).users);
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  // Invite person is the page's action on both tabs (R:722, 820; A:1823). The page is Admin-only (Settings.tsx),
  // and only Admins may invite, so whoever sees either tab may use it.
  const inviteAction = <PrimaryAdd label="Invite person" onClick={() => setInviting(true)} />;
  const inviteSheet = <InviteSheet open={inviting} onClose={() => setInviting(false)} onInvite={(invite) => run(() => api("POST", "/api/users", invite))} />;

  if (tab === "roles") {
    return (
      <div className="pane">
        <PaneHead>{inviteAction}</PaneHead>
        {errorNote}
        <SectionTitle>What each role can do</SectionTitle>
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
        {inviteSheet}
      </div>
    );
  }

  const openPerson = team?.find((p) => p.id === openPersonId) ?? null;
  const patchPerson = (id: string, body: Record<string, unknown>) => run(() => api("PATCH", `/api/users/${id}`, body));

  return (
    <div className="pane">
      <PaneHead>{inviteAction}</PaneHead>
      <p>Only people on this list can sign in. Roles set what they can do; permissions add approvals and the seal to any role.</p>
      {errorNote}
      {team && (
        <div className="list">
          {team.map((p) => (
            <PersonRow
              key={p.id}
              person={p}
              isMe={p.id === me.user.id}
              externalTo={domainOutsideWorkspace(p.email, workspaceDomain) ? workspaceDomain : null}
              onEdit={() => setOpenPersonId(p.id)}
              onDelete={() => setDeletingId(p.id)}
              onRole={(role) => void patchPerson(p.id, { role })}
            />
          ))}
        </div>
      )}

      {inviteSheet}
      <PersonSheet person={openPerson} isMe={openPerson?.id === me.user.id} onClose={() => setOpenPersonId(null)} patch={patchPerson} run={run} />
      {team && (
        <DeletePersonSheet
          person={team.find((p) => p.id === deletingId) ?? null}
          recipients={recipientsFor(team, deletingId, me.user.id)}
          onClose={() => setDeletingId(null)}
          onDelete={(id, recipientId) => run(() => api("DELETE", `/api/users/${id}`, { recipientId }))}
        />
      )}
    </div>
  );
}

/**
 * Edit and Delete sit at the row's end, as on Business profiles. Your own row has no Delete: another Admin does it.
 * `externalTo` is the workspace domain when this person's address is outside it, for the External pill.
 */
function PersonRow({
  person,
  isMe,
  externalTo,
  onEdit,
  onDelete,
  onRole,
}: {
  person: Person;
  isMe: boolean;
  externalTo: string | null;
  onEdit: () => void;
  onDelete: () => void;
  onRole: (role: Role) => void;
}) {
  const pill = personPill(person);
  const label = personLabel(person);
  const mark = signInMark(person);
  return (
    <div className="item">
      <span className="avatar lg" style={avatarStyle(person.id)}>
        {initials(person.name, person.email)}
      </span>
      <span className="grow">
        <span className="name-line">
          <b>
            {label}
            {isMe ? " (you)" : ""}
          </b>
          {mark && (
            // Focusable so keyboard users get the same tooltip as a hover; the label is what screen readers read.
            <span
              className={`sign-in-mark ${mark.icon}`}
              role="img"
              tabIndex={0}
              aria-label={mark.tip}
              data-tip={mark.tip}
              onKeyDown={(e) => e.key === "Escape" && e.currentTarget.classList.add("hushed")}
              onMouseEnter={(e) => hushOnEscapeWhileHovered(e.currentTarget)}
              onBlur={(e) => e.currentTarget.classList.remove("hushed")}
            >
              <Icon name={mark.icon} />
            </span>
          )}
          {externalTo && (
            <span className="pill" title={`Not on ${externalTo}`}>
              External
            </span>
          )}
        </span>
        <span>{person.email}</span>
      </span>
      {pill && <span className="pill hide-m">{pill}</span>}
      {/* Your own role is changed by another Admin; the server refuses it too. */}
      <select className="inline" aria-label={`Role for ${label}`} value={person.role} disabled={isMe} onChange={(e) => onRole(e.target.value as Role)}>
        {ROLES.map((r) => (
          <option key={r} value={r}>
            {ROLE_LABEL[r]}
          </option>
        ))}
      </select>
      <button className="btn quiet icon" type="button" aria-label={`Edit ${label}`} title="Edit" onClick={onEdit}>
        <Icon name="pencil" />
      </button>
      {isMe ? (
        <span className="btn quiet icon placeholder" aria-hidden="true" />
      ) : (
        <button className="btn quiet icon del" type="button" aria-label={`Delete ${label}`} title="Delete" onClick={onDelete}>
          <Icon name="trash" />
        </button>
      )}
    </div>
  );
}

/** Who can take over a deleted person's records: anyone active who works deals, other people first, then you. */
function recipientsFor(team: Person[], deletingId: string | null, myId: string): Person[] {
  const eligible = team.filter((p) => p.id !== deletingId && p.active === 1 && worksDeals(p));
  return [...eligible.filter((p) => p.id !== myId), ...eligible.filter((p) => p.id === myId)];
}
const worksDeals = (p: Person) => [p.role, ...p.extraRoles].some((r) => r === "admin" || r === "manager" || r === "sales");

interface HoldingsView {
  total: number;
  summary: string;
}

/**
 * Delete confirmation (people-actions mock, frame 3). Someone who never signed in is removed; someone who has is
 * taken off the list with their name kept on history. When they own live work, one person takes all of it.
 */
function DeletePersonSheet({
  person,
  recipients,
  onClose,
  onDelete,
}: {
  person: Person | null;
  recipients: Person[];
  onClose: () => void;
  onDelete: (id: string, recipientId: string | null) => Promise<boolean>;
}) {
  const [holdings, setHoldings] = useState<HoldingsView | null>(null);
  const [recipientId, setRecipientId] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const personId = person?.id;
  useEffect(() => {
    setHoldings(null);
    setRecipientId("");
    setLoadFailed(false);
    if (!personId) return;
    let current = true;
    api<HoldingsView>("GET", `/api/users/${personId}/holdings`).then(
      (h) => current && setHoldings(h),
      () => current && setLoadFailed(true),
    );
    return () => {
      current = false;
    };
  }, [personId]);
  if (!person) return null;
  const label = personLabel(person);
  const chosen = recipientId || recipients[0]?.id || "";
  const sub = person.hasSignedIn
    ? "They're signed out and can't sign in again. Their name stays on past notes, invoices and the audit log."
    : "Their invite stops working. They never signed in, so nothing else changes.";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!person || !holdings) return;
    if (await onDelete(person.id, holdings.total > 0 ? chosen : null)) onClose();
  }

  return (
    <Sheet open title={`Delete ${label}?`} sub={sub} onClose={onClose}>
      <form onSubmit={submit}>
        {holdings && holdings.total > 0 && (
          <>
            <div className="dlg-field">
              <label htmlFor="delete-recipient">Give their records to</label>
              <select id="delete-recipient" value={chosen} onChange={(e) => setRecipientId(e.target.value)}>
                {recipients.map((r) => (
                  <option key={r.id} value={r.id}>
                    {personLabel(r)}
                  </option>
                ))}
              </select>
            </div>
            <p className="muted" style={{ margin: "0 0 14px" }}>
              {capitalised(holdings.summary)}.
            </p>
          </>
        )}
        {loadFailed && (
          <p className="err" role="alert">
            Couldn't load what they own. Close this and try again.
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" type="submit" disabled={!holdings}>
            Delete {label}
          </button>
        </div>
      </form>
    </Sheet>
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
  const workspaceDomain = useWorkspaceDomain();
  // A warning, never a block: a contractor or partner on another domain can be invited on purpose.
  const outsideDomain = domainOutsideWorkspace(invite.email, workspaceDomain);

  function submit(event: FormEvent) {
    event.preventDefault();
    onClose();
    void onInvite({ ...invite, extraRoles: invite.extraRoles.filter((r) => extrasFor(invite.role).includes(r)) });
    setInvite(EMPTY_INVITE);
  }

  return (
    <Sheet open={open} title="Invite person" sub="They get an email with a sign-in link that works once, for 3 days." onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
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
        </div>
        {outsideDomain && workspaceDomain && (
          <div className="dlg-warn" role="status">
            <Icon name="alert" />
            <div>
              <b>{outsideDomain}</b> isn't your workspace's domain, {workspaceDomain}. They'll see everything their role allows: check the address before
              you send.
            </div>
          </div>
        )}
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
  run: PaneRun;
}) {
  const [confirming, setConfirming] = useState<"deactivate" | "reset" | null>(null);
  // Resend invite, per person: whose request is in flight, and where the new link went. The row says "Sent" while
  // this sheet stays open; closing it clears that. A reply that lands after the sheet closed or moved to someone
  // else is dropped, so it can't mark another person's row as sent.
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [resent, setResent] = useState<{ id: string; email: string } | null>(null);
  const openId = useRef<string | null>(null);
  openId.current = person?.id ?? null;
  if (!person) return null;
  const label = personLabel(person);
  const close = () => {
    setResent(null);
    onClose();
  };
  const resend = async (id: string) => {
    setResendingId(id);
    await run(async () => {
      const { sentTo } = await api<{ sentTo: string }>("POST", `/api/users/${id}/resend-invite`);
      if (openId.current === id) setResent({ id, email: sentTo });
    });
    // Another person's resend may have started meanwhile; leave theirs in flight.
    setResendingId((current) => (current === id ? null : current));
  };

  return (
    <>
      {/* The confirm sheets open on top of this one (native dialogs stack), so it stays open behind them. */}
      <Sheet open title={label} sub={`${person.email}. ${signInNote(person)}.`} onClose={close}>
        <AccessEditor person={person} isMe={isMe} patch={(body) => void patch(person.id, body)} />
        {!isMe && (
          <>
            <p className="section-title" style={{ marginTop: 16 }}>
              Access
            </p>
            <div className="list">
              {person.active === 1 && !person.hasSignedIn && (
                <ResendInviteRow
                  person={person}
                  sentTo={resent?.id === person.id ? resent.email : null}
                  busy={resendingId === person.id}
                  onResend={() => void resend(person.id)}
                />
              )}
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

/**
 * Resend invite (mock resend-invite): a new link that works once, for 3 days. The button is off while the request
 * runs and, once sent, for as long as the sheet is open, so a second press can't send a second email by accident.
 */
function ResendInviteRow({ person, sentTo, busy, onResend }: { person: Person; sentTo: string | null; busy: boolean; onResend: () => void }) {
  const status = person.inviteLinkUntil ? `Their invite link works until ${dueDay(person.inviteLinkUntil)}.` : "Their invite link has expired.";
  return (
    <div className="item">
      <span className="grow">
        <b>Resend invite</b>
        <span role="status">{sentTo ? `Sent to ${sentTo}. The link works once, for 3 days.` : `${status} Sends a new one that works once, for 3 days.`}</span>
      </span>
      <button className="btn quiet" type="button" disabled={busy || sentTo !== null} onClick={onResend}>
        {sentTo ? "Sent" : "Resend invite"}
      </button>
    </div>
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
            <input
              type="checkbox"
              className="switch"
              aria-label={perm.label}
              checked={person[perm.key] === 1}
              onChange={(e) => patch({ [perm.key]: e.target.checked })}
            />
          </label>
        ))}
      </div>
    </>
  );
}
