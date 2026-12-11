-- League analytics snapshots, recomputed by admins on demand (POST /api/analytics/refresh).
CREATE TABLE analytics_snapshots (
  id          serial PRIMARY KEY,
  season_id   integer NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  data        jsonb NOT NULL,
  created_by  integer REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX analytics_snapshots_season_idx ON analytics_snapshots (season_id, id DESC);
