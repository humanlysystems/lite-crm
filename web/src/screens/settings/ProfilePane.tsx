import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { addPasskey } from "../../lib/passkey";
import { ROLE_LABEL, type Me } from "../../lib/types";

interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function ProfilePane({ me }: { me: Me }) {
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState<Passkey | null>(null);
  const [newName, setNewName] = useState("");
  const [removing, setRemoving] = useState<Passkey | null>(null);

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

  async function run(action: () => Promise<unknown>) {
    setError("");
    try {
      await action();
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

  async function signOut(everywhere: boolean) {
    await api("POST", everywhere ? "/api/auth/logout-all" : "/api/auth/logout").catch(() => undefined);
    // Full reload: drops all in-memory state from the signed-in session.
    location.assign("/sign-in");
  }

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Your profile</h3>
      </div>
      <p>
        {me.user.name || me.user.email}, {me.user.email}. Role: {ROLE_LABEL[me.user.role]}.
      </p>

      <ViewCurrency me={me} />
      <NotifyEmail me={me} />

      <p className="section-title">
        Passkeys<span className="grow" />
        {browserSupportsWebAuthn() && (
          <button className="btn quiet" type="button" onClick={() => void run(() => addPasskey("Passkey"))}>
            <Icon name="plus" />
            Add passkey
          </button>
        )}
      </p>
      <div className="list">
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
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}

      <p className="section-title">Sessions</p>
      <div className="list">
        <div className="item">
          <span className="grow">
            <b>Sign out</b>
            <span>Ends the session in this browser.</span>
          </span>
          <button className="btn" type="button" onClick={() => void signOut(false)}>
            Sign out
          </button>
        </div>
        <div className="item">
          <span className="grow">
            <b>Sign out everywhere</b>
            <span>Ends every session on every device, including this one.</span>
          </span>
          <button className="btn" type="button" onClick={() => void signOut(true)}>
            Sign out everywhere
          </button>
        </div>
      </div>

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

/** Which currency the pipeline totals show first. Following the default means a later default change applies. */
function ViewCurrency({ me }: { me: Me }) {
  const [own, setOwn] = useState(me.ownViewCurrency);
  const [error, setError] = useState("");
  const { enabled, default: orgDefault } = me.currencies;
  if (enabled.length < 2 && own === null) return null;

  async function choose(value: string) {
    const currency = value === "" ? null : value;
    setError("");
    try {
      await api("PUT", "/api/me/view-currency", { currency });
      setOwn(currency);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <p className="section-title">View currency</p>
      <div className="list" style={{ marginBottom: 22 }}>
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
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** "New lead" and "Due now" emails. Saves at once, like the other switches. */
function NotifyEmail({ me }: { me: Me }) {
  const [on, setOn] = useState(me.notifyEmail);
  const [error, setError] = useState("");

  async function toggle(next: boolean) {
    setError("");
    setOn(next);
    try {
      await api("PUT", "/api/me/notify-email", { on: next });
    } catch (e) {
      setOn(!next);
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <p className="section-title">Email</p>
      <div className="list" style={{ marginBottom: 22 }}>
        <div className="item">
          <span className="grow">
            <b>Email me about my work</b>
            <span>When a lead is given to you, and when one of your tasks falls due.</span>
          </span>
          <input type="checkbox" className="switch" checked={on} aria-label="Email me about my work" onChange={(e) => void toggle(e.target.checked)} />
        </div>
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
