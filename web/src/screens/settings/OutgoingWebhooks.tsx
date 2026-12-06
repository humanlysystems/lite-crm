import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import {
  DELIVERY_STATUS_LABEL,
  type Delivery,
  EVENT_LABEL,
  type OutgoingWebhook,
  WEBHOOK_EVENTS,
  type WebhookEvent,
  eventLabel,
  shortUrl,
} from "../../lib/webhooks";
import { ShowOnce } from "./intake-bits";
import { ConfirmSheet, EmptyRow, PaneHead, PrimaryAdd } from "./pane-bits";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** How a receiver checks a delivery. Same words in the "ready" sheet and after Rotate secret. */
const VERIFY_HINT =
  "Each request carries X-Signature: t=<time>,v1=<HMAC-SHA256 of “<time>.<body>” with this secret>. Recompute it and reject requests older than five minutes.";

function eventsSummary(events: WebhookEvent[]) {
  if (events.length === WEBHOOK_EVENTS.length) return "Every event";
  return events.map((e) => EVENT_LABEL[e]).join(", ");
}

/** Settings › Webhooks › Outgoing (Admin): webhooks this CRM sends when leads and deals change (design §5). */
export function OutgoingWebhooks() {
  const [webhooks, setWebhooks] = useState<OutgoingWebhook[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<OutgoingWebhook | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  const reload = useCallback(async () => {
    try {
      const list = (await api<{ webhooks: OutgoingWebhook[] }>("GET", "/api/webhooks")).webhooks;
      setWebhooks(list);
      setOpen((current) => (current ? (list.find((w) => w.id === current.id) ?? null) : null));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function setActive(webhook: OutgoingWebhook, active: boolean) {
    setError("");
    try {
      await track(api("PATCH", `/api/webhooks/${webhook.id}`, { active }));
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <PaneHead>
        <PrimaryAdd label="Add outgoing webhook" onClick={() => setCreating(true)} />
      </PaneHead>
      <p>
        Outgoing webhooks tell another system when a lead comes in or a deal moves. Each has its own secret, so you can turn one off without touching the rest.
      </p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {webhooks && (
        <div className="list">
          {webhooks.length === 0 && <EmptyRow>No outgoing webhooks yet. Add one to tell another system when a lead comes in or a deal moves.</EmptyRow>}
          {webhooks.map((w) => (
            <div className="item" key={w.id}>
              <span className="grow">
                <b>{shortUrl(w.url)}</b>
                <span>
                  {eventsSummary(w.events)}. {w.failed > 0 ? `${w.failed} failed.` : w.lastSentAt ? `Last sent ${when(w.lastSentAt)}.` : "Nothing sent yet."}
                </span>
              </span>
              <button className="btn quiet" type="button" aria-label={`Deliveries for ${shortUrl(w.url)}`} onClick={() => setOpen(w)}>
                Deliveries
              </button>
              <input
                type="checkbox"
                className="switch"
                checked={w.active}
                aria-label={`Send to ${shortUrl(w.url)}`}
                onChange={(e) => void setActive(w, e.target.checked)}
              />
            </div>
          ))}
        </div>
      )}
      <NewWebhookSheet open={creating} onClose={() => setCreating(false)} onCreated={() => void reload()} />
      <DeliveriesSheet webhook={open} onClose={() => setOpen(null)} onChanged={() => void reload()} />
    </>
  );
}

function EventChoices({ value, onChange }: { value: WebhookEvent[]; onChange: (events: WebhookEvent[]) => void }) {
  return (
    <fieldset className="dlg-field" style={{ border: 0, padding: 0, margin: "0 0 14px" }}>
      <legend style={{ marginBottom: 6 }}>Send when</legend>
      <ul className="criteria">
        {WEBHOOK_EVENTS.map((event) => (
          <li key={event}>
            <label>
              <input
                type="checkbox"
                checked={value.includes(event)}
                onChange={(e) => onChange(e.target.checked ? [...value, event] : value.filter((v) => v !== event))}
              />
              {EVENT_LABEL[event]}
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

function NewWebhookSheet({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<WebhookEvent[]>(["lead.created"]);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    if (!open) return;
    setUrl("");
    setEvents(["lead.created"]);
    setSecret(null);
    setError("");
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (events.length === 0) return setError("Choose at least one event.");
    try {
      const res = await track(api<{ webhook: { secret: string } }>("POST", "/api/webhooks", { url: url.trim(), events }));
      setSecret(res.webhook.secret);
      onCreated();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title={secret ? "Webhook ready" : "Add outgoing webhook"} onClose={onClose}>
      {secret ? (
        <>
          <ShowOnce label="Signing secret." value={secret} />
          <p className="muted" style={{ fontSize: ".8125rem" }}>
            {VERIFY_HINT}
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
            Address
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.example.com/crm" required autoFocus />
          </label>
          <EventChoices value={events} onChange={setEvents} />
          <ErrorNote message={error} />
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

function deliveryDetail(d: Delivery): string {
  if (d.status === "delivered") return `Answered ${d.lastStatus} ${d.deliveredAt ? when(d.deliveredAt) : ""}`.trim();
  const tries = d.attempts === 1 ? "1 try" : `${d.attempts} tries`;
  if (d.status === "retrying") return `${d.lastError} ${tries}, next ${d.nextAttemptAt ? when(d.nextAttemptAt) : "soon"}.`;
  if (d.status === "dead") return `${d.lastError} Stopped after ${tries}.`;
  return "Queued.";
}

/** One webhook's recent deliveries, with Replay, Send test event, Rotate secret and Remove. */
function DeliveriesSheet({ webhook, onClose, onChanged }: { webhook: OutgoingWebhook | null; onClose: () => void; onChanged: () => void }) {
  const [deliveries, setDeliveries] = useState<Delivery[] | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();
  const [confirming, setConfirming] = useState<"rotate" | "remove" | null>(null);
  const id = webhook?.id;

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setDeliveries((await api<{ deliveries: Delivery[] }>("GET", `/api/webhooks/${id}/deliveries`)).deliveries);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);

  useEffect(() => {
    setDeliveries(null);
    setSecret(null);
    setError("");
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setError("");
    try {
      // Test, replay, rotate and remove are writes too: they drive the page head's Saving… / Saved.
      await track(action());
      await load();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function remove() {
    if (!webhook) return;
    await run(() => api("POST", `/api/webhooks/${webhook.id}/archive`));
    onClose();
  }

  const rotateSecret = () =>
    void run(async () => {
      if (webhook) setSecret((await api<{ secret: string }>("POST", `/api/webhooks/${webhook.id}/rotate-secret`)).secret);
    });

  return (
    <Sheet open={webhook !== null} title={webhook ? shortUrl(webhook.url) : ""} sub={webhook ? eventsSummary(webhook.events) : undefined} onClose={onClose}>
      {webhook && (
        <>
          <div className="row-actions" style={{ marginBottom: 14 }}>
            <button className="btn" type="button" disabled={!webhook.active} onClick={() => void run(() => api("POST", `/api/webhooks/${webhook.id}/test`))}>
              Send test event
            </button>
            <button className="btn" type="button" onClick={() => setConfirming("rotate")}>
              Rotate secret
            </button>
            <button className="btn quiet" type="button" onClick={() => setConfirming("remove")}>
              Remove
            </button>
          </div>
          {!webhook.active && <p className="muted">This webhook is off. Turn it on to send events, tests and replays.</p>}
          {secret && (
            <>
              <ShowOnce label="New signing secret." value={secret} />
              <p className="muted" style={{ fontSize: ".8125rem" }}>
                {VERIFY_HINT}
              </p>
            </>
          )}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <p className="section-title">
            <span className="grow">Recent deliveries</span>
            <button className="btn quiet" type="button" onClick={() => void load()}>
              Refresh
            </button>
          </p>
          {deliveries?.length === 0 && <p className="muted">Nothing sent yet. Deliveries are kept for 30 days.</p>}
          {deliveries && deliveries.length > 0 && (
            <div className="list" aria-label="Deliveries">
              {deliveries.map((d) => (
                <div className="item" key={d.id}>
                  <span className="grow">
                    <b>
                      {eventLabel(d.event)}
                      {d.replayOf ? " (replay)" : ""}
                    </b>
                    <span>
                      {when(d.createdAt)}. {deliveryDetail(d)}
                    </span>
                  </span>
                  <span className={`status ${d.status === "delivered" ? "passed" : d.status === "dead" ? "failed" : "extended"}`}>
                    {DELIVERY_STATUS_LABEL[d.status]}
                  </span>
                  <button
                    className="btn quiet"
                    type="button"
                    disabled={!webhook.active}
                    aria-label={`Replay ${eventLabel(d.event)} from ${when(d.createdAt)}`}
                    onClick={() => void run(() => api("POST", `/api/webhooks/${webhook.id}/deliveries/${d.id}/replay`))}
                  >
                    Replay
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {/* Nested over the deliveries sheet; native dialogs stack. */}
      <ConfirmSheet
        open={confirming === "rotate"}
        title="Make a new signing secret?"
        sub="The current one stops working now. Update the receiver with the new one."
        confirmLabel="Rotate secret"
        onClose={() => setConfirming(null)}
        onConfirm={rotateSecret}
      />
      <ConfirmSheet
        open={confirming === "remove"}
        title={`Remove the webhook to ${webhook ? shortUrl(webhook.url) : ""}?`}
        sub="Nothing more will be sent to it."
        confirmLabel="Remove webhook"
        onClose={() => setConfirming(null)}
        onConfirm={() => void remove()}
      />
    </Sheet>
  );
}
