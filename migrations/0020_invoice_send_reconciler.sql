-- State the cron's invoice reconciler (src/jobs/invoice-reconciler.ts) needs to repair a send that a run of
-- failures left half-finished.

-- When delivery_status last became 'pending' (Send, the last approval, Email again, or a new view link while
-- pending). sent_at stands in for invoices already pending when this column was added.
ALTER TABLE invoices ADD COLUMN delivery_pending_since TEXT;
UPDATE invoices SET delivery_pending_since = COALESCE(sent_at, updated_at) WHERE delivery_status = 'pending';

-- When the delivery job carrying the current view link was handed to the queue: queueDelivery writes it just
-- before JOBS.send, and if the queue refuses the job it marks the delivery failed instead. Cleared whenever the
-- link changes, so it always speaks for the current link. A pending delivery with it set has a job in the queue,
-- however backlogged or paused, and the reconciler leaves it alone (a job that throws on every retry is marked
-- failed by the dead-letter handler instead); one still unset long after delivery_pending_since never got a job,
-- and the reconciler marks it failed so Email again shows.
--
-- Backfill: deliveries already pending were queued by the code before this column existed (it queued the job in
-- the same request), so they count as queued from sent_at and the reconciler never times them out.
ALTER TABLE invoices ADD COLUMN delivery_queued_at TEXT;
UPDATE invoices SET delivery_queued_at = COALESCE(sent_at, updated_at) WHERE delivery_status = 'pending';
CREATE INDEX invoices_delivery_pending ON invoices(delivery_pending_since) WHERE delivery_status = 'pending' AND delivery_queued_at IS NULL;

-- When the delivery job for the current link claimed the delivery, just before handing the email to the mail
-- provider (deliverInvoice). While it is set on a pending delivery the email may be on its way with that link, so a
-- new view link or Email again is refused until the job records its outcome (which clears it). A separate column
-- rather than a new delivery_status value such as 'sending': delivery_status has a CHECK constraint (0006), and
-- widening it means rebuilding invoices, which other tables reference by foreign key; a nullable column needs no
-- rebuild, and everything that reads delivery_status (the app's "Email queued", the reconciler) keeps working
-- because a claimed delivery is still 'pending'. Existing rows start unclaimed.
ALTER TABLE invoices ADD COLUMN delivery_claimed_at TEXT;

-- 1 from the moment Send numbers an invoice until its invoice.sent webhook event is recorded. Set in the same
-- batch as the numbering, so the event is owed even when every later step of that request fails; the reconciler
-- emits whatever is still owed. Invoices sent before this column existed already had their chance: 0.
ALTER TABLE invoices ADD COLUMN sent_event_owed INTEGER NOT NULL DEFAULT 0 CHECK (sent_event_owed IN (0, 1));
CREATE INDEX invoices_sent_event_owed ON invoices(sent_at) WHERE sent_event_owed = 1;

-- The invoice version an approval route was created for: submitForApproval inserts the rows in the batch that
-- moves the invoice to that version. "Every step approved" (the last approval's send, and the reconciler) counts
-- only rows of the invoice's current version, so approvals left over from an earlier route never send a later
-- revision. Documents leave it NULL.
--
-- Backfill: an invoice awaiting approval now owns the rows of its newest route (every row of one route shares
-- the created_at of its submit batch) at its current version. Rows of earlier or cancelled routes stay NULL and
-- never count toward a send.
ALTER TABLE route_recipients ADD COLUMN route_version INTEGER;
UPDATE route_recipients
   SET route_version = (SELECT i.version FROM invoices i WHERE i.id = route_recipients.subject_id)
 WHERE subject_type = 'invoice'
   AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = route_recipients.subject_id AND i.status = 'awaiting_approval')
   AND created_at = (SELECT MAX(r.created_at) FROM route_recipients r WHERE r.subject_type = 'invoice' AND r.subject_id = route_recipients.subject_id);
CREATE INDEX route_recipients_route_version ON route_recipients(subject_id, route_version) WHERE subject_type = 'invoice';
