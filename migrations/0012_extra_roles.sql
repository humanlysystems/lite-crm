-- More than one role per person: a small team's salesperson may also do the accounts.
-- `role` stays the person's main role (Admin checks, the passkey rule and the last-Admin guard read it);
-- `extra_roles` adds Manager, Sales or Accounts on top as a JSON array. What someone may do is everything
-- any of their roles allows (src/auth/roles.ts).
ALTER TABLE users ADD COLUMN extra_roles TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(extra_roles) AND json_type(extra_roles) = 'array');
