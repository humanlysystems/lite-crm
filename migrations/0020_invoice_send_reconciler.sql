-- State the cron's invoice reconciler (src/jobs/invoice-reconciler.ts) needs to repair a send that a run of
-- failures left half-finished.

-- When delivery_status last became 'pending' (Send, the last approval, Email again, or a new view link while
-- pending). Invoices already pending when this column was added start their window at the upgrade itself: before
-- 0020, Email again changed neither sent_at nor updated_at, so either would date a just-resent delivery weeks back
-- and the backstop would fail it while its job is still queued.
ALTER TABLE invoices ADD COLUMN delivery_pending_since TEXT;
UPDATE invoices SET delivery_pending_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE delivery_status = 'pending';

-- When the delivery job carrying the current view link was about to be handed to the queue: queueDelivery writes
-- it just before JOBS.send, and if the queue refuses the job it marks the delivery failed instead. Cleared whenever
-- the link changes, so it always speaks for the current link. A pending delivery with it set most likely has a job in
-- the queue, however backlogged or paused, and the reconciler gives it until the queue's message retention has
-- surely passed (its backstop, DELIVERY_BACKSTOP_AFTER_MS) before marking it failed; one still unset 30 minutes
-- after delivery_pending_since never got a job, and the reconciler marks it failed then. Either way Email again shows.
-- The mark is a hint that shortens nothing, never a promise: the backstop fails a marked delivery whose job is gone
-- (the request died before JOBS.send, the message expired), so no mark can strand a delivery.
--
-- Backfill: deliveries already pending were mostly queued by the code before this column existed (it queued the job
-- in the same request), so they count as queued from the upgrade; otherwise the first cron run would fail deliveries
-- whose jobs are only waiting in a paused or backlogged queue. The few whose job never reached the queue, or whose
-- job carries a link rotated before the upgrade, are caught by the backstop instead.
ALTER TABLE invoices ADD COLUMN delivery_queued_at TEXT;
UPDATE invoices SET delivery_queued_at = delivery_pending_since WHERE delivery_status = 'pending';
-- Serves both reconciler repairs: the 30-minute one for unmarked deliveries and the backstop for every pending one.
CREATE INDEX invoices_delivery_pending ON invoices(delivery_pending_since) WHERE delivery_status = 'pending';

-- The claim one delivery job holds while it renders the PDF and hands the email to the mail provider
-- (deliverInvoice): a fresh random id per attempt, and when it was taken. A job claims only when no other claim is
-- held or the held one is stale (older than CLAIM_STALE_AFTER_MS, beyond the queue consumer's wall-clock limit), in
-- one guarded UPDATE, so of two consumers carrying the same job exactly one mails; every outcome write is guarded on
-- the claim id and clears both columns. While a live claim is held, a new view link or Email again is refused and
-- the reconciler leaves the delivery alone; a stale claim is cleared by them instead. Separate columns rather than a
-- new delivery_status value such as 'sending': delivery_status has a CHECK constraint (0006), and widening it means
-- rebuilding invoices, which other tables reference by foreign key; nullable columns need no rebuild, and
-- everything that reads delivery_status (the app's "Email queued", the reconciler) keeps working because a claimed
-- delivery is still 'pending'. Existing rows start unclaimed.
ALTER TABLE invoices ADD COLUMN delivery_claim_id TEXT;
ALTER TABLE invoices ADD COLUMN delivery_claimed_at TEXT;

-- 1 from the moment Send numbers an invoice until its invoice.sent webhook event is recorded. Set in the same
-- batch as the numbering, so the event is owed even when every later step of that request fails; the reconciler
-- emits whatever is still owed. Invoices sent before this column existed already had their chance: 0.
ALTER TABLE invoices ADD COLUMN sent_event_owed INTEGER NOT NULL DEFAULT 0 CHECK (sent_event_owed IN (0, 1));
CREATE INDEX invoices_sent_event_owed ON invoices(sent_at) WHERE sent_event_owed = 1;

-- The owed invoice.sent event itself (its JSON body: id, type, createdAt, data), frozen by the same numbering
-- UPDATE from the values that UPDATE writes. Every emit of it, the sending request's or the reconciler's retry,
-- sends exactly this, so an invoice paid before a retry never changes what the event under that id says. Cleared
-- with sent_event_owed once emitted. NULL for credit notes and invoices sent before this column existed.
ALTER TABLE invoices ADD COLUMN sent_event_payload TEXT;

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

-- Rollout window: scripts/deploy.mjs applies migrations before it deploys the Worker, so for a while after the
-- backfill above the previous Worker still submits invoices for approval, inserting route rows without
-- route_version. Left NULL, such a route would never count as approved (routeApprovedFor, the reconciler) and the
-- invoice would wait until withdrawn and resubmitted. The previous Worker inserted the rows in the same batch,
-- after the UPDATE that moved the invoice to its new version, so the invoice's version at insert time is the
-- route's. The current code always sets route_version explicitly, so for it this trigger never fires; it is kept
-- (rather than dropped in a later migration) because it costs nothing and covers any future rollback window too.
CREATE TRIGGER route_recipients_invoice_route_version
AFTER INSERT ON route_recipients
FOR EACH ROW
WHEN NEW.subject_type = 'invoice' AND NEW.route_version IS NULL
BEGIN
  UPDATE route_recipients
     SET route_version = (SELECT i.version FROM invoices i WHERE i.id = NEW.subject_id)
   WHERE id = NEW.id;
END;

-- Rollout window: scripts/deploy.mjs applies migrations before the new Worker goes live, so for a short while the
-- previous Worker can Send or Email again without writing delivery_pending_since (it doesn't know the column), and
-- the backfill above has already run. Those writes always replace the view link and set delivery 'pending' and
-- the previous Worker queues the job in the same request, so this starts the window and the queued mark at that
-- moment, as the backfill does. The current code always writes a new delivery_pending_since in that same UPDATE, so
-- the trigger never fires for it (kept for the rollout; harmless after).
CREATE TRIGGER invoices_delivery_pending_since_rollout
AFTER UPDATE OF view_token_hash ON invoices
FOR EACH ROW
WHEN NEW.delivery_status = 'pending' AND NEW.view_token_hash IS NOT NULL AND NEW.delivery_pending_since IS OLD.delivery_pending_since
BEGIN
  UPDATE invoices
     SET delivery_pending_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         delivery_queued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         delivery_claim_id = NULL,
         delivery_claimed_at = NULL
   WHERE id = NEW.id;
END;
