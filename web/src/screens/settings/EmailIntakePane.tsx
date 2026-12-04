import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

/** Admin: which inbound addresses turn email into leads, and how to route them to the Worker. */
export function EmailIntakePane() {
  const [addresses, setAddresses] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ addresses: string[] }>("GET", "/api/settings/email-intake").then((r) => setAddresses(r.addresses), (e) => setError(errorMessage(e)));
  }, []);

  async function save(next: string[]) {
    setError("");
    try {
      setAddresses((await api<{ addresses: string[] }>("PUT", "/api/settings/email-intake", { addresses: next })).addresses);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    const address = draft.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return setError("Enter a full address, like leads@acme.example.");
    setDraft("");
    if (!addresses?.includes(address)) void save([...(addresses ?? []), address]);
  }

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Email to lead</h3>
      </div>
      <p>
        Mail sent to these addresses becomes a lead. When someone on your team forwards or BCCs one, the email is logged on that contact or lead instead.
      </p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {addresses && (
        <div className="list">
          {addresses.length === 0 && (
            <div className="item">
              <span className="grow">
                <b>Off</b>
                <span>Add an address to turn it on.</span>
              </span>
            </div>
          )}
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
      <form onSubmit={add} className="row-actions" style={{ marginBottom: 22 }}>
        <input
          type="email"
          aria-label="Address to add"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="leads@acme.example"
          style={{ height: 34, border: "1px solid var(--line-strong)", borderRadius: 8, padding: "0 10px", minWidth: 240 }}
        />
        <button className="btn" type="submit">
          Add address
        </button>
      </form>
      <p className="section-title">Set it up in Cloudflare</p>
      <ol className="muted" style={{ fontSize: ".8125rem", paddingLeft: 18, maxWidth: "62ch" }}>
        <li>In the Cloudflare dashboard, open your domain, then Email, then Email Routing, and turn it on.</li>
        <li>Under Routing rules, add a custom address (like leads@) with the action Send to a Worker, and pick this CRM's Worker.</li>
        <li>Add the same address here. Mail to any address not on this list is refused.</li>
      </ol>
    </div>
  );
}
