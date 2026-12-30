-- The "Current Season" placeholder created at setup (002_seasons) is a separate, empty season once the
-- real seasons exist, so it shows up blank next to the actual current season. Remove it, but only when
-- another season is current and nothing at all was recorded in it.
DELETE FROM seasons s
 WHERE s.name = 'Current Season'
   AND NOT s.is_current
   AND EXISTS (SELECT 1 FROM seasons c WHERE c.is_current AND c.id <> s.id)
   AND NOT EXISTS (SELECT 1 FROM season_players WHERE season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM ratings WHERE season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM rating_contests WHERE season_id = s.id OR original_season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM rating_requests WHERE season_id = s.id OR original_season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM rating_suggestions WHERE season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM paper_forms WHERE season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM analytics_snapshots WHERE season_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM season_players WHERE carried_from_season_id = s.id);
