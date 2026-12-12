'use strict';

// Admin → Feedback: read site feedback, reply by email from the site, and close or reopen items.
//   GET  /admin/feedback[?show=open|closed|all]
//   POST /admin/feedback/:id/reply    email the sender (kept on the thread); optionally close
//   POST /admin/feedback/:id/status   open | closed
const express = require('express');
const db = require('../db');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const { audit } = require('../lib/audit');

const router = express.Router();
const fid = (req) => Number(req.params.id) || 0;
const showOf = (v) => (['closed', 'all'].includes(v) ? v : 'open');
const backTo = (req, id) => `/admin/feedback${showOf(req.body.show) === 'open' ? '' : `?show=${showOf(req.body.show)}`}#feedback-${id}`;

router.get('/feedback', async (req, res) => {
  const show = showOf(req.query.show);
  const items = await db.many(
    `SELECT f.*, u.role AS user_role, c.name AS closed_by_name
       FROM feedback f LEFT JOIN users u ON u.id = f.user_id LEFT JOIN users c ON c.id = f.closed_by
      WHERE ($1 = 'all' OR f.status = $1) ORDER BY f.created_at DESC LIMIT 200`,
    [show]
  );
  const replies = items.length
    ? await db.many(
        `SELECT r.*, u.name AS sent_by_name FROM feedback_replies r LEFT JOIN users u ON u.id = r.sent_by
          WHERE r.feedback_id = ANY($1::int[]) ORDER BY r.created_at`,
        [items.map((i) => i.id)]
      )
    : [];
  const counts = await db.one(`SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'closed')::int AS closed FROM feedback`);
  res.render('admin/feedback', { title: 'Feedback', items, replies, counts, show, kinds: emails.FEEDBACK_KINDS });
});

router.post('/feedback/:id/reply', async (req, res) => {
  const item = await db.one('SELECT * FROM feedback WHERE id = $1', [fid(req)]);
  if (!item) return res.redirect('/admin/feedback');
  const subject = String(req.body.subject || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 150) || 'About your feedback on GURHA Ratings';
  const body = String(req.body.body || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 5000);
  if (body.length < 2) {
    req.flash('error', 'Write a message before sending.');
    return res.redirect(backTo(req, item.id));
  }
  if (!mailer.SAFE_ADDRESS.test(item.email)) {
    req.flash('error', `Can't email ${item.email}: it isn't a valid address.`);
    return res.redirect(backTo(req, item.id));
  }
  const email = emails.feedbackReply({
    name: item.name, body, original: item.message, sentDate: res.locals.fmtDate(item.created_at),
    adminName: req.body.sign === 'on' ? req.user.name : null,
  });
  let status = 'sent';
  let error = null;
  try {
    await mailer.send({ to: item.email, ...email, subject, replyTo: req.user.email, idempotencyKey: `feedback-reply-${item.id}-${Date.now()}` });
  } catch (err) {
    status = 'failed';
    error = String(err.message || err).slice(0, 500);
  }
  await db.query(
    'INSERT INTO feedback_replies (feedback_id, sent_by, to_address, subject, body, status, error) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [item.id, req.user.id, item.email, subject, body, status, error]
  );
  await audit(req.user.id, 'feedback_reply_sent', 'feedback', item.id, { to: item.email, status });
  if (status === 'sent' && req.body.close === 'on' && item.status === 'open') {
    await db.query(`UPDATE feedback SET status = 'closed', closed_by = $1, closed_at = now() WHERE id = $2`, [req.user.id, item.id]);
    await audit(req.user.id, 'feedback_closed', 'feedback', item.id, {});
  }
  if (status === 'sent') req.flash('success', `Reply sent to ${item.name} (${item.email}).`);
  else req.flash('error', `The email to ${item.email} couldn't be sent: ${error}. Your reply was saved on the thread; try again later.`);
  res.redirect(backTo(req, item.id));
});

router.post('/feedback/:id/status', async (req, res) => {
  const item = await db.one('SELECT * FROM feedback WHERE id = $1', [fid(req)]);
  if (!item) return res.redirect('/admin/feedback');
  const to = req.body.status === 'open' ? 'open' : 'closed';
  if (to !== item.status) {
    await db.query(
      to === 'closed'
        ? `UPDATE feedback SET status = 'closed', closed_by = $1, closed_at = now() WHERE id = $2`
        : `UPDATE feedback SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = $2 AND $1::int IS NOT NULL`,
      [req.user.id, item.id]
    );
    await audit(req.user.id, to === 'closed' ? 'feedback_closed' : 'feedback_reopened', 'feedback', item.id, {});
    req.flash('success', to === 'closed' ? 'Feedback closed.' : 'Feedback reopened.');
  }
  res.redirect(backTo(req, item.id));
});

module.exports = router;
