-- Anyone can request a (new) rating for a player, listed or not; raters and admins handle requests
-- under Reviews.
CREATE TABLE rating_requests (
  id            serial PRIMARY KEY,
  player_id     integer REFERENCES players(id) ON DELETE SET NULL,
  season_id     integer REFERENCES seasons(id) ON DELETE SET NULL,
  player_name   text,            -- for players who aren't listed
  team_text     text,
  jersey        text,
  name          text NOT NULL,   -- who's asking
  email         text NOT NULL,
  user_id       integer REFERENCES users(id) ON DELETE SET NULL,
  next_game_at  timestamptz,
  message       text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  admin_note    text,
  resolved_by   integer REFERENCES users(id) ON DELETE SET NULL,
  resolved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rating_requests_status_idx ON rating_requests (status, created_at DESC);

-- Players suggest a rating for a player; when a rater or admin approves it, it becomes a rating
-- (source 'suggestion', credited to the player who suggested it) and counts in the averages.
CREATE TABLE rating_suggestions (
  id             serial PRIMARY KEY,
  season_id      integer NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  player_id      integer NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  user_id        integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grade          text NOT NULL,
  score          numeric(5,2) NOT NULL,
  comment        text,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by     integer REFERENCES users(id) ON DELETE SET NULL,
  decided_at     timestamptz,
  decision_note  text,
  rating_id      integer REFERENCES ratings(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rating_suggestions_one_pending ON rating_suggestions (season_id, player_id, user_id) WHERE status = 'pending';
CREATE INDEX rating_suggestions_status_idx ON rating_suggestions (status, created_at DESC);

ALTER TABLE ratings DROP CONSTRAINT IF EXISTS ratings_source_check;
ALTER TABLE ratings ADD CONSTRAINT ratings_source_check CHECK (source IN ('online', 'paper', 'suggestion'));
