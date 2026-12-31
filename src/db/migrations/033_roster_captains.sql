-- Captain marks on a team's roster: C (captain) or A (assistant captain), per team spot.
ALTER TABLE team_rosters ADD COLUMN captain_role text CHECK (captain_role IN ('C', 'A'));
-- One captain per team.
CREATE UNIQUE INDEX team_rosters_one_captain_idx ON team_rosters (team_id) WHERE captain_role = 'C';
