import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { addPasskey } from "../../lib/passkey";
import { signOutAndGoToSignIn } from "../../lib/sign-out";
import { type Me, type MeChange, rolesLabel } from "../../lib/types";
import { PaneHead, PrimaryAdd } from "./pane-bits";

interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export type ProfileTab = "profile" | "passkeys" | "sessions";

/** Settings › Your profile (everyone), pinned under the rail: Profile, Passkeys and Sessions, a tab each. */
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

/**
 * One profile value's writes (a person's name, their view currency), shared by every mount of its field: they go
 * one after another, and only the newest is sent and applied. Leaving Profile and reopening it mounts the field
 * afresh, so without this an older save answering after a newer one would put the older value back in `me`.
 * Keyed by person and field, so a save still on its way for someone who signed out never affects anyone else.
 */
const profileWrites = new Map<string, { chain: Promise<void>; newest: number }>();

/** Resolves true when this write was sent and is still the newest when it lands: only then is its value applied. */
function queueProfileWrite(key: string, send: () => Promise<unknown>): Promise<boolean> {
  let state = profileWrites.get(key);
  if (!state) {
    state = { chain: Promise.resolve(), newest: 0 };
    profileWrites.set(key, state);
  }
  const queue = state;
  const ticket = ++queue.newest;
  const write = queue.chain.then(async () => {
    // A newer value is already queued behind this one: only the newest needs sending.
    if (ticket !== queue.newest) return false;
    await send();
    return ticket === queue.newest;
  });
  queue.chain = write.then(
    () => undefined,
    () => undefined,
  );
  return write;
}

