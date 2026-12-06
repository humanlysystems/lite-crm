import { type FormEvent, useEffect, useState } from "react";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { EmptyRow, PaneHead, PrimaryAdd, SheetActions } from "./pane-bits";

/** Admin: which inbound addresses turn email into leads, and how to route them to the Worker. */
export function EmailIntakePane() {
  const [addresses, setAddresses] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const { track } = useSaveTracker();

  useEffect(() => {
    api<{ addresses: string[] }>("GET", "/api/settings/email-intake").then((r) => setAddresses(r.addresses), (e) => setError(errorMessage(e)));
  }, []);

  async function save(next: string[]) {
    setError("");
    try {
      setAddresses((await track(api<{ addresses: string[] }>("PUT", "/api/settings/email-intake", { addresses: next }))).addresses);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    const address = draft.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return setError("Enter a full address, like leads@acme.example.");
    setDraft("");
    setAdding(false);
    if (!addresses?.includes(address)) void save([...(addresses ?? []), address]);
  }

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="Add address" onClick={() => setAdding(true)} />
      </PaneHead>
      <p>
        Mail sent to these addresses becomes a lead. When someone on your team forwards or BCCs one, the email is logged on that contact or lead instead.
      </p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {addresses && (
        <div className="list gap">
          {addresses.length === 0 && <EmptyRow>Off. Add an address to turn it on.</EmptyRow>}
          {addresses.map((a) => (
            <div className="item" key={a}>
              <span className="grow">
                <b>{a}</b>
              </span>
              <button className="btn quiet" type="button" aria-label={`Remove ${a}`} onClick={() => void save(addresses.filter((x) => x !== a))}>
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
      <Sheet open={adding} title="Add address" sub="Mail to any address not on this list is refused." onClose={() => setAdding(false)}>
        <form onSubmit={add}>
          <label className="dlg-field">
            Address
            <input type="email" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="leads@acme.example" required autoFocus />
          </label>
          {error && <p className="err" role="alert">{error}</p>}
          <SheetActions submitLabel="Add address" onCancel={() => setAdding(false)} />
        </form>
      </Sheet>
      <p className="section-title">Set it up in Cloudflare</p>
      <ol className="muted" style={{ paddingLeft: 18, maxWidth: "62ch", margin: 0 }}>
        <li>In the Cloudflare dashboard, open your domain, then Email, then Email Routing, and turn it on.</li>
        <li>Under Routing rules, add a custom address (like leads@) with the action Send to a Worker, and pick this CRM's Worker.</li>
        <li>Add the same address here. Mail to any address not on this list is refused.</li>
      </ol>
    </div>
  );
}
