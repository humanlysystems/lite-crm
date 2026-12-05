import { type FormEvent, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

interface SignInRules {
  requirePasskeyAdmins: boolean;
  requirePasskeyEveryone: boolean;
  withoutPasskey: { admins: number; everyone: number };
}

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** "3 people have no passkey yet…" under a switch that's on, so the Admin knows who will be asked. */
function waitingNote(on: boolean, count: number): string {
  if (!on || count === 0) return "";
  return ` ${people(count)} ${count === 1 ? "has" : "have"} no passkey yet and will be asked to add one before they can continue.`;
}

interface General {
  companyName: string;
  timeZone: string;
  ownRecordsOnly: boolean;
  relatedRecordsOfOthers: "hidden" | "visible";
}

/** Every IANA zone the browser knows, with the saved one kept even if this browser doesn't list it. */
function zoneList(saved: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return [...new Set(["UTC", saved, ...zones])];
}

/** Admin: company name, time zone and who sees what. Each part saves on its own, like the other switches. */
export function GeneralPane({ onCompanySaved }: { onCompanySaved?: (name: string) => void }) {
  const [general, setGeneral] = useState<General | null>(null);
  const [signIn, setSignIn] = useState<SignInRules | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    api<SignInRules>("GET", "/api/settings/sign-in").then(setSignIn, (e) => setError(errorMessage(e)));
    api<General>("GET", "/api/settings/general").then(
      (g) => {
        setGeneral(g);
        setName(g.companyName);
      },
      (e) => setError(errorMessage(e)),
    );
  }, []);

  const zones = useMemo(() => zoneList(general?.timeZone ?? "UTC"), [general?.timeZone]);

  async function save(change: () => Promise<void>, done: string) {
    setError("");
    setStatus("");
    try {
      await change();
      setStatus(done);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function saveName(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setError("Enter your company's name.");
    void save(async () => {
      await api("PUT", "/api/settings/company", { name: trimmed });
      onCompanySaved?.(trimmed);
    }, "Company name saved.");
  }

  const put = (patch: Partial<General>) =>
    save(async () => setGeneral({ ...general!, ...(await api<Omit<General, "companyName">>("PUT", "/api/settings/general", patch)) }), "Saved.");

  const putSignIn = (patch: Partial<Pick<SignInRules, "requirePasskeyAdmins" | "requirePasskeyEveryone">>) =>
    save(async () => setSignIn(await api<SignInRules>("PUT", "/api/settings/sign-in", patch)), "Saved.");

  if (!general) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>General</h3>
      </div>
      <form onSubmit={saveName} className="dlg-field" style={{ maxWidth: 420 }}>
        <label htmlFor="company-name">Company name</label>
        <div style={{ display: "flex", gap: 8 }}>
          <input id="company-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} style={{ flex: 1 }} />
          <button className="btn" type="submit" disabled={name.trim() === general.companyName}>
            Save
          </button>
        </div>
        <span className="muted" style={{ fontSize: ".75rem" }}>
          Shown in the sidebar, in email footers and on the privacy and terms pages.
        </span>
      </form>

      <label className="dlg-field" style={{ maxWidth: 420 }}>
        Time zone
        <select value={general.timeZone} onChange={(e) => void put({ timeZone: e.target.value })}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
        <span className="muted" style={{ fontSize: ".75rem" }}>
          Used for times in reminder emails.
        </span>
      </label>

      <p className="section-title">Who sees what</p>
      <div className="list">
        <div className="item">
          <span className="grow">
            <b>Sales see only their own records</b>
            <span>
              When on, people with the Sales role see only the leads, contacts, companies, deals and tasks they own. Unassigned leads wait for an Admin or Manager
              to hand them out. Admins, Managers and Viewers always see everything.
            </span>
          </span>
          <input
            type="checkbox"
            className="switch"
            checked={general.ownRecordsOnly}
            aria-label="Sales see only their own records"
            onChange={(e) => void put({ ownRecordsOnly: e.target.checked })}
          />
        </div>
        {general.ownRecordsOnly && (
          <div className="item">
            <span className="grow">
              <b>Other reps' records on a rep's own pages</b>
              <span>
                A rep's company can have contacts that belong to someone else, and a contact can have their leads and activities. Hidden leaves them out.
                Visible shows them, but the rep still can't open or change those records.
              </span>
            </span>
            <select
              aria-label="Other reps' records on a rep's own pages"
              value={general.relatedRecordsOfOthers}
              onChange={(e) => void put({ relatedRecordsOfOthers: e.target.value as General["relatedRecordsOfOthers"] })}
            >
              <option value="hidden">Hidden</option>
              <option value="visible">Visible</option>
            </select>
          </div>
        )}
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
