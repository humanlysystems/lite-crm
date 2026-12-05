-- Auth hardening: sign-in link purposes and a signer-code lockout that survives resends.

-- What a login token is for. A new sign-in link voids the person's older unused sign-in links, never their invite.
ALTER TABLE login_tokens ADD COLUMN purpose TEXT NOT NULL DEFAULT 'sign_in' CHECK (purpose IN ('sign_in', 'invite'));
-- Tokens issued before this column existed: invites are the ones that lived longer than an hour (they last 3 days,
-- sign-in links 15 minutes).
UPDATE login_tokens SET purpose = 'invite' WHERE julianday(expires_at) - julianday(created_at) > 1.0 / 24;

-- Wrong signer codes across every code sent to this link. `attempts` resets with each new code (5 per code);
-- this one does not, so resending can't be used to keep guessing. At 15 the code endpoints refuse until the
-- sender sends the document again (Remind), which sets it back to 0.
ALTER TABLE signer_codes ADD COLUMN failed_total INTEGER NOT NULL DEFAULT 0;
