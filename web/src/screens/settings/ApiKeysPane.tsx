import { type FormEvent, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type ApiKey, leadsThisMonthText } from "../../lib/intake";
import { DefaultOwnerField, ShowOnce, whenUsed } from "./intake-bits";
import { ConfirmSheet, EmptyRow, PaneHead, PrimaryAdd } from "./pane-bits";

/** Admin: keys for POST /v1/leads. A key is shown once, then only its first characters. */
export function ApiKeysPane() {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const { track } = useSaveTracker();

  async function reload() {
    try {
      const data = await api<{ keys: ApiKey[]; endpoint: string }>("GET", "/api/intake/api-keys");
      setKeys(data.keys);
      setEndpoint(data.endpoint);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function revoke(key: ApiKey) {
    try {
      await track(api("POST", `/api/intake/api-keys/${key.id}/revoke`));
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="New key" onClick={() => setCreating(true)} />
      </PaneHead>
      <p>
        For your own servers and tools that send leads to <code>{endpoint || "/v1/leads"}</code>. Each key can only create leads. Revoke one and it stops
        working at once.
      </p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {keys && (
        <div className="list">
          {keys.length === 0 && <EmptyRow>No keys yet. Make one for each server or tool, so you can revoke one without stopping the others.</EmptyRow>}
          {keys.map((k) => (
            <div className="item" key={k.id}>
              <span className="grow">
                <b>{k.name}</b>
                <span>
                  <code>{k.prefix}…</code> {whenUsed(k.lastUsedAt)}. {leadsThisMonthText(k.leadsThisMonth)}.
                </span>
              </span>
              <button className="btn quiet" type="button" aria-label={`Revoke ${k.name}`} onClick={() => setRevoking(k)}>
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}
      <NewKeySheet open={creating} onClose={() => setCreating(false)} onCreated={() => void reload()} />
      <ConfirmSheet
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ""}?`}
        sub="Anything using it stops sending leads at once. This can't be undone; make a new key instead."
        confirmLabel="Revoke key"
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && void revoke(revoking)}
      />
    </div>
  );
}

function NewKeySheet({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    if (!open) return;
    setName("");
    setOwnerId("");
    setSecret("");
    setError("");
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return setError("Name the key after what will use it, like “Partner portal”.");
    try {
      const res = await track(api<{ key: { secret: string } }>("POST", "/api/intake/api-keys", { name: name.trim(), defaultOwnerId: ownerId || null }));
      setSecret(res.key.secret);
      onCreated();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title={secret ? "Key created" : "New API key"} onClose={onClose}>
      {secret ? (
        <>
          <ShowOnce label="Your API key." value={secret} />
          <div className="dlg-actions">
            <button className="btn primary" type="button" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Partner portal" autoFocus />
          </label>
          <DefaultOwnerField value={ownerId} onChange={setOwnerId} />
          <ErrorNote message={error} />
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" type="submit">
              Create key
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
