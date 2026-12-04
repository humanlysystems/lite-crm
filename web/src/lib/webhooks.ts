// Shapes the Worker's outgoing webhook routes return (src/routes/webhooks.ts). Kept by hand.

export type WebhookEvent = "lead.created" | "lead.converted" | "deal.created" | "deal.stage_changed" | "deal.won" | "deal.lost" | "invoice.sent" | "invoice.paid";

/** What each event means to the person choosing it. Order is the order shown. */
export const EVENT_LABEL: Record<WebhookEvent, string> = {
  "lead.created": "A lead comes in",
  "lead.converted": "A lead is converted",
  "deal.created": "A deal is created",
  "deal.stage_changed": "A deal moves stage",
  "deal.won": "A deal is won",
  "deal.lost": "A deal is lost",
  "invoice.sent": "An invoice is sent",
  "invoice.paid": "An invoice is paid",
};
export const WEBHOOK_EVENTS = Object.keys(EVENT_LABEL) as WebhookEvent[];

export interface OutgoingWebhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  active: boolean;
  createdAt: string;
  lastSentAt: string | null;
  failed: number;
}

export type DeliveryStatus = "pending" | "retrying" | "delivered" | "dead";

export interface Delivery {
  id: string;
  eventId: string;
  event: WebhookEvent | "webhook.test";
  status: DeliveryStatus;
  attempts: number;
  lastStatus: number | null;
  lastError: string;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  replayOf: string | null;
  createdAt: string;
}

export const DELIVERY_STATUS_LABEL: Record<DeliveryStatus, string> = {
  pending: "Sending",
  retrying: "Retrying",
  delivered: "Delivered",
  dead: "Failed",
};

export const eventLabel = (event: Delivery["event"]) => (event === "webhook.test" ? "Test event" : EVENT_LABEL[event]);

/** "hooks.acme.example/crm": the scheme is always https, so it's left off to keep rows short. */
export const shortUrl = (url: string) => url.replace(/^https:\/\//, "").replace(/\/$/, "");
