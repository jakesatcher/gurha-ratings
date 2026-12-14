-- Archived seasons are read-only and left out of the everyday season picker; their ratings stay.
ALTER TABLE seasons
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by integer REFERENCES users(id) ON DELETE SET NULL;

-- A returning player's final rating from an earlier season, carried into this one as their starting
-- rating. New ratings (or an assigned rating) in this season replace it.
ALTER TABLE season_players
  ADD COLUMN carried_points numeric(5,2) CHECK (carried_points >= 0 AND carried_points <= 20),
  ADD COLUMN carried_from_season_id integer REFERENCES seasons(id) ON DELETE SET NULL;
