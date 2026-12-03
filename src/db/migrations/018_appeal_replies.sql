-- Emails admins send from the site in reply to a rating appeal, kept as the appeal's history.
CREATE TABLE appeal_replies (
  id           serial PRIMARY KEY,
  appeal_id    integer NOT NULL REFERENCES rating_contests(id) ON DELETE CASCADE,
  sent_by      integer REFERENCES users(id) ON DELETE SET NULL,
  to_address   text NOT NULL,
  subject      text NOT NULL,
  body         text NOT NULL,
  status       text NOT NULL CHECK (status IN ('sent', 'failed')),
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX appeal_replies_appeal_idx ON appeal_replies (appeal_id, created_at);
