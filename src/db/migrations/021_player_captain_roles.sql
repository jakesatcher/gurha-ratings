-- Roles are now Admin, Rater, Player and Captain. Viewers become Players (read-only).
-- Players register themselves: the account works once they confirm their email (no approval, no 2FA).
-- Captains are players who can add and edit names and numbers on their own team.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = 'player' WHERE role = 'viewer';
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'rater', 'player', 'captain'));

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_requested_role_check;
UPDATE users SET requested_role = 'player' WHERE requested_role = 'viewer';
ALTER TABLE users ADD CONSTRAINT users_requested_role_check CHECK (requested_role IN ('rater', 'player'));

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('unverified', 'pending', 'approved', 'rejected', 'disabled'));

ALTER TABLE users ADD COLUMN captain_team_id integer REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN email_verify_hash text;
ALTER TABLE users ADD COLUMN email_verify_expires timestamptz;
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
