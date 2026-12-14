-- A league's points cap is calculated as roster size × points per player; both are kept so the form
-- and the per-player share show what the admin entered. Older caps (total only) read as 17 players.
ALTER TABLE league_caps
  ADD COLUMN roster_size integer CHECK (roster_size BETWEEN 1 AND 60),
  ADD COLUMN per_player  numeric(6,2) CHECK (per_player >= 0 AND per_player <= 20);
