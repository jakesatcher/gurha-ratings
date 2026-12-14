-- Roster rules per league per season, set by admins (the points cap stays in league_caps):
--   max_rating  the highest rating a regular player may have (e.g. 5.00)
--   top_rating  a threshold (e.g. 4.00) and max_top how many regular players may be rated over it (e.g. 2)
-- Goalies, subs and unrated players aren't checked. division '' means teams with no league.
CREATE TABLE league_rules (
  season_id   integer NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  division    text NOT NULL,
  max_rating  numeric(5,2) CHECK (max_rating >= 0 AND max_rating <= 20),
  top_rating  numeric(5,2) CHECK (top_rating >= 0 AND top_rating <= 20),
  max_top     integer CHECK (max_top >= 0 AND max_top <= 99),
  updated_by  integer REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, division)
);

-- A player on a team that an admin has exempted from the rating rules (they still count toward the
-- team's points).
CREATE TABLE team_exceptions (
  team_id     integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  player_id   integer NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  reason      text NOT NULL,
  created_by  integer REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, player_id)
);
