import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { addPasskey } from "../../lib/passkey";
import { initialProfileValue, profileWritesFor, queueProfileWrite, useProfileWrites } from "../../lib/profile-writes";
import { signOutAndGoToSignIn } from "../../lib/sign-out";
import { type Me, type MeChange, rolesLabel } from "../../lib/types";
import { PaneHead, PrimaryAdd } from "./pane-bits";
import { ProfileEmailSync } from "./ProfileEmailSync";

interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export type ProfileTab = "profile" | "passkeys" | "sessions" | "email";

/** Settings › Your profile (everyone), pinned under the rail: Profile, Passkeys, Sessions and Email, a tab each. */
export function ProfilePane({ me, tab, onMeChanged = () => {} }: { me: Me; tab: ProfileTab; onMeChanged?: MeChange }) {
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState<Passkey | null>(null);
  const [newName, setNewName] = useState("");
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const { track } = useSaveTracker();

  const load = useCallback(async () => {
    try {
      setPasskeys((await api<{ passkeys: Passkey[] }>("GET", "/api/passkeys")).passkeys);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * `saves`: the whole action is the save (rename, removal), so it shows Saving… / Saved. Adding a passkey passes
   * false and tracks only its own storing request (see addPasskey), not the browser prompt before it.
   */
  async function run(action: () => Promise<unknown>, saves = true) {
    setError("");
    try {
      await (saves ? track(action()) : action());
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function saveName(event: FormEvent) {
    event.preventDefault();
    const target = renaming!;
    setRenaming(null);
    void run(() => api("PATCH", `/api/passkeys/${encodeURIComponent(target.id)}`, { name: newName }));
  }

  return (
    <div className="pane">
      <PaneHead>
        {tab === "passkeys" && browserSupportsWebAuthn() && <PrimaryAdd label="Add passkey" onClick={() => void run(() => addPasskey("Passkey", track), false)} />}
      </PaneHead>
      {tab === "profile" && (
        <>
          <p>Role: {rolesLabel(me.user.roles)}. An Admin changes roles in People.</p>
          <ProfileRows me={me} onMeChanged={onMeChanged} />
        </>
      )}

      {tab === "passkeys" && (
        <>
          <p>Sign in with a touch or a glance instead of an emailed link. Each device you add is listed here.</p>
          <div className="list gap-s">
            {passkeys?.length === 0 && (
              <div className="item">
                <span className="grow">
                  <span>No passkeys yet. You sign in with an email link.</span>
                </span>
              </div>
            )}
            {passkeys?.map((p) => (
              <div className="item" key={p.id}>
                <span className="grow">
                  <b>{p.name}</b>
                  <span>
                    Added {day(p.created_at)}
                    {p.last_used_at ? `, last used ${day(p.last_used_at)}` : ", not used yet"}
                  </span>
                </span>
                <span className="row-actions">
                  <button
                    className="btn quiet"
                    type="button"
                    aria-label={`Rename ${p.name}`}
                    onClick={() => {
                      setNewName(p.name);
                      setRenaming(p);
                    }}
                  >
                    Rename
                  </button>
                  <button className="btn quiet" type="button" aria-label={`Remove ${p.name}`} onClick={() => setRemoving(p)}>
                    Remove
                  </button>
                </span>
              </div>
            ))}
          </div>
          <ErrorNote message={error} />
        </>
      )}

      {tab === "sessions" && (
        <div className="list">
          <div className="item">
            <span className="grow">
              <b>Sign out</b>
              <span>Ends the session in this browser.</span>
            </span>
            <button className="btn" type="button" onClick={() => void signOutAndGoToSignIn(false)}>
              Sign out
            </button>
          </div>
          <div className="item">
            <span className="grow">
              <b>Sign out everywhere</b>
              <span>Ends every session on every device, including this one.</span>
            </span>
            <button className="btn" type="button" onClick={() => void signOutAndGoToSignIn(true)}>
              Sign out everywhere
            </button>
          </div>
        </div>
      )}

      {tab === "email" && <ProfileEmailSync />}

      <Sheet open={renaming !== null} title="Rename passkey" onClose={() => setRenaming(null)}>
        <form onSubmit={saveName}>
          <label className="dlg-field">
            Name
            <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={60} required autoFocus />
          </label>
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={() => setRenaming(null)}>
              Cancel
            </button>
            <button className="btn primary" type="submit">
              Save
            </button>
          </div>
        </form>
      </Sheet>

      <Sheet
        open={removing !== null}
        title={`Remove ${removing?.name ?? "passkey"}?`}
        sub="You can still sign in with an email link, or add a new passkey later."
        onClose={() => setRemoving(null)}
      >
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setRemoving(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            type="button"
            onClick={() => {
              const target = removing!;
              setRemoving(null);
              void run(() => api("DELETE", `/api/passkeys/${encodeURIComponent(target.id)}`));
            }}
          >
            Remove passkey
          </button>
        </div>
      </Sheet>
    </div>
  );
}

/**
 * The Profile tab's list: view currency (when there is a choice) and the work emails switch. Each row starts
 * from `me` when the tab opens, so every save also goes into the shared `me` (onMeChanged); otherwise opening
 * Passkeys and coming back would show the values from sign-in again.
 */
function ProfileRows({ me, onMeChanged }: { me: Me; onMeChanged: MeChange }) {
  const [error, setError] = useState("");
  return (
    <>
      <div className="list">
        <NameField me={me} onError={setError} onMeChanged={onMeChanged} />
        <div className="field">
          <label htmlFor="profile-email">Email</label>
          <input id="profile-email" value={me.user.email} disabled />
        </div>
        <ViewCurrency me={me} onError={setError} onMeChanged={onMeChanged} />
        <NotifyEmail me={me} onError={setError} onMeChanged={onMeChanged} />
      </div>
      {error && (
        <p className="err" role="alert" style={{ marginTop: 10 }}>
          {error}
        </p>
      )}
    </>
  );
}

interface RowProps {
  me: Me;
  onError: (message: string) => void;
  onMeChanged: MeChange;
}

/** Which currency the pipeline totals show first. Following the default means a later default change applies. */
function ViewCurrency({ me, onError, onMeChanged }: RowProps) {
  const userId = me.user.id;
  const writes = profileWritesFor<string | null>(userId, "view-currency");
  const [own, setOwn] = useState(() => initialProfileValue(writes, me.ownViewCurrency));
  const { track } = useSaveTracker();
  useProfileWrites(writes, setOwn, onError, track);
  const { enabled, default: orgDefault } = me.currencies;
  if (enabled.length < 2 && own === null) return null;

  function choose(value: string) {
    const currency = value === "" ? null : value;
    onError("");
    setOwn(currency);
    const apply = (held: string | null) =>
      // The same rule /api/me uses (src/routes/auth.ts): an own pick that's enabled, else the organisation default.
      // Only for the person who chose it: another may have signed in here while the save was on its way.
      onMeChanged((current) =>
        current.user.id === userId
          ? { ...current, ownViewCurrency: held, viewCurrency: held !== null && current.currencies.enabled.includes(held) ? held : current.currencies.default }
          : current,
      );
    // A failure is reported by the queue to the mounted field, which then shows what the server holds.
    void track(queueProfileWrite(writes, currency, me.ownViewCurrency, (next) => api("PUT", "/api/me/view-currency", { currency: next, userId }), apply)).catch(() => undefined);
  }

  return (
    <div className="item">
      <span className="grow">
        <b>Show pipeline totals in</b>
        <span>Deals keep their own currency. Nothing is converted.</span>
      </span>
      <select className="inline" aria-label="View currency" value={own ?? ""} onChange={(e) => choose(e.target.value)}>
        <option value="">Company default ({orgDefault})</option>
        {enabled.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The person's own name, saved when the field loses focus or on Enter, like the company name. */
function NameField({ me, onError, onMeChanged }: RowProps) {
  const userId = me.user.id;
  const writes = profileWritesFor<string>(userId, "name");
  const [name, setName] = useState(() => initialProfileValue(writes, me.user.name));
  // The last value this field sent: when the server's answer comes back, the field takes it unless the person
  // has typed something else since.
  const lastSent = useRef(name);
  const { track } = useSaveTracker();
  const onSettled = useCallback((held: string) => {
    setName((current) => (current.trim() === lastSent.current ? held : current));
    lastSent.current = held;
  }, []);
  useProfileWrites(writes, onSettled, onError, track);

  function save() {
    const next = name.trim();
    // Compared with the newest value on its way, else what `me` holds: nothing new means nothing to send.
    if (next === initialProfileValue(writes, me.user.name)) return;
    if (!next) {
      setName(initialProfileValue(writes, me.user.name));
      onError("Enter your name.");
      return;
    }
    onError("");
    lastSent.current = next;
    // Only for the person who saved it: another may have signed in here while the save was on its way.
    const apply = (held: string) => onMeChanged((current) => (current.user.id === userId ? { ...current, user: { ...current.user, name: held } } : current));
    void track(queueProfileWrite(writes, next, me.user.name, (value) => api("PUT", "/api/me/name", { name: value, userId }), apply)).catch(() => undefined);
  }

  return (
    <div className="field">
      <label htmlFor="profile-name">Name</label>
      <input id="profile-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && save()} />
    </div>
  );
}

/** "New lead" and "Due now" emails. Saves at once, like the other switches. */
function NotifyEmail({ me, onError, onMeChanged }: RowProps) {
  const userId = me.user.id;
  const writes = profileWritesFor<boolean>(userId, "notify-email");
  // A choice still being saved (made before this mount) shows as made; otherwise the persisted preference.
  const [on, setOn] = useState(() => initialProfileValue(writes, me.notifyEmail));
  const { track } = useSaveTracker();
  useProfileWrites(writes, setOn, onError, track);

  function toggle(next: boolean) {
    onError("");
    setOn(next);
    // App-level state, alive whichever tab is open; only for the person who chose it.
    const apply = (held: boolean) => onMeChanged((current) => (current.user.id === userId ? { ...current, notifyEmail: held } : current));
    // Tracked from the moment it is queued, not when it starts: the page's Saving… covers the wait too, so a save
    // that fails meanwhile (a name, say) stays in the same group and can't be followed by a "Saved" for this one.
    // Sent as this person's: the server refuses it if the session now belongs to someone else.
    void track(queueProfileWrite(writes, next, me.notifyEmail, (value) => api("PUT", "/api/me/notify-email", { on: value, userId }), apply)).catch(() => undefined);
  }

  return (
    <div className="item">
      <span className="grow">
        <b>Email me about my work</b>
        <span>When a lead is given to you, and when one of your tasks falls due.</span>
      </span>
      <input type="checkbox" className="switch" checked={on} aria-label="Email me about my work" onChange={(e) => toggle(e.target.checked)} />
    </div>
  );
}
