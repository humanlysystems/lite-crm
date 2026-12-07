-- Lead teams: people who work a lead with its owner, as deal_team does for deals. The owner stays on
-- leads.owner_id and is never a row here. A team member sees and works the lead as its owner does
-- (src/crm/visibility.ts), and converting the lead makes its team the new deal's team (src/crm/convert.ts).
CREATE TABLE lead_team (
  lead_id   TEXT NOT NULL REFERENCES leads(id),
  user_id   TEXT NOT NULL REFERENCES users(id),
  added_by  TEXT REFERENCES users(id),
  added_at  TEXT NOT NULL,
  PRIMARY KEY (lead_id, user_id)
);
-- Visibility checks ask "which leads is this person on", so the reverse lookup needs its own index.
CREATE INDEX lead_team_user ON lead_team(user_id);
