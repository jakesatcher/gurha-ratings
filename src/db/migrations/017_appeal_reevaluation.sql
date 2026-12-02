-- "Contest rating" becomes "Appeal rating": a player can also ask the committee to reevaluate them,
-- giving the date and time of their next game.
ALTER TABLE rating_contests ADD COLUMN reevaluation boolean NOT NULL DEFAULT false;
ALTER TABLE rating_contests ADD COLUMN next_game_at timestamptz;
