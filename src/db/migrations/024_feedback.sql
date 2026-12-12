-- Site feedback and suggestions from anyone (signed in or not). Admins are emailed when one arrives and
-- reply from Admin → Feedback; replies are emailed to the sender and kept on the thread.
CREATE TABLE feedback (
  id          serial PRIMARY KEY,
  user_id     integer REFERENCES users(id) ON DELETE SET NULL,
  name        text NOT NULL,
  email       text NOT NULL,
  category    text NOT NULL CHECK (category IN ('idea', 'problem', 'question', 'other')),
  page        text,
  message     text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_by   integer REFERENCES users(id) ON DELETE SET NULL,
  closed_at   timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX feedback_status_idx ON feedback (status, created_at DESC);
CREATE INDEX feedback_user_idx ON feedback (user_id, created_at DESC);

CREATE TABLE feedback_replies (
  id           serial PRIMARY KEY,
  feedback_id  integer NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  sent_by      integer REFERENCES users(id) ON DELETE SET NULL,
  to_address   text NOT NULL,
  subject      text NOT NULL,
  body         text NOT NULL,
  status       text NOT NULL CHECK (status IN ('sent', 'failed')),
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX feedback_replies_feedback_idx ON feedback_replies (feedback_id, created_at);
