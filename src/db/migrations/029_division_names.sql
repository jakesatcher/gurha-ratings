-- Which naming a season's league (division) names use. 'former': the old names (D3 = today's D2,
-- D2 = today's D1, D1C2 = today's C2), as SportsEngine still sends them. 'current': today's names.
-- Existing seasons keep the old reading; Admin → Seasons can convert a season's names.
ALTER TABLE seasons ADD COLUMN division_names text NOT NULL DEFAULT 'former' CHECK (division_names IN ('former', 'current'));
-- Seasons created from now on use today's names (SportsEngine imports are converted on the way in).
ALTER TABLE seasons ALTER COLUMN division_names SET DEFAULT 'current';
