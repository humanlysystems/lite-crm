import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Me } from "../../lib/types";
import { type Person, personLabel } from "./PeoplePane";
import { ConfirmSheet, EmptyRow, FaintNote, PaneHead, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

// Settings › Security (Admin), per the settings-regroup mock: Signing in, Session limits, Legal and the Audit
// log. Their controls came from People (the passkey rules) and General (limits, privacy and terms) unchanged.

interface SignInRules {
  requirePasskeyAdmins: boolean;
  requirePasskeyEveryone: boolean;
  withoutPasskey: { admins: number; everyone: number };
}

interface SessionLimits {
  idleMinutes: number;
  maxHours: number;
  choices: { idleMinutes: number[]; maxHours: number[] };
}

interface Legal {
  privacy: string;
  terms: string;
}

type LegalPage = keyof Legal;

/** Matches DEFAULT_IDLE_MINUTES / DEFAULT_MAX_HOURS in src/auth/session-limits.ts. */
const DEFAULT_IDLE = 15;
const DEFAULT_MAX = 24;
/** NIST SP 800-63B-4 at AAL2: no more than 1 hour idle, sign in again at least every 24 hours. */
const AAL2_IDLE = 60;
const AAL2_MAX = 24;

const LEGAL_PAGES: { page: LegalPage; label: string }[] = [
  { page: "privacy", label: "Privacy page" },
  { page: "terms", label: "Terms page" },
];

const minutesLabel = (n: number) => (n < 60 ? `${n} minutes` : n === 60 ? "1 hour" : `${n / 60} hours`);
const hoursLabel = (n: number) => (n < 48 ? `${n} hours` : `${n / 24} days`);

const peopleCount = (n: number) => (n === 1 ? "1 person" : `${n} people`);
/** "3 people have no passkey yet…" under a switch that's on, so the Admin knows who will be asked. */
function waitingNote(on: boolean, count: number): string {
  if (!on || count === 0) return "";
  return ` ${peopleCount(count)} ${count === 1 ? "has" : "have"} no passkey yet and will be asked to add one before they can continue.`;
}

/** Security › Signing in: who must use a passkey, and resetting someone's passkeys after a lost device. */
export function SigningInTab({ me }: { me: Me }) {
  const [signIn, setSignIn] = useState<SignInRules | null>(null);
  const [team, setTeam] = useState<Person[] | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [resetting, setResetting] = useState<Person | null>(null);

  const load = useCallback(async () => {
    const [s, u] = await Promise.all([api<SignInRules>("GET", "/api/settings/sign-in"), api<{ users: Person[] }>("GET", "/api/users")]);
    setSignIn(s);
    setTeam(u.users);
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const putSignIn = (patch: Partial<Pick<SignInRules, "requirePasskeyAdmins" | "requirePasskeyEveryone">>) =>
    void run(() => api("PUT", "/api/settings/sign-in", patch));
  // The same people a row's sheet in People offers Reset passkeys for: active, with a passkey, not yourself.
  const resettable = (team ?? []).filter((p) => p.active === 1 && p.passkeys > 0 && p.id !== me.user.id);

  return (
    <div className="pane">
      <PaneHead />
      <p>People sign in with a passkey or an emailed link.</p>
      {errorNote}
      {signIn && (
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
                Someone without one yet, such as a new invitee, signs in once by link and adds one.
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
          <div className="item">
            <span className="grow">
              <b>Reset passkeys</b>
              <span>Remove a person's passkeys so they can add new ones, after a lost or replaced device.</span>
            </span>
            <button className="btn" type="button" onClick={() => setChoosing(true)}>
              Reset…
            </button>
          </div>
        </div>
      )}

      <Sheet
        open={choosing}
        title="Reset passkeys"
        sub="Whose passkeys? They sign in once with an emailed link and add a new one."
        onClose={() => setChoosing(false)}
      >
        <div className="list">
          {resettable.length === 0 && <EmptyRow>Nobody else has a passkey yet.</EmptyRow>}
          {resettable.map((p) => (
            <div className="item" key={p.id}>
              <span className="grow">
                <b>{personLabel(p)}</b>
                <span>{p.passkeys === 1 ? "1 passkey" : `${p.passkeys} passkeys`}</span>
              </span>
              <button className="btn quiet" type="button" aria-label={`Reset passkeys for ${personLabel(p)}`} onClick={() => setResetting(p)}>
                Reset
              </button>
            </div>
          ))}
        </div>
        <div className="dlg-actions" style={{ marginTop: 14 }}>
          <button className="btn primary" type="button" onClick={() => setChoosing(false)}>
            Done
          </button>
        </div>
      </Sheet>
      {/* The same request and wording as Reset passkeys in a person's sheet on People. */}
      <ConfirmSheet
        open={resetting !== null}
        title={`Reset passkeys for ${resetting ? personLabel(resetting) : ""}?`}
        sub="All their passkeys are removed and they're signed out everywhere. They sign in once with an emailed link and add a new passkey. They're emailed about it."
        confirmLabel="Reset passkeys"
        onClose={() => setResetting(null)}
        onConfirm={() => resetting && void run(() => api("POST", `/api/users/${resetting.id}/reset-passkeys`))}
      />
    </div>
  );
}

/** Security › Session limits: how long a session lasts without use, and in all. */
export function SessionLimitsTab() {
  const [limits, setLimits] = useState<SessionLimits | null>(null);

  const load = useCallback(async () => setLimits(await api<SessionLimits>("GET", "/api/settings/session-limits")), []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const pastAal2 = limits ? limits.idleMinutes > AAL2_IDLE || limits.maxHours > AAL2_MAX : false;

  return (
    <div className="pane">
      <PaneHead />
      <p>Signed-in sessions end on their own. Shorter is safer on shared computers.</p>
      {errorNote}
      {limits && (
        <>
          <div className="list gap-s">
            <div className="item">
              <span className="grow">
                <b>Sign out after no use for</b>
                <span>Counts from the last thing someone did in the app. A shorter limit applies to everyone at once.</span>
              </span>
              <select
                className="inline"
                aria-label="Sign out after no use for"
                value={limits.idleMinutes}
                onChange={(e) => void run(() => api("PUT", "/api/settings/session-limits", { idleMinutes: Number(e.target.value) }))}
              >
                {limits.choices.idleMinutes.map((n) => (
                  <option key={n} value={n}>
                    {minutesLabel(n)}
                    {n === DEFAULT_IDLE ? " (default)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="item">
              <span className="grow">
                <b>Sign out in any case after</b>
                <span>A shorter limit applies to everyone at once. A longer one applies from each person's next sign-in.</span>
              </span>
              <select
                className="inline"
                aria-label="Sign out in any case after"
                value={limits.maxHours}
                onChange={(e) => void run(() => api("PUT", "/api/settings/session-limits", { maxHours: Number(e.target.value) }))}
              >
                {limits.choices.maxHours.map((n) => (
                  <option key={n} value={n}>
                    {hoursLabel(n)}
                    {n === DEFAULT_MAX ? " (default)" : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <FaintNote>
            {pastAal2
              ? "These limits are longer than NIST recommends for business apps that hold personal data (AAL2: at most 1 hour without use, 24 hours in all). That is your call and your risk. "
              : "The defaults follow NIST SP 800-63B-4: 15 minutes without use, and signing in again every 24 hours. Signing back in with a passkey is one touch. "}
            Each change is in the audit log, and changing a limit asks you to have signed in recently.
          </FaintNote>
        </>
      )}
    </div>
  );
}

/** Security › Legal: the privacy and terms pages linked under the sign-in form. */
export function LegalTab() {
  const [legal, setLegal] = useState<Legal | null>(null);
  const [editingPage, setEditingPage] = useState<LegalPage | null>(null);

  const load = useCallback(async () => setLegal(await api<Legal>("GET", "/api/settings/legal")), []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  return (
    <div className="pane">
      <PaneHead />
      <p>Shown on the sign-in page and to people asked to sign. Leave empty to use the built-in text.</p>
      {errorNote}
      {legal && (
        <>
          <div className="list gap-s">
            {LEGAL_PAGES.map(({ page, label }) => (
              <div className="item" key={page}>
                <span className="grow">
                  <b>{label}</b>
                  <span>{legal[page].trim() ? "Your own text" : "The default text, naming your company"}</span>
                </span>
                <a className="btn quiet" href={`/${page}`} target="_blank" rel="noopener">
                  Open
                </a>
                <button className="btn quiet" type="button" aria-label={`Edit ${label.toLowerCase()}`} onClick={() => setEditingPage(page)}>
                  Edit
                </button>
              </div>
            ))}
          </div>
          <FaintNote>Linked under the sign-in form. The defaults are a starting point, not legal advice.</FaintNote>
          <LegalSheet
            page={editingPage}
            text={editingPage ? legal[editingPage] : ""}
            onClose={() => setEditingPage(null)}
            onSave={(page, text) => run(() => api("PUT", "/api/settings/legal", { ...legal, [page]: text }))}
          />
        </>
      )}
    </div>
  );
}

/** One legal page's Markdown in a sheet: the pane itself has no Save buttons, as in the mock. */
function LegalSheet({
  page,
  text,
  onClose,
  onSave,
}: {
  page: LegalPage | null;
  text: string;
  onClose: () => void;
  onSave: (page: LegalPage, text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const label = LEGAL_PAGES.find((p) => p.page === page)?.label ?? "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (page && (await onSave(page, draft))) onClose();
  }

  return (
    <Sheet
      open={page !== null}
      title={label}
      sub="Markdown: ## Heading, a blank line between paragraphs, - item for lists, **bold**, [link](https://…). Leave it empty to use the default."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <label className="dlg-field">
          Text
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={20_000} rows={14} placeholder="Empty: the default text is shown." />
        </label>
        <SheetActions submitLabel="Save page" onCancel={onClose} />
      </form>
    </Sheet>
  );
}
