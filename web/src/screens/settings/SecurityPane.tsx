import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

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

/** Matches DEFAULT_IDLE_MINUTES / DEFAULT_MAX_HOURS in src/auth/session-limits.ts. */
const DEFAULT_IDLE = 15;
const DEFAULT_MAX = 24;
/** NIST SP 800-63B-4 at AAL2: no more than 1 hour idle, sign in again at least every 24 hours. */
const AAL2_IDLE = 60;
const AAL2_MAX = 24;

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** "3 people have no passkey yet…" under a switch that's on, so the Admin knows who will be asked. */
function waitingNote(on: boolean, count: number): string {
  if (!on || count === 0) return "";
  return ` ${people(count)} ${count === 1 ? "has" : "have"} no passkey yet and will be asked to add one before they can continue.`;
}

function minutesLabel(n: number): string {
  return n < 60 ? `${n} minutes` : n === 60 ? "1 hour" : `${n / 60} hours`;
}

function hoursLabel(n: number): string {
  return n < 48 ? `${n} hours` : `${n / 24} days`;
}

/** Admin: who must use a passkey, and how long a session lasts. */
export function SecurityPane() {
  const [signIn, setSignIn] = useState<SignInRules | null>(null);
  const [limits, setLimits] = useState<SessionLimits | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    api<SignInRules>("GET", "/api/settings/sign-in").then(setSignIn, (e) => setError(errorMessage(e)));
    api<SessionLimits>("GET", "/api/settings/session-limits").then(setLimits, (e) => setError(errorMessage(e)));
  }, []);

  async function save(change: () => Promise<void>) {
    setError("");
    setStatus("");
    try {
      await change();
      setStatus("Saved.");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const putSignIn = (patch: Partial<Pick<SignInRules, "requirePasskeyAdmins" | "requirePasskeyEveryone">>) =>
    save(async () => setSignIn(await api<SignInRules>("PUT", "/api/settings/sign-in", patch)));

  const putLimits = (patch: Partial<Pick<SessionLimits, "idleMinutes" | "maxHours">>) =>
    save(async () => setLimits(await api<SessionLimits>("PUT", "/api/settings/session-limits", patch)));

  const pastAal2 = limits !== null && (limits.idleMinutes > AAL2_IDLE || limits.maxHours > AAL2_MAX);

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Security</h3>
      </div>

      {signIn && (
        <>
          <p className="section-title">Signing in</p>
          <div className="list">
            <div className="item">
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
                onChange={(e) => void putSignIn({ requirePasskeyAdmins: e.target.checked })}
              />
            </div>
            <div className="item">
              <span className="grow">
                <b>Require a passkey for everyone</b>
                <span>
                  Everyone signs in with a passkey only. Someone without one yet, such as a new invitee, signs in once by link and adds one. If someone
                  loses their device, reset their passkeys in People.
                  {waitingNote(signIn.requirePasskeyEveryone, signIn.withoutPasskey.everyone)}
                </span>
              </span>
              <input
                type="checkbox"
                className="switch"
                checked={signIn.requirePasskeyEveryone}
                aria-label="Require a passkey for everyone"
                onChange={(e) => void putSignIn({ requirePasskeyEveryone: e.target.checked })}
              />
            </div>
          </div>
        </>
      )}

      {limits && (
        <>
          <p className="section-title">Session limits</p>
          <div className="list">
            <div className="item">
              <span className="grow">
                <b>Sign out after no use for</b>
                <span>Counts from the last thing someone did in the app. A shorter limit applies to everyone at once.</span>
              </span>
              <select aria-label="Sign out after no use for" value={limits.idleMinutes} onChange={(e) => void putLimits({ idleMinutes: Number(e.target.value) })}>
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
                aria-label="Sign out in any case after"
                value={limits.maxHours}
                onChange={(e) => void putLimits({ maxHours: Number(e.target.value) })}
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

          {pastAal2 && (
            <div className="notice" role="note" style={{ marginTop: 14 }}>
              <span>
                These limits are longer than NIST recommends for business apps that hold personal data (AAL2: at most 1 hour without use, 24 hours in
                all). That is your call and your risk.
              </span>
            </div>
          )}

          <section className="box explainer" aria-labelledby="limits-why">
            <h4 id="limits-why">Where the defaults come from</h4>
            <dl>
              <dt>15 minutes without use</dt>
              <dd>
                NIST SP 800-63B-4, the US digital identity guideline, recommends this at its highest assurance level (AAL3). PCI DSS 4.0 requires it for
                people who can reach card data (requirement 8.2.8, with narrow exceptions such as point-of-sale terminals).
              </dd>
              <dt>24 hours in any case</dt>
              <dd>
                NIST's recommendation at AAL2, the level most business apps that hold personal data aim for. Lite CRM pairs it with the stricter idle limit.
              </dd>
              <dt>12 hours in any case</dt>
              <dd>NIST's requirement at AAL3. Choose it with 15 minutes if the workspace holds health, financial or other sensitive records.</dd>
            </dl>
            <p>Short limits cost little here: signing back in with a passkey is one touch.</p>
            <p>
              Longer limits are at your own risk. An unlocked computer left unattended, or a session copied by malware, stays usable for as long as the limit
              allows. Each change is recorded in the audit log, and changing a limit asks you to have signed in recently.
            </p>
          </section>
        </>
      )}

      {error && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
      {status && (
        <p className="muted" role="status" style={{ marginTop: 14, fontSize: ".8125rem" }}>
          {status}
        </p>
      )}
    </div>
  );
}
