-- State the cron's invoice reconciler (src/jobs/invoice-reconciler.ts) needs to repair a send that a run of
-- failures left half-finished.

-- When delivery_status last became 'pending' (Send, the last approval, or Email again). A delivery still pending
-- long after this has no live job behind it, and the reconciler marks it failed so Email again shows.
-- sent_at stands in for invoices already pending when this column was added.
ALTER TABLE invoices ADD COLUMN delivery_pending_since TEXT;
UPDATE invoices SET delivery_pending_since = COALESCE(sent_at, updated_at) WHERE delivery_status = 'pending';
CREATE INDEX invoices_delivery_pending ON invoices(delivery_pending_since) WHERE delivery_status = 'pending';

-- 1 from the moment Send numbers an invoice until its invoice.sent webhook event is recorded. Set in the same
-- batch as the numbering, so the event is owed even when every later step of that request fails; the reconciler
-- emits whatever is still owed. Invoices sent before this column existed already had their chance: 0.
ALTER TABLE invoices ADD COLUMN sent_event_owed INTEGER NOT NULL DEFAULT 0 CHECK (sent_event_owed IN (0, 1));
CREATE INDEX invoices_sent_event_owed ON invoices(sent_at) WHERE sent_event_owed = 1;
