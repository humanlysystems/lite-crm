-- Plan 9b: invoice approvals, the company seal on PDFs, and Stripe payments.

-- Whether this invoice's PDF carries the company seal. Only read when the "Seal on invoices" setting is
-- "choose"; with "always" every invoice is sealed and with "never" none is.
ALTER TABLE invoices ADD COLUMN apply_seal INTEGER NOT NULL DEFAULT 0 CHECK (apply_seal IN (0, 1));
-- Who asked for approval: the person Return emails and who can't approve their own invoice.
ALTER TABLE invoices ADD COLUMN submitted_by TEXT REFERENCES users(id);
-- Stripe Checkout session that paid it, so a repeated webhook marks it paid only once.
ALTER TABLE invoices ADD COLUMN stripe_session_id TEXT;

-- One route per subject (an invoice now, a document in Plan 10): who acts, in which step, in what role.
-- Same step = in parallel; the next step opens when every row of the current one is done.
CREATE TABLE route_recipients (
  id            TEXT PRIMARY KEY,
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('invoice', 'document')),
  subject_id    TEXT NOT NULL,
  step          INTEGER NOT NULL CHECK (step >= 1),
  role          TEXT NOT NULL CHECK (role IN ('approve', 'sign', 'copy')),
  -- A named user, or NULL on an approve row meaning "any one person who can approve".
  user_id       TEXT REFERENCES users(id),
  -- External signers (Plan 10) have no user row.
  email         TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'returned', 'signed', 'declined', 'cancelled')),
  acted_by      TEXT REFERENCES users(id),
  note          TEXT NOT NULL DEFAULT '',
  acted_at      TEXT,
  token_hash    TEXT,                       -- Plan 10: the signer's link
  created_at    TEXT NOT NULL
);
CREATE INDEX route_recipients_subject ON route_recipients(subject_type, subject_id, step);
CREATE INDEX route_recipients_waiting ON route_recipients(status, user_id);
CREATE UNIQUE INDEX route_recipients_token ON route_recipients(token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX invoices_stripe_session ON invoices(stripe_session_id) WHERE stripe_session_id IS NOT NULL;
