'use strict';

// Reviews: rating appeals (and reevaluation requests) from players, and third reviews of players whose
// raters disagree. Open to raters and admins, who can resolve appeals, reply by email, and close or
// reopen third reviews.
const express = require('express');
const db = require('../db');
const R = require('../lib/ratings');
const roster = require('../lib/roster');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const { audit } = require('../lib/audit');
const { formatDateTime } = require('../lib/when');
const { requireRater } = require('../middleware/auth');

const router = express.Router();
router.use('/reviews', requireRater);
const id = (req) => Number(req.params.id) || 0;
const backTo = (req, entry) => (req.body.return_to === 'list' ? '/reviews/third' : `/players/${entry.id}`);

router.get('/reviews', (req, res) => res.redirect('/reviews/appeals'));

// Counts for the Reviews tabs.
router.use('/reviews', async (req, res, next) => {
  if (req.method !== 'GET') return next();
  res.locals.reviewCounts = await db.one(
    `SELECT (SELECT count(*) FROM rating_contests WHERE status = 'open')::int AS appeals,
            (SELECT count(*) FROM rating_requests WHERE status = 'open')::int AS requests,
            (SELECT count(*) FROM rating_suggestions WHERE status = 'pending')::int AS suggestions`
  );
  next();
});

// ---------- Rating appeals (and reevaluation requests) from the public ----------

router.get('/reviews/appeals', async (req, res) => {
  const show = ['all', 'reevaluations'].includes(req.query.show) ? req.query.show : 'open';
  const contests = await db.many(
    `SELECT c.*, p.first_name, p.last_name, s.name AS season_name, u.name AS resolved_by_name
       FROM rating_contests c
       JOIN players p ON p.id = c.player_id
       LEFT JOIN seasons s ON s.id = c.season_id
       LEFT JOIN users u ON u.id = c.resolved_by
      ${show === 'open' ? "WHERE c.status = 'open'" : show === 'reevaluations' ? "WHERE c.status = 'open' AND c.reevaluation" : ''}
      ORDER BY (c.status = 'open') DESC, ${show === 'reevaluations' ? 'c.next_game_at ASC NULLS LAST,' : ''} c.created_at DESC
      LIMIT 200`
  );
  const counts = await db.one(
    `SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'open' AND reevaluation)::int AS reevaluations FROM rating_contests`
  );
  const replies = contests.length
    ? await db.many(
        `SELECT r.*, u.name AS sent_by_name FROM appeal_replies r LEFT JOIN users u ON u.id = r.sent_by
          WHERE r.appeal_id = ANY($1::int[]) ORDER BY r.created_at`,
        [contests.map((c) => c.id)]
      )
    : [];
  for (const c of contests) c.replies = replies.filter((r) => r.appeal_id === c.id);
  res.render('reviews/appeals', { title: 'Rating appeals', contests, show, counts, formatDateTime: formatDateTime });
});

