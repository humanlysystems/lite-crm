-- Deal teams: people who work a deal with its owner. The owner stays on deals.owner_id and is never a row here
-- (the API moves people between the two). A team member sees and works the deal as its owner does, and, with
-- "Sales see only own records" on, also sees the deal's company and contacts (src/crm/visibility.ts).
CREATE TABLE deal_team (
  deal_id   TEXT NOT NULL REFERENCES deals(id),
  user_id   TEXT NOT NULL REFERENCES users(id),
  added_by  TEXT REFERENCES users(id),
  added_at  TEXT NOT NULL,
  PRIMARY KEY (deal_id, user_id)
);
-- Visibility checks ask "which deals is this person on", so the reverse lookup needs its own index.
CREATE INDEX deal_team_user ON deal_team(user_id);
