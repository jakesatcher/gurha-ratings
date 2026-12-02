-- Level names change (points and meaning unchanged): D3 → D2, D2 → D1, D1/C2 → C2. C1/B2, B1/A2,
-- A and BEG stay. Each statement maps old → new in one pass, so D2 → D1 and D3 → D2 can't collide.
UPDATE rating_scores
   SET grade = CASE split_part(grade, ':', 1) WHEN 'D3' THEN 'D2' WHEN 'D2' THEN 'D1' ELSE 'C2' END
               || CASE WHEN position(':' IN grade) > 0 THEN ':' || split_part(grade, ':', 2) ELSE '' END
 WHERE split_part(grade, ':', 1) IN ('D3', 'D2', 'D1/C2');

UPDATE season_players SET level_override = CASE level_override WHEN 'D3' THEN 'D2' WHEN 'D2' THEN 'D1' ELSE 'C2' END
 WHERE level_override IN ('D3', 'D2', 'D1/C2');
UPDATE ratings SET final_level = CASE final_level WHEN 'D3' THEN 'D2' WHEN 'D2' THEN 'D1' ELSE 'C2' END
 WHERE final_level IN ('D3', 'D2', 'D1/C2');
UPDATE rating_contests SET requested_level = CASE requested_level WHEN 'D3' THEN 'D2' WHEN 'D2' THEN 'D1' ELSE 'C2' END
 WHERE requested_level IN ('D3', 'D2', 'D1/C2');
