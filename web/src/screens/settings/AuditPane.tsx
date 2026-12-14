import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { personLabel, usePeople } from "../../lib/directory";
import { errorMessage } from "../../lib/errors";
import { viaApiKey } from "../../lib/crm";
import { longWhen } from "../../lib/format";
import { PaneHead } from "./pane-bits";

interface Entry {
  id: string;
  at: string;
  actor: { id: string; name: string } | null;
  action: string;
  objectType: string | null;
  objectId: string | null;
  detail: Record<string, unknown>;
}

/** Readable names for the kinds of change, for the filter and each row. Unknown kinds show as they are. */
const KIND_LABEL: Record<string, string> = {
  auth: "Sign-ins",
  user: "People",
  passkey: "Passkeys",
  settings: "Settings",
  lead: "Leads",
  contact: "Contacts",
  company: "Companies",
  deal: "Deals",
  activity: "Notes and tasks",
  site: "Websites",
  form: "Forms",
  api_key: "API keys",
  hook: "Incoming webhooks",
  webhook: "Outgoing webhooks",
  import: "Imports",
  export: "Exports",
};

/** "deal.stage_changed" → "Deal stage changed". */
const actionLabel = (action: string) => {
  const text = action.replace(/[._]/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Flat "key: value" text; nested values as compact JSON. Never markup from the log. */
/** The detail fields as text. The API key is left out: the row names it after the person ("via Accounting sync"). */
function detailText(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .filter(([k]) => k !== "apiKey")
    .map(([k, v]) => `${k}: ${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}`)
    .join(" · ");
}

/** Admin: who changed what, newest first (design §4). */
export function AuditPane() {
  const people = usePeople();
  const [kind, setKind] = useState("");
  const [actor, setActor] = useState("");
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [kinds, setKinds] = useState<string[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(
    async (before: string | null) => {
      const query = new URLSearchParams();
      if (kind) query.set("kind", kind);
      if (actor) query.set("actor", actor);
      if (before) query.set("before", before);
      try {
        const page = await api<{ entries: Entry[]; kinds: string[]; nextBefore: string | null }>("GET", `/api/audit?${query}`);
        setEntries((current) => (before && current ? [...current, ...page.entries] : page.entries));
        setKinds(page.kinds);
        setNextBefore(page.nextBefore);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    [kind, actor],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  return (
    <div className="pane">
      <PaneHead title="Audit log" />
      <p>Every sign-in, setting change and record change, newest first. Kept for as long as the CRM runs.</p>
      <div className="row-actions" style={{ marginBottom: 14 }}>
        <select className="inline" aria-label="Kind of change" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Every kind of change</option>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k] ?? k}
            </option>
          ))}
        </select>
        <select className="inline" aria-label="Person" value={actor} onChange={(e) => setActor(e.target.value)}>
          <option value="">Everyone</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {personLabel(p)}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {entries?.length === 0 && <p className="muted">Nothing matches.</p>}
      {entries && entries.length > 0 && (
        <div className="list" aria-label="Audit entries">
          {entries.map((e) => (
            <div className="item" key={e.id}>
              <span className="grow">
                <b>{actionLabel(e.action)}</b>
                <span>
                  {e.actor?.name || "The system"}
                  {viaApiKey(e.detail)}, {longWhen(e.at)}
                  {detailText(e.detail) && <span className="faint">. {detailText(e.detail)}</span>}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
      {nextBefore && (
        <button className="btn" type="button" style={{ marginTop: 12 }} onClick={() => void load(nextBefore)}>
          Show older
        </button>
      )}
    </div>
  );
}
