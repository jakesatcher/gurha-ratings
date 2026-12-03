-- An admin can close a player's third-review flag for a season after reviewing it with no changes.
-- review_signature fingerprints the ratings counted at that moment; if they change (new rating, edit,
-- disqualification, deletion), the flag comes back.
ALTER TABLE season_players ADD COLUMN review_closed_at timestamptz;
ALTER TABLE season_players ADD COLUMN review_closed_by integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE season_players ADD COLUMN review_note text;
ALTER TABLE season_players ADD COLUMN review_signature text;
