-- Open appeals and rating requests follow the player into the next season. original_season_id keeps
-- the season they were made in; season_id is the season they're decided in.
ALTER TABLE rating_contests ADD COLUMN original_season_id integer REFERENCES seasons(id) ON DELETE SET NULL;
ALTER TABLE rating_requests ADD COLUMN original_season_id integer REFERENCES seasons(id) ON DELETE SET NULL;

-- Open ones in seasons that are already archived move to the current season.
UPDATE rating_contests c
   SET original_season_id = c.season_id, season_id = cur.id
  FROM seasons s, seasons cur
 WHERE c.status = 'open' AND s.id = c.season_id AND s.archived_at IS NOT NULL AND cur.is_current AND cur.id <> c.season_id;
UPDATE rating_requests q
   SET original_season_id = q.season_id, season_id = cur.id
  FROM seasons s, seasons cur
 WHERE q.status = 'open' AND s.id = q.season_id AND s.archived_at IS NOT NULL AND cur.is_current AND cur.id <> q.season_id;
