-- New points scale (December 2026). Each rating keeps the level and Low/Medium/High step it records;
-- only the points change:
--   BEG 0 · D2 1/2/3 (was 1/1.5/2) · D1 4/5/6 (was 3/4/5) · C2 7/8/9 (was 6/7/8)
--   C1/B2 10/11/12 (was 9/10/11) · B1/A2 13/14/15 (was 12/13/14) · A 20 (was 15)
-- rescore_2026_12 records every rated player's average and level before and after, for the How it
-- works page and for admins.

CREATE TABLE rescore_2026_12 (
  season_id  integer NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  player_id  integer NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  ratings    integer NOT NULL,
  old_avg    numeric(6,2) NOT NULL,
  old_level  text NOT NULL,
  new_avg    numeric(6,2),
  new_level  text,
  PRIMARY KEY (season_id, player_id)
);

-- The ratings that count: level-scale, not disqualified, scored on the overall rating.
CREATE TEMP VIEW counted_scores AS
  SELECT r.season_id, r.player_id, rs.rating_id, rs.score
    FROM ratings r
    JOIN rating_scores rs ON rs.rating_id = r.id
    JOIN categories c ON c.id = rs.category_id AND c.key = 'overall'
   WHERE r.scale = 2 AND r.disqualified_at IS NULL;

INSERT INTO rescore_2026_12 (season_id, player_id, ratings, old_avg, old_level)
SELECT season_id, player_id, count(*), round(avg(score), 2),
       CASE WHEN round(round(avg(score), 2)) <= 0 THEN 'BEG'
            WHEN round(round(avg(score), 2)) <= 2 THEN 'D2'
            WHEN round(round(avg(score), 2)) <= 5 THEN 'D1'
            WHEN round(round(avg(score), 2)) <= 8 THEN 'C2'
            WHEN round(round(avg(score), 2)) <= 11 THEN 'C1/B2'
            WHEN round(round(avg(score), 2)) <= 14 THEN 'B1/A2'
            ELSE 'A' END
  FROM counted_scores GROUP BY season_id, player_id;

UPDATE rating_scores SET score = CASE grade
    WHEN 'BEG' THEN 0
    WHEN 'D2:L' THEN 1 WHEN 'D2:M' THEN 2 WHEN 'D2:H' THEN 3
    WHEN 'D1:L' THEN 4 WHEN 'D1:M' THEN 5 WHEN 'D1:H' THEN 6
    WHEN 'C2:L' THEN 7 WHEN 'C2:M' THEN 8 WHEN 'C2:H' THEN 9
    WHEN 'C1/B2:L' THEN 10 WHEN 'C1/B2:M' THEN 11 WHEN 'C1/B2:H' THEN 12
    WHEN 'B1/A2:L' THEN 13 WHEN 'B1/A2:M' THEN 14 WHEN 'B1/A2:H' THEN 15
    WHEN 'A' THEN 20
    ELSE score END
 WHERE grade IS NOT NULL;

UPDATE rescore_2026_12 x
   SET new_avg = n.avg,
       new_level = CASE WHEN round(n.avg) <= 0 THEN 'BEG'
                        WHEN round(n.avg) <= 3 THEN 'D2'
                        WHEN round(n.avg) <= 6 THEN 'D1'
                        WHEN round(n.avg) <= 9 THEN 'C2'
                        WHEN round(n.avg) <= 12 THEN 'C1/B2'
                        WHEN round(n.avg) <= 17 THEN 'B1/A2'
                        ELSE 'A' END
  FROM (SELECT season_id, player_id, round(avg(score), 2) AS avg FROM counted_scores GROUP BY season_id, player_id) n
 WHERE n.season_id = x.season_id AND n.player_id = x.player_id;

DROP VIEW counted_scores;

-- Team caps are now 17 × the middle points of the league's level (see src/lib/teamscore.js). Caps
-- entered on the old scale no longer apply: record them in the audit log and clear them. Admins can
-- still enter a cap for a league to override the automatic one.
INSERT INTO audit_log (actor_id, action, entity, entity_id, details)
SELECT NULL, 'league_cap_cleared', 'season', season_id,
       jsonb_build_object('division', division, 'max_points', max_points, 'reason', 'New points scale: caps are now 17 × the middle points of the league level')
  FROM league_caps;
DELETE FROM league_caps;