// Email the person who appealed, from the site. The reply is kept on the appeal; replies from the
// person come back to the admin who sent it (Reply-To), or to MAIL_REPLY_TO.
router.post('/reviews/appeals/:id/reply', async (req, res) => {
  const appeal = await db.one(
    `SELECT c.*, p.first_name, p.last_name FROM rating_contests c JOIN players p ON p.id = c.player_id WHERE c.id = $1`,
    [id(req)]
  );
  const back = String(req.body.return_show || '') === 'reevaluations' ? '/reviews/appeals?show=reevaluations' : String(req.body.return_show || '') === 'all' ? '/reviews/appeals?show=all' : '/reviews/appeals';
  if (!appeal) return res.redirect('/reviews/appeals');
  const playerName = `${appeal.first_name} ${appeal.last_name}`;
  const subject = String(req.body.subject || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 150) || `About your rating appeal for ${playerName}`;
  const body = String(req.body.body || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 5000);
  if (body.length < 2) {
    req.flash('error', 'Write a message before sending.');
    return res.redirect(`${back}#appeal-${appeal.id}`);
  }
  if (!mailer.SAFE_ADDRESS.test(appeal.email)) {
    req.flash('error', `Can't email ${appeal.email}: it isn't a valid address.`);
    return res.redirect(`${back}#appeal-${appeal.id}`);
  }
  const email = emails.appealReply({
    name: appeal.name,
    playerName,
    body,
    appealMessage: appeal.message,
    appealDate: res.locals.fmtDate(appeal.created_at),
    adminName: req.body.sign === 'on' ? req.user.name : null,
  });
  let status = 'sent';
  let error = null;
  try {
    await mailer.send({ to: appeal.email, ...email, subject, replyTo: req.user.email, idempotencyKey: `appeal-reply-${appeal.id}-${Date.now()}` });
  } catch (err) {
    status = 'failed';
    error = String(err.message || err).slice(0, 500);
  }
  await db.query(
    'INSERT INTO appeal_replies (appeal_id, sent_by, to_address, subject, body, status, error) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [appeal.id, req.user.id, appeal.email, subject, body, status, error]
  );
  await audit(req.user.id, 'appeal_reply_sent', 'player', appeal.player_id, { appeal_id: appeal.id, to: appeal.email, status });
  if (status === 'sent' && req.body.resolve === 'on' && appeal.status === 'open') {
    await db.query(`UPDATE rating_contests SET status = 'resolved', resolved_by = $1, resolved_at = now(), admin_note = coalesce(admin_note, 'Replied by email.') WHERE id = $2`, [req.user.id, appeal.id]);
    await audit(req.user.id, 'rating_appeal_resolved', 'player', appeal.player_id, { appeal_id: appeal.id, note: 'Replied by email.' });
  }
  if (status === 'sent') req.flash('success', `Email sent to ${appeal.name} (${appeal.email}).`);
  else req.flash('error', `The email to ${appeal.email} couldn't be sent: ${error}. Your message was saved on the appeal; try again later.`);
  res.redirect(`${back}#appeal-${appeal.id}`);
});

router.post('/reviews/appeals/:id', async (req, res) => {
  const contest = await db.one('SELECT * FROM rating_contests WHERE id = $1', [id(req)]);
  if (!contest) return res.redirect('/reviews/appeals');
  const resolve = req.body.action !== 'reopen';
  const note = String(req.body.admin_note || '').trim().slice(0, 2000) || null;
  if (resolve) {
    await db.query(`UPDATE rating_contests SET status = 'resolved', admin_note = $1, resolved_by = $2, resolved_at = now() WHERE id = $3`, [note, req.user.id, contest.id]);
  } else {
    await db.query(`UPDATE rating_contests SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = $1`, [contest.id]);
  }
  await audit(req.user.id, resolve ? 'rating_appeal_resolved' : 'rating_appeal_reopened', 'player', contest.player_id, { appeal_id: contest.id, note });
  req.flash('success', resolve ? 'Appeal marked resolved.' : 'Appeal reopened.');
  res.redirect(String(req.body.return_show || '') === 'reevaluations' ? '/reviews/appeals?show=reevaluations' : '/reviews/appeals');
});

// ---------- Third reviews ----------

// Players in the selected season whose raters' levels differ by 2+ levels, open first, then closed.
router.get('/reviews/third', async (req, res) => {
  if (!req.season) return res.redirect('/players');
  const players = await roster.searchRoster(req.season.id, { includeInactive: true });
  const summaries = await R.summariesForPlayers(players, req.season.id);
  const open = players.filter((p) => summaries.get(p.id).needsReview);
  const closed = players.filter((p) => summaries.get(p.id).reviewClosed);
  const closers = new Map(
    (await db.many('SELECT id, name FROM users WHERE id = ANY($1::int[])', [closed.map((p) => p.review_closed_by).filter(Boolean)])).map((u) => [u.id, u.name])
  );
  const byName = (a, b) => a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name);
  res.render('reviews/third', { title: 'Third reviews', open: open.sort(byName), closed: closed.sort(byName), summaries, closers });
});

