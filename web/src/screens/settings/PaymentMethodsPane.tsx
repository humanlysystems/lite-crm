import { type FormEvent, Fragment, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import type { BankAccount, PaymentLink } from "../../lib/invoices";
import { DefaultPick, FaintNote, PaneHead, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions, withoutScheme } from "./pane-bits";

interface StripeState {
  configured: boolean;
  enabled: boolean;
}

/**
 * Settings › Payment methods (Admin and Accounts; the server checks): Online payment (M:1726-1741), for every
 * business profile. Bank accounts belong to a profile, in its Bank accounts tab (business-entities mock).
 */
export function PaymentMethodsPane() {
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [stripe, setStripe] = useState<StripeState | null>(null);
  const [editingLink, setEditingLink] = useState<PaymentLink | "new" | null>(null);

  const load = useCallback(async () => {
    const [l, s] = await Promise.all([
      api<{ paymentLinks: PaymentLink[] }>("GET", "/api/billing/payment-links"),
      api<StripeState>("GET", "/api/billing/stripe"),
    ]);
    setLinks(l.paymentLinks);
    setStripe(s);
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  if (!links || !stripe) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  return (
    <div className="pane">
      <PaneHead />
      {errorNote}
      {/* A:1736: the list has its content heading with a quiet Add in it, not a primary in the page head. */}
      <>
        <SectionTitle addLabel="Add online method" onAdd={() => setEditingLink("new")}>
          Online payment
        </SectionTitle>
        <div className="list" aria-label="Online payment">
          <label className="item">
            <span className="grow">
              <b>Stripe</b>
              <span>
                {stripe.configured
                  ? "Card and bank debit. Paid invoices are marked paid automatically."
                  : "Not set up. Card payment needs the Stripe keys, set as Worker secrets when deploying."}
              </span>
            </span>
            <span className="pill">{stripe.configured ? "Connected" : "Not connected"}</span>
            {stripe.configured && (
              <input
                type="checkbox"
                className="switch"
                checked={stripe.enabled}
                aria-label="Stripe"
                onChange={(e) =>
                  void run(() =>
                    api("PUT", "/api/billing/stripe", {
                      enabled: e.target.checked,
                    }),
                  )
                }
              />
            )}
          </label>
          {links.map((l) => (
            <div className="item" key={l.id}>
              <span className="grow">
                <b>{l.name}</b>
                <span className="num">{withoutScheme(l.url)}. Printed as a "Pay online" link; mark paid by hand.</span>
              </span>
              <button className="btn quiet" type="button" aria-label={`Edit ${l.name}`} onClick={() => setEditingLink(l)}>
                Edit
              </button>
              <button
                className="btn quiet"
                type="button"
                aria-label={`Remove ${l.name}`}
                onClick={() => void run(() => api("DELETE", `/api/billing/payment-links/${l.id}`))}
              >
                Remove
              </button>
              <input
                type="checkbox"
                className="switch"
                checked={l.enabled}
                aria-label={l.name}
                onChange={(e) =>
                  void run(() =>
                    api("PATCH", `/api/billing/payment-links/${l.id}`, {
                      enabled: e.target.checked,
                    }),
                  )
                }
              />
            </div>
          ))}
        </div>
        <FaintNote>
          Stripe keys are Worker secrets set when deploying; they're never shown or stored here. A payment link is any URL from your provider (PayPal, Razorpay,
          Wise and others); Lite CRM can't see whether it was paid.
        </FaintNote>
      </>

      <OnlineMethodSheet
        target={editingLink}
        stripeConfigured={stripe.configured}
        onClose={() => setEditingLink(null)}
        onSave={(target, body) =>
          run(() => (target === "new" ? api("POST", "/api/billing/payment-links", body) : api("PATCH", `/api/billing/payment-links/${target.id}`, body)))
        }
      />
    </div>
  );
}

/** "Add online method" (M:1906-1916): a payment link from any provider. Stripe is listed, but comes from deployment. */
function OnlineMethodSheet({
  target,
  stripeConfigured,
  onClose,
  onSave,
}: {
  target: PaymentLink | "new" | null;
  stripeConfigured: boolean;
  onClose: () => void;
  onSave: (target: PaymentLink | "new", body: { name: string; url: string }) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!target) return;
    setName(target === "new" ? "" : target.name);
    setUrl(target === "new" ? "" : target.url);
  }, [target]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (target && (await onSave(target, { name: name.trim(), url: url.trim() }))) onClose();
  }

  const adding = target === "new";
  return (
    <Sheet
      open={target !== null}
      title={adding ? "Add online method" : "Edit online method"}
      sub="Any link from your provider, such as PayPal, Razorpay or Wise. Shown on invoices beside the bank details."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        {/* The mock's two-column label and field rows (M:1905-1909). */}
        <div className="field-row sheet-rows">
          <label htmlFor="om-kind">Type</label>
          <select id="om-kind" value="link" disabled={!adding} onChange={() => undefined}>
            <option value="link">Payment link</option>
            <option value="stripe" disabled>
              {stripeConfigured ? "Stripe (connected)" : "Stripe (set up when deploying)"}
            </option>
          </select>
          <label htmlFor="om-name">Name on invoice</label>
          <input id="om-name" value={name} maxLength={80} required autoFocus placeholder="Razorpay payment link" onChange={(e) => setName(e.target.value)} />
          <label htmlFor="om-url">Link</label>
          <input id="om-url" type="url" value={url} maxLength={500} required placeholder="https://" onChange={(e) => setUrl(e.target.value)} />
        </div>
        <SheetActions submitLabel={adding ? "Add method" : "Save method"} onCancel={onClose} />
      </form>
    </Sheet>
  );
}