/** Which currency the pipeline totals show first. Following the default means a later default change applies. */
function ViewCurrency({ me, onError, onMeChanged }: RowProps) {
  const [own, setOwn] = useState(me.ownViewCurrency);
  const { track } = useSaveTracker();
  // A save started before this mount (Profile left and reopened meanwhile) lands in `me`: follow it.
  useEffect(() => setOwn(me.ownViewCurrency), [me.ownViewCurrency]);
  const { enabled, default: orgDefault } = me.currencies;
  if (enabled.length < 2 && own === null) return null;

  async function choose(value: string) {
    const userId = me.user.id;
    const currency = value === "" ? null : value;
    onError("");
    try {
      const applied = await track(queueProfileWrite(`${userId}:view-currency`, () => api("PUT", "/api/me/view-currency", { currency })));
      if (!applied) return;
      setOwn(currency);
      // The same rule /api/me uses (src/routes/auth.ts): an own pick that's enabled, else the organisation default.
      // Only for the person who chose it: another may have signed in here while the save was on its way.
      onMeChanged((current) =>
        current.user.id === userId
          ? {
              ...current,
              ownViewCurrency: currency,
              viewCurrency: currency !== null && current.currencies.enabled.includes(currency) ? currency : current.currencies.default,
            }
          : current,
      );
    } catch (e) {
      onError(errorMessage(e));
    }
  }

  return (
    <div className="item">
      <span className="grow">
        <b>Show pipeline totals in</b>
        <span>Deals keep their own currency. Nothing is converted.</span>
      </span>
      <select className="inline" aria-label="View currency" value={own ?? ""} onChange={(e) => void choose(e.target.value)}>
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
  const [saved, setSaved] = useState(me.user.name);
  const [name, setName] = useState(me.user.name);
  const { track } = useSaveTracker();
  // A save started before this mount (Profile left and reopened meanwhile) lands in `me`: follow it, unless the
  // person is typing a different name here, which their own save will settle.
  const persistedName = me.user.name;
  useEffect(() => {
    setName((current) => (current === saved ? persistedName : current));
    setSaved(persistedName);
    // `saved` is read only to tell an untouched field from one being edited; a change of `me` is what drives this.
  }, [persistedName]);

  async function save() {
    const userId = me.user.id;
    const next = name.trim();
    if (next === saved) return;
    if (!next) {
      setName(saved);
      onError("Enter your name.");
      return;
    }
    onError("");
    try {
      const applied = await track(queueProfileWrite(`${userId}:name`, () => api("PUT", "/api/me/name", { name: next })));
      if (!applied) return;
      setSaved(next);
      setName(next);
      // Only for the person who saved it: another may have signed in here while the save was on its way.
      onMeChanged((current) => (current.user.id === userId ? { ...current, user: { ...current.user, name: next } } : current));
    } catch (e) {
      onError(errorMessage(e));
    }
  }

  return (
    <div className="field">
      <label htmlFor="profile-name">Name</label>
      <input id="profile-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={() => void save()} onKeyDown={(e) => e.key === "Enter" && void save()} />
    </div>
  );
}

/**
 * The "Email me about my work" writes, shared by every mount of the switch: leaving Profile for another tab and
 * coming back mounts it afresh, and the writes must still go one after another, newest last, so the server and the
 * shared `me` end on the person's last choice. Only the newest queued choice is sent. `saved` is what the server
 * holds (the persisted preference before the first write, then the last write that landed); `choice` is the newest
 * choice still on its way; every mounted switch listens, so a remounted one follows writes it didn't start.
 *
 * `pending` is the newest write still on its way, so a remounted switch can put it in its own page's save status
 * (Settings starts a new save group on navigation, and the group the write was first tracked in is gone). A failed
 * write is reported to the switches mounted when it fails (`errorHandlers`), never to one already unmounted: each
 * mount removes its handler on unmount, so one failure is shown once, where the person is looking.
 */
interface NotifyWrites {
  chain: Promise<void>;
  newest: number;
  settled: number;
  saved: boolean | null;
  choice: boolean;
  // Every write queued since nothing was last on its way, failed or not: a remount tracks them as one group.
  outstanding: Promise<void>[];
  listeners: Set<(on: boolean) => void>;
  errorHandlers: Set<(message: string) => void>;
}

// Kept per person: a write still on its way for someone who has since signed out must never reach the switch,
// baseline or error line of whoever signed in after them in this tab.
const notifyWritesByUser = new Map<string, NotifyWrites>();
function notifyWritesFor(userId: string): NotifyWrites {
  let state = notifyWritesByUser.get(userId);
  if (!state) {
    state = { chain: Promise.resolve(), newest: 0, settled: 0, saved: null, choice: false, outstanding: [], listeners: new Set(), errorHandlers: new Set() };
    notifyWritesByUser.set(userId, state);
  }
  return state;
}
const showNotify = (state: NotifyWrites, on: boolean) => state.listeners.forEach((listener) => listener(on));
const notifyWritePending = (state: NotifyWrites) => state.newest > state.settled;

/**
 * Queues the write of `next` behind any earlier one for the same person and settles it at module level, so its
 * outcome reaches whichever of their switches is mounted when it lands, not only the one that started it.
 */
function queueNotifyWrite(next: boolean, userId: string, onMeChanged: MeChange): Promise<void> {
  const state = notifyWritesFor(userId);
  const ticket = ++state.newest;
  const write = state.chain.then(async () => {
    // A newer choice is already queued behind this one: only the newest needs sending.
    if (ticket !== state.newest) return;
    // Sent as this person's: the server refuses it if the session now belongs to someone else.
    await api("PUT", "/api/me/notify-email", { on: next, userId });
    state.saved = next;
    // App-level state, alive whichever tab is open.
    onMeChanged((current) => (current.user.id === userId ? { ...current, notifyEmail: next } : current));
  });
  state.chain = write.catch(() => undefined);
  state.outstanding.push(write);
  write
    .catch((e: unknown) => {
      const message = errorMessage(e);
      state.errorHandlers.forEach((report) => report(message));
      // Back to what the server holds, unless a newer choice is now on its way (it decides).
      if (ticket === state.newest) showNotify(state, state.saved ?? !next);
    })
    .finally(() => {
      state.settled = Math.max(state.settled, ticket);
      // Nothing left on its way: the next toggle reads the baseline afresh from `me`, which now holds it.
      if (!notifyWritePending(state)) {
        state.saved = null;
        state.outstanding = [];
      }
    });
  return write;
}

/** "New lead" and "Due now" emails. Saves at once, like the other switches. */
function NotifyEmail({ me, onError, onMeChanged }: RowProps) {
  // A choice still being saved (made before this mount) shows as made; otherwise the persisted preference.
  const userId = me.user.id;
  const [on, setOn] = useState(() => {
    const state = notifyWritesFor(userId);
    return notifyWritePending(state) ? state.choice : me.notifyEmail;
  });
  const { track } = useSaveTracker();
  useEffect(() => {
    const state = notifyWritesFor(userId);
    state.listeners.add(setOn);
    return () => void state.listeners.delete(setOn);
  }, [userId]);
  useEffect(() => {
    const state = notifyWritesFor(userId);
    state.errorHandlers.add(onError);
    return () => void state.errorHandlers.delete(onError);
  }, [userId, onError]);
  useEffect(() => {
    // Remounted while a write started by an earlier mount is still on its way: this page's Saving… covers it, so
    // a save made here meanwhile (a name, say) can't show Saved while the switch may still fail and revert. Its
    // failure is reported through errorHandlers above; the tracked copy's rejection is only the indicator's.
    // The whole outstanding group, so an earlier write that fails is not hidden by a later one that lands.
    const state = notifyWritesFor(userId);
    if (notifyWritePending(state) && state.outstanding.length > 0) {
      const group = Promise.allSettled([...state.outstanding]).then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      });
      void track(group).catch(() => undefined);
    }
  }, [track, userId]);

  function toggle(next: boolean) {
    onError("");
    const state = notifyWritesFor(userId);
    if (state.saved === null) state.saved = me.notifyEmail;
    state.choice = next;
    showNotify(state, next);
    // Tracked from the moment it is queued, not when it starts: the page's Saving… covers the wait too, so a save
    // that fails meanwhile (a name, say) stays in the same group and can't be followed by a "Saved" for this one.
    // Its failure is reported by queueNotifyWrite to the mounted switch.
    void track(queueNotifyWrite(next, userId, onMeChanged)).catch(() => undefined);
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