// Third review: a rater or admin looked at a flagged player and no changes are needed, so close the
// flag for this season. It reopens by itself if the counted ratings change.
router.post('/reviews/players/:id/third-review', async (req, res) => {
  if (!req.season) return res.redirect('/players');
  const entry = await roster.seasonPlayer(req.season.id, id(req));
  if (!entry) return res.redirect(`/players/${id(req)}`);
  if (req.body.action === 'reopen') {
    await db.query('UPDATE season_players SET review_closed_at = NULL, review_closed_by = NULL, review_note = NULL, review_signature = NULL WHERE id = $1', [entry.season_player_id]);
    await audit(req.user.id, 'third_review_reopened', 'player', entry.id, { season_id: req.season.id });
    req.flash('success', 'Third review reopened.');
    return res.redirect(backTo(req, entry));
  }
  const { ratings, categories } = await R.loadRatings({ playerIds: [entry.id], seasonId: req.season.id });
  const summary = R.summarize(ratings, categories, { ...entry, review_signature: null });
  if (!summary.needsReview) {
    req.flash('info', `${entry.first_name} ${entry.last_name} isn't flagged for a third review.`);
    return res.redirect(`/players/${entry.id}`);
  }
  const note = String(req.body.note || '').trim().slice(0, 1000) || null;
  await db.query(
    'UPDATE season_players SET review_closed_at = now(), review_closed_by = $1, review_note = $2, review_signature = $3 WHERE id = $4',
    [req.user.id, note, summary.reviewSignature, entry.season_player_id]
  );
  await audit(req.user.id, 'third_review_closed', 'player', entry.id, { season_id: req.season.id, spread: summary.levelSpread, note });
  req.flash('success', `Third review closed for ${entry.first_name} ${entry.last_name}. It will reopen if the ratings change.`);
  res.redirect(backTo(req, entry));
});

// ---------- Rating requests ----------

router.get('/reviews/requests', async (req, res) => {
  const show = req.query.show === 'all' ? 'all' : 'open';
  const requests = await db.many(
    `SELECT q.*, p.first_name, p.last_name, s.name AS season_name, u.name AS resolved_by_name,
            (SELECT string_agg(t.name || coalesce(' #' || tr.jersey_number, ''), ', ' ORDER BY tr.is_sub, t.name)
               FROM season_players sp JOIN team_rosters tr ON tr.season_player_id = sp.id JOIN teams t ON t.id = tr.team_id
              WHERE sp.player_id = q.player_id AND sp.season_id = q.season_id) AS teams
       FROM rating_requests q
       LEFT JOIN players p ON p.id = q.player_id
       LEFT JOIN seasons s ON s.id = q.season_id
       LEFT JOIN users u ON u.id = q.resolved_by
      ${show === 'open' ? "WHERE q.status = 'open'" : ''}
      ORDER BY (q.status = 'open') DESC, q.next_game_at ASC NULLS LAST, q.created_at DESC
      LIMIT 200`
  );
  res.render('reviews/requests', { title: 'Rating requests', requests, show, formatDateTime });
});

router.post('/reviews/requests/:id', async (req, res) => {
  const q = await db.one('SELECT * FROM rating_requests WHERE id = $1', [id(req)]);
  if (!q) return res.redirect('/reviews/requests');
  const resolve = req.body.action !== 'reopen';
  const note = String(req.body.admin_note || '').trim().slice(0, 2000) || null;
  if (resolve) {
    await db.query(`UPDATE rating_requests SET status = 'resolved', admin_note = $1, resolved_by = $2, resolved_at = now() WHERE id = $3`, [note, req.user.id, q.id]);
  } else {
    await db.query(`UPDATE rating_requests SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = $1`, [q.id]);
  }
  await audit(req.user.id, resolve ? 'rating_request_resolved' : 'rating_request_reopened', 'rating_request', q.id, { note });
  req.flash('success', resolve ? 'Request marked resolved.' : 'Request reopened.');
  res.redirect(req.body.return_show === 'all' ? '/reviews/requests?show=all' : '/reviews/requests');
});

// ---------- Rating suggestions from players ----------

