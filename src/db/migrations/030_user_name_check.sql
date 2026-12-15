-- Admins can mark an account whose name doesn't match a listed player as checked (kept on purpose).
ALTER TABLE users ADD COLUMN name_checked_at timestamptz;
ALTER TABLE users ADD COLUMN name_checked_by integer REFERENCES users(id) ON DELETE SET NULL;
