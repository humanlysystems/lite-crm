import { type FormEvent, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { personLabel, usePeople } from "../../lib/directory";
import { errorMessage } from "../../lib/errors";
import {
  API_RECORD_LABEL,
  API_RECORD_TYPES,
  type AccessLevel,
  type ApiKey,
  type ApiRecordType,
  type KeyAccess,
  accessCreatesLeads,
  accessNeedsPerson,
  accessText,
  canRead,
  leadsThisMonthText,
} from "../../lib/intake";
import { DefaultOwnerField, ShowOnce, whenUsed } from "./intake-bits";
import { ConfirmSheet, EmptyRow, PaneHead, PrimaryAdd } from "./pane-bits";
import { SnippetCode } from "./SnippetCode";

const API_REFERENCE_URL = "https://github.com/humanlysystems/lite-crm/blob/master/docs/api.md";

/** Admin: keys for /v1, the lead intake and records API. A key is shown once, then only its first characters. */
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
        For your own servers and tools: send leads, and read or change contacts, companies and deals at <code>{endpoint || "/v1"}</code>. Each key acts as
        one person and sees only what that person can see. Revoke one and it stops working at once.{" "}
        <a href={API_REFERENCE_URL} target="_blank" rel="noreferrer">
          API reference
        </a>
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
                  {k.actsAs && `Acts as ${k.actsAs.name}. `}
                  {accessText(k.access)} <code>{k.prefix}…</code> {whenUsed(k.lastUsedAt)}.
                  {accessCreatesLeads(k.access) && ` ${leadsThisMonthText(k.leadsThisMonth)}.`}
                </span>
              </span>
              <button className="btn quiet" type="button" aria-label={`Revoke ${k.name}`} onClick={() => setRevoking(k)}>
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}
      <NewKeySheet open={creating} endpoint={endpoint} onClose={() => setCreating(false)} onCreated={() => void reload()} />
      <ConfirmSheet
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ""}?`}
        sub="Anything using it stops working at once. This can't be undone; make a new key instead."
        confirmLabel="Revoke key"
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && void revoke(revoking)}
      />
    </div>
  );
}

/** The choices per record type, in the mock's order. Leads alone can be "Create only". */
const LEVEL_OPTIONS: Record<ApiRecordType, { value: AccessLevel | ""; label: string }[]> = {
  leads: [
    { value: "", label: "No access" },
    { value: "create", label: "Create only" },
    { value: "read", label: "Read" },
    { value: "write", label: "Read and write" },
  ],
  contacts: [],
  companies: [],
  deals: [],
};
for (const type of ["contacts", "companies", "deals"] as const) {
  LEVEL_OPTIONS[type] = [
    { value: "", label: "No access" },
    { value: "read", label: "Read" },
    { value: "write", label: "Read and write" },
  ];
}

/** A first request to try, built from the key's own access. It names $LITE_CRM_KEY, never the key itself. */
function exampleRequest(endpoint: string, access: KeyAccess): string {
  const readable = API_RECORD_TYPES.find((type) => canRead(access[type]));
  if (readable) return `curl ${endpoint}/${readable}?limit=10 \\\n  -H "Authorization: Bearer $LITE_CRM_KEY"`;
  return `curl ${endpoint}/leads \\\n  -H "Authorization: Bearer $LITE_CRM_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"name": "Jordan Lee", "email": "jordan@example.com"}'`;
}

function NewKeySheet({ open, endpoint, onClose, onCreated }: { open: boolean; endpoint: string; onClose: () => void; onCreated: () => void }) {
  const people = usePeople();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<KeyAccess>({ leads: "create" });
  const [actsAsUserId, setActsAsUserId] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [created, setCreated] = useState<{ secret: string; access: KeyAccess } | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();
  const needsPerson = accessNeedsPerson(access);
  const createsLeads = accessCreatesLeads(access);

  useEffect(() => {
    if (!open) return;
    setName("");
    setAccess({ leads: "create" });
    setActsAsUserId("");
    setOwnerId("");
    setCreated(null);
    setError("");
  }, [open]);

  function setLevel(type: ApiRecordType, level: AccessLevel | "") {
    const next = { ...access };
    if (level) next[type] = level;
    else delete next[type];
    setAccess(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return setError("Name the key after what will use it, like “Partner portal”.");
    if (Object.keys(access).length === 0) return setError("Give the key access to at least one kind of record.");
    if (needsPerson && !actsAsUserId) return setError("Pick the person this key acts as.");
    try {
      const res = await track(
        api<{ key: { secret: string } }>("POST", "/api/intake/api-keys", {
          name: name.trim(),
          access,
          actsAsUserId: needsPerson ? actsAsUserId : null,
          defaultOwnerId: createsLeads ? ownerId || null : null,
        }),
      );
      setCreated({ secret: res.key.secret, access });
      onCreated();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title={created ? "Key created" : "New API key"} onClose={onClose}>
      {created ? (
        <>
          <ShowOnce label="Your API key." value={created.secret} />
          <p className="muted" style={{ margin: "0 0 10px" }}>
            Try it:
          </p>
          <pre className="snippet" aria-label="Example request">
            <SnippetCode code={exampleRequest(endpoint, created.access)} />
          </pre>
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
          <div className="field-row sheet-rows">
            {API_RECORD_TYPES.map((type) => (
              <AccessRow key={type} type={type} value={access[type] ?? ""} onChange={(level) => setLevel(type, level)} />
            ))}
          </div>
          {needsPerson && (
            <div className="dlg-field">
              {/* Label by id, not by wrapping: a wrapped <select> gets its option texts added to its accessible name. */}
              <label htmlFor="key-acts-as">Acts as</label>
              <select id="key-acts-as" value={actsAsUserId} onChange={(e) => setActsAsUserId(e.target.value)} aria-describedby="key-acts-as-hint">
                <option value="" disabled>
                  Pick a person
                </option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {personLabel(p)}
                    {p.role ? ` (${p.role})` : ""}
                  </option>
                ))}
              </select>
              <p className="hint" id="key-acts-as-hint">
                The key sees and changes only what this person can.
              </p>
            </div>
          )}
          {createsLeads && <DefaultOwnerField value={ownerId} onChange={setOwnerId} />}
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

function AccessRow({ type, value, onChange }: { type: ApiRecordType; value: AccessLevel | ""; onChange: (level: AccessLevel | "") => void }) {
  const id = `key-access-${type}`;
  return (
    <>
      <label htmlFor={id}>{API_RECORD_LABEL[type]}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as AccessLevel | "")}>
        {LEVEL_OPTIONS[type].map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </>
  );
}