router.get('/reviews/suggestions', async (req, res) => {
  const show = req.query.show === 'all' ? 'all' : 'pending';
  const suggestions = await db.many(
    `SELECT x.*, p.first_name, p.last_name, s.name AS season_name, u.name AS user_name, u.email AS user_email, d.name AS decided_by_name,
            (SELECT string_agg(t.name || coalesce(' #' || tr.jersey_number, ''), ', ' ORDER BY tr.is_sub, t.name)
               FROM season_players sp JOIN team_rosters tr ON tr.season_player_id = sp.id JOIN teams t ON t.id = tr.team_id
              WHERE sp.player_id = x.player_id AND sp.season_id = x.season_id) AS teams
       FROM rating_suggestions x
       JOIN players p ON p.id = x.player_id
       JOIN seasons s ON s.id = x.season_id
       JOIN users u ON u.id = x.user_id
       LEFT JOIN users d ON d.id = x.decided_by
      ${show === 'pending' ? "WHERE x.status = 'pending'" : ''}
      ORDER BY (x.status = 'pending') DESC, x.created_at DESC
      LIMIT 200`
  );
  // Each player's current average, to compare with the suggestion.
  const current = new Map();
  for (const sid of new Set(suggestions.map((x) => x.season_id))) {
    const ids = suggestions.filter((x) => x.season_id === sid).map((x) => x.player_id);
    const rows = await roster.searchRoster(sid, { includeInactive: true });
    const summaries = await R.summariesForPlayers(rows.filter((r) => ids.includes(r.id)), sid);
    for (const [pid, sum] of summaries) current.set(`${sid}:${pid}`, sum);
  }
  res.render('reviews/suggestions', { title: 'Rating suggestions', suggestions, show, current });
});

router.post('/reviews/suggestions/:id', async (req, res) => {
  const x = await db.one(`SELECT * FROM rating_suggestions WHERE id = $1`, [id(req)]);
  const back = req.body.return_show === 'all' ? '/reviews/suggestions?show=all' : '/reviews/suggestions';
  if (!x) return res.redirect(back);
  if (x.status !== 'pending') {
    req.flash('info', 'That suggestion was already decided.');
    return res.redirect(back);
  }
  const note = String(req.body.note || '').trim().slice(0, 1000) || null;
  if (req.body.action === 'reject') {
    await db.query(`UPDATE rating_suggestions SET status = 'rejected', decided_by = $1, decided_at = now(), decision_note = $2 WHERE id = $3`, [req.user.id, note, x.id]);
    await audit(req.user.id, 'rating_suggestion_rejected', 'player', x.player_id, { suggestion_id: x.id, note });
    req.flash('success', 'Suggestion rejected.');
    return res.redirect(back);
  }
  // Approve: the suggestion becomes a rating credited to the player who made it.
  const categories = await R.getCategories();
  const body = { evidence: x.comment };
  for (const c of categories) body[`score_${c.id}`] = x.grade;
  const parsed = R.parseRatingForm(body, categories);
  if (parsed.errors.length) {
    req.flash('error', `This suggestion can't be approved: ${parsed.errors.join(' ')}`);
    return res.redirect(back);
  }
  try {
    await db.tx(async (c) => {
      const ratingId = await R.createRating(c, x.season_id, x.player_id, x.user_id, parsed.data, parsed.scores);
      await c.query(`UPDATE ratings SET source = 'suggestion' WHERE id = $1`, [ratingId]);
      await c.query(`UPDATE rating_suggestions SET status = 'approved', decided_by = $1, decided_at = now(), decision_note = $2, rating_id = $3 WHERE id = $4`, [req.user.id, note, ratingId, x.id]);
      await audit(req.user.id, 'rating_suggestion_approved', 'player', x.player_id, { suggestion_id: x.id, rating_id: ratingId, grade: x.grade }, c);
    });
  } catch (err) {
    if (err.code === '23505') {
      req.flash('error', 'This player already has a rating from that person this season, so the suggestion can\'t be added. Reject it, or delete the old rating first.');
      return res.redirect(back);
    }
    throw err;
  }
  req.flash('success', 'Suggestion approved and added to the player\'s ratings.');
  res.redirect(back);
});

module.exports = router;
