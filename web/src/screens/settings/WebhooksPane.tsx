import { type FormEvent, useEffect, useState } from "react";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type HookPreset, type InboundHook, PRESET_LABEL, leadsThisMonthText } from "../../lib/intake";
import { CopyButton, DefaultOwnerField, ShowOnce, whenUsed } from "./intake-bits";
import { OutgoingWebhooks } from "./OutgoingWebhooks";
import { ConfirmSheet, EmptyRow, PaneHead, PrimaryAdd } from "./pane-bits";

export type WebhooksTab = "incoming" | "outgoing";

/**
 * Settings › Webhooks (Admin). Incoming hooks take leads from Zapier, Make, n8n and Google Ads lead forms;
 * outgoing ones tell other systems when leads and deals change. One tab each.
 */
export function WebhooksPane({ tab }: { tab: WebhooksTab }) {
  if (tab === "outgoing") {
    return (
      <div className="pane">
        <OutgoingWebhooks />
      </div>
    );
  }
  return <IncomingWebhooks />;
}

function IncomingWebhooks() {
  const [hooks, setHooks] = useState<InboundHook[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [turningOff, setTurningOff] = useState<InboundHook | null>(null);
  const { track } = useSaveTracker();

  async function reload() {
    try {
      setHooks((await api<{ hooks: InboundHook[] }>("GET", "/api/intake/hooks")).hooks);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function archive(hook: InboundHook) {
    try {
      await track(api("POST", `/api/intake/hooks/${hook.id}/archive`));
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="Add incoming webhook" onClick={() => setCreating(true)} />
      </PaneHead>
      <p>
        Incoming webhooks take leads from no-code tools and ad platforms. Each has its own address and secret, so you can turn one off without touching the
        rest.
      </p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {hooks && (
        <div className="list">
          {hooks.length === 0 && <EmptyRow>No incoming webhooks yet. Add one for Zapier, Make, n8n, or a Google Ads lead form.</EmptyRow>}
          {hooks.map((h) => (
            <div className="item" key={h.id}>
              <span className="grow">
                <b>{h.name}</b>
                <span>
                  {PRESET_LABEL[h.preset]}. {whenUsed(h.lastUsedAt)}. {leadsThisMonthText(h.leadsThisMonth)}.
                </span>
              </span>
              <CopyButton text={h.url} label="Copy address" />
              <button className="btn quiet" type="button" aria-label={`Turn off ${h.name}`} onClick={() => setTurningOff(h)}>
                Turn off
              </button>
            </div>
          ))}
        </div>
      )}
      <NewHookSheet open={creating} onClose={() => setCreating(false)} onCreated={() => void reload()} />
      <ConfirmSheet
        open={turningOff !== null}
        title={`Turn off ${turningOff?.name ?? ""}?`}
        sub="Leads sent to it will be refused. To take leads again, add a new webhook."
        confirmLabel="Turn off"
        onClose={() => setTurningOff(null)}
        onConfirm={() => turningOff && void archive(turningOff)}
      />
    </div>
  );
}

function NewHookSheet({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<HookPreset>("generic");
  const [ownerId, setOwnerId] = useState("");
  const [created, setCreated] = useState<{ url: string; secret: string } | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    if (!open) return;
    setName("");
    setPreset("generic");
    setOwnerId("");
    setCreated(null);
    setError("");
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return setError("Name it after where leads come from, like “Zapier” or “Google Ads”.");
    try {
      const res = await track(
        api<{ hook: { url: string; secret: string } }>("POST", "/api/intake/hooks", {
          name: name.trim(),
          preset,
          defaultOwnerId: ownerId || null,
        }),
      );
      setCreated(res.hook);
      onCreated();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title={created ? "Webhook ready" : "Add incoming webhook"} onClose={onClose}>
      {created ? (
        <>
          <p className="sub" style={{ margin: "0 0 8px" }}>
            Address
          </p>
          <div className="secret">
            <code aria-label="Webhook address">{created.url}</code>
            <CopyButton text={created.url} />
          </div>
          <ShowOnce label={preset === "google_ads" ? "Key for Google Ads." : "Secret."} value={created.secret} />
          <p className="muted" style={{ fontSize: ".8125rem" }}>
            {preset === "google_ads"
              ? "In Google Ads, open the lead form, choose Webhook integration, paste the address as the Webhook URL and this as the Key, then send test data."
              : "Send JSON to the address with the header Authorization: Bearer <secret> (or X-Hook-Secret). Use fields like name, email, company and message; anything else is kept with the lead."}
          </p>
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
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Zapier" autoFocus />
          </label>
          <label className="dlg-field">
            Sent by
            <select value={preset} onChange={(e) => setPreset(e.target.value as HookPreset)}>
              {(Object.keys(PRESET_LABEL) as HookPreset[]).map((p) => (
                <option key={p} value={p}>
                  {PRESET_LABEL[p]}
                </option>
              ))}
            </select>
          </label>
          <DefaultOwnerField value={ownerId} onChange={setOwnerId} />
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" type="submit">
              Add webhook
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
