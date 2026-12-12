'use strict';

// Site feedback and suggestions, from anyone. Admins are emailed (if they get notifications) and
// reply from Admin → Feedback. Signed-in users see their own feedback and the replies here.
//   GET  /feedback[?from=<path>]   the form (and, signed in, "Your feedback")
//   POST /feedback                 send it
const express = require('express');
const config = require('../config');
const db = require('../db');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const { audit } = require('../lib/audit');
const { contestLimiter, searchLimiter } = require('../lib/limits');
const { cleanText } = require('./public');

const router = express.Router();
const CATEGORIES = Object.keys(emails.FEEDBACK_KINDS);

// A path on this site the feedback is about ("/players/12"), never another site's address.
const sitePath = (v) => {
  const s = cleanText(v, 200);
  return /^\/(?!\/)[^\s<>"]*$/.test(s) ? s : '';
};

async function render(req, res, { values, errors = [], status = 200 }) {
  const mine = req.user
    ? await db.many(
        `SELECT f.*, coalesce(json_agg(json_build_object('body', r.body, 'created_at', r.created_at) ORDER BY r.created_at)
                  FILTER (WHERE r.id IS NOT NULL AND r.status = 'sent'), '[]') AS replies
           FROM feedback f LEFT JOIN feedback_replies r ON r.feedback_id = f.id
          WHERE f.user_id = $1 GROUP BY f.id ORDER BY f.created_at DESC LIMIT 20`,
        [req.user.id]
      )
    : [];
  res.status(status).render('public/feedback', { title: 'Feedback', values, errors, categories: emails.FEEDBACK_KINDS, mine });
}

router.get('/feedback', searchLimiter, async (req, res) => {
  const values = { category: CATEGORIES.includes(req.query.type) ? req.query.type : 'idea', page: sitePath(req.query.from) };
  if (req.user) Object.assign(values, { name: req.user.name || '', email: req.user.email || '' });
  await render(req, res, { values });
});

router.post('/feedback', contestLimiter, async (req, res) => {
  const values = {
    name: cleanText(req.body.name, 100),
    email: cleanText(req.body.email, 200).toLowerCase(),
    category: CATEGORIES.includes(req.body.category) ? req.body.category : 'other',
    page: sitePath(req.body.page),
    message: cleanText(req.body.message, 3000, { multiline: true }),
  };
  const done = () => {
    req.flash('success', 'Thanks for your feedback. It was sent to the site admins, who may reply by email.');
    return res.redirect(req.user ? '/feedback' : values.page || '/');
  };
  if (cleanText(req.body.website, 200)) return done(); // honeypot
  const errors = [];
  if (values.name.length < 2) errors.push('Enter your name.');
  if (!mailer.SAFE_ADDRESS.test(values.email)) errors.push('Enter a valid email address so we can reply.');
  if (values.message.length < 10) errors.push('Tell us a bit more (at least 10 characters).');
  if (/<\s*\/?\s*(script|iframe|object|embed|style|link|meta|svg)\b|javascript:/i.test(`${values.name} ${values.message}`)) {
    errors.push('Please remove the HTML or code from your message.');
  }
  if (errors.length) return render(req, res, { values, errors, status: 422 });

  const row = await db.one(
    'INSERT INTO feedback (user_id, name, email, category, page, message) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [req.user ? req.user.id : null, values.name, values.email, values.category, values.page || null, values.message]
  );
  await audit(req.user ? req.user.id : null, 'feedback_received', 'feedback', row.id, { category: values.category, from: values.name });

  const admins = await db.many(`SELECT id, email FROM users WHERE role = 'admin' AND status = 'approved' AND can_login AND notify_access_requests AND email IS NOT NULL`);
  const { n: openCount } = await db.one(`SELECT count(*)::int AS n FROM feedback WHERE status = 'open'`);
  for (const a of admins) {
    mailer.sendQuietly({
      to: a.email, userId: a.id, replyTo: values.email,
      ...emails.feedbackReceived({ ...values, reviewUrl: `${config.appUrl}/admin/feedback#feedback-${row.id}`, openCount }),
    });
  }
  return done();
});

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
