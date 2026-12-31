-- SportsEngine registration reports name teams their own way ("TEAM 2 KING KITCHENS FM", "TEAM 3 WARRIORS").
-- An admin's choice of which team a label means is remembered per season, so later uploads match on their own.
CREATE TABLE registration_team_map (
  season_id   integer NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  division    text NOT NULL,
  label       text NOT NULL,
  team_id     integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  updated_by  integer REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, division, label)
);
