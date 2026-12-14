-- A reviewer can assign a player's points for a season when deciding an appeal or a rating request.
-- The assigned points replace the raters' average everywhere (level, team score, exports) until cleared;
-- the raters' ratings are kept.
ALTER TABLE season_players
  ADD COLUMN points_override      numeric(5,2) CHECK (points_override >= 0 AND points_override <= 20),
  ADD COLUMN points_override_note text,
  ADD COLUMN points_override_by   integer REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN points_override_at   timestamptz;

-- What each decision assigned (and the average it replaced), for the record.
ALTER TABLE rating_contests
  ADD COLUMN assigned_points  numeric(5,2),
  ADD COLUMN previous_points  numeric(5,2);
ALTER TABLE rating_requests
  ADD COLUMN assigned_points  numeric(5,2),
  ADD COLUMN previous_points  numeric(5,2);
