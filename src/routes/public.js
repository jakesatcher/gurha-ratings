'use strict';

// Public, signed-out pages: search players by name, see a player's teams, numbers and rating, read
// How it works, and appeal a rating (optionally asking for a reevaluation at the next game). Player
// pages deliberately show nothing else (no rating counts, raters, comments or personal details), and
// only the current season.
//
// Injection safety: every query is parameterized (user text is never put into SQL), LIKE wildcards
// in search text are escaped, all output goes through EJS's HTML escaping, and emails escape HTML and
// strip line breaks from headers.
const express = require('express');
const config = require('../config');
const db = require('../db');
const R = require('../lib/ratings');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const { audit } = require('../lib/audit');
const { searchLimiter, contestLimiter } = require('../lib/limits');
const levels = require('../lib/levels');
const { LEVELS } = levels;
const { parseLocalDateTime, formatDateTime } = require('../lib/when');

const router = express.Router();

const MAX_QUERY = 60;
const RELATIONSHIPS = ['I am this player', 'Teammate', 'Captain', 'Other'];

// Removes control characters (keeping line breaks where allowed) and trims to a length.
function cleanText(v, max, { multiline = false } = {}) {
  let s = String(v ?? '');
  s = multiline ? s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '') : s.replace(/[\u0000-\u001F\u007F]/g, ' ');
  s = s.replace(/[​-‏‪-‮⁦-⁩﻿]/g, ''); // invisible / direction-changing characters
  return (multiline ? s.replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ')).trim().slice(0, max);
}

// LIKE treats % and _ as wildcards; escape them (and the escape character) so search text is literal.
const likeLiteral = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

async function publicSeason() {
  return db.one('SELECT id, name FROM seasons ORDER BY is_current DESC, coalesce(start_date, created_at::date) DESC, id DESC LIMIT 1');
}

// Players on the season's roster who are visible to the public: active and not rater-added placeholders.
const PUBLIC_PLAYERS = `
  SELECT p.id, p.first_name, p.last_name, sp.level_override, sp.points_override, sp.carried_points,
         coalesce((SELECT json_agg(json_build_object('team', t.name, 'jersey', tr.jersey_number, 'sub', tr.is_sub) ORDER BY tr.is_sub, t.name)
                     FROM team_rosters tr JOIN teams t ON t.id = tr.team_id WHERE tr.season_player_id = sp.id), '[]'::json) AS teams
    FROM season_players sp JOIN players p ON p.id = sp.player_id
   WHERE sp.season_id = $1 AND p.active AND p.added_by IS NULL`;

// Only the fields the public pages show.
async function withRatings(players, seasonId) {
  const summaries = await R.summariesForPlayers(players, seasonId);
  return players.map((p) => {
    const s = summaries.get(p.id);
    return { id: p.id, first_name: p.first_name, last_name: p.last_name, teams: p.teams, rating: s.rated ? { level: s.level, points: s.avgOverall } : null };
  });
}

router.get('/', searchLimiter, async (req, res) => {
  if (req.user) return res.redirect('/players');
  const season = await publicSeason();
  const q = cleanText(req.query.q, MAX_QUERY);
  let results = null;
  let tooShort = false;
  if (q && season) {
    if (q.length < 2) {
      tooShort = true;
    } else {
      const pattern = `%${likeLiteral(q.toLowerCase())}%`;
      const rows = await db.many(
        `${PUBLIC_PLAYERS}
           AND (lower(p.first_name || ' ' || p.last_name) LIKE $2 ESCAPE '\\'
                OR lower(p.last_name || ', ' || p.first_name) LIKE $2 ESCAPE '\\'
                OR lower(p.last_name || ' ' || p.first_name) LIKE $2 ESCAPE '\\')
         ORDER BY lower(p.last_name), lower(p.first_name)
         LIMIT 50`,
        [season.id, pattern]
      );
      results = await withRatings(rows, season.id);
    }
  }
  res.render('public/search', { title: 'Player ratings', publicSeason: season, q, results, tooShort });
});

async function publicPlayer(req, res) {
  const season = await publicSeason();
  const id = Number(req.params.id);
  const row = season && Number.isInteger(id) && id > 0 ? await db.one(`${PUBLIC_PLAYERS} AND p.id = $2`, [season.id, id]) : null;
  if (!row) {
    res.status(404).render('error', { title: 'Not found', message: 'That player isn\'t listed. Try searching by name.' });
    return null;
  }
  const [player] = await withRatings([row], season.id);
  return { season, player };
}

router.get('/player/:id', searchLimiter, async (req, res) => {
  const found = await publicPlayer(req, res);
  if (!found) return;
  res.render('public/player', { title: `${found.player.first_name} ${found.player.last_name}`, publicSeason: found.season, player: found.player });
});

// How ratings work: who rates, the scale, how points become a level, and the level names.
router.get('/how-it-works', async (req, res) => {
  // How the December 2026 rescoring affected rated players (counts for everyone; names for raters/admins).
  const impact = await db.one(
    `SELECT count(*)::int AS players, count(*) FILTER (WHERE new_level IS DISTINCT FROM old_level)::int AS changed,
            round(avg(new_avg - old_avg), 2) AS avg_change
       FROM rescore_2026_12 WHERE new_avg IS NOT NULL`
  );
  const moves = await db.many(
    `SELECT old_level, new_level, count(*)::int AS n FROM rescore_2026_12
      WHERE new_avg IS NOT NULL AND new_level IS DISTINCT FROM old_level GROUP BY old_level, new_level ORDER BY n DESC`
  );
  const changedPlayers = req.user && req.user.canRate
    ? await db.many(
        `SELECT x.*, p.first_name, p.last_name, s.name AS season_name FROM rescore_2026_12 x
           JOIN players p ON p.id = x.player_id JOIN seasons s ON s.id = x.season_id
          WHERE x.new_level IS DISTINCT FROM x.old_level AND x.new_avg IS NOT NULL
          ORDER BY s.id DESC, lower(p.last_name), lower(p.first_name) LIMIT 500`
      )
    : [];
  res.render('public/how', {
    title: 'How it works', bands: levels.BANDS, bounds: levels.BOUNDS, maxPoints: levels.MAX_POINTS, stepNames: levels.STEP_NAMES,
    rosterSize: require('../lib/teamscore').ROSTER_SIZE, impact, moves, changedPlayers,
  });
});

// User guide: a players section and a captains section. Open to everyone.
router.get('/help', async (req, res) => {
  const myTeam = req.user && req.user.isCaptain
    ? await db.one('SELECT id, name FROM teams WHERE id = $1', [req.user.captain_team_id])
    : null;
  res.render('public/help', { title: 'User guide', myTeam, rosterSize: require('../lib/teamscore').ROSTER_SIZE });
});

// "Contest rating" was renamed "Appeal rating"; old links still work.
router.get('/player/:id/contest', (req, res) => res.redirect(301, `/player/${Number(req.params.id) || 0}/appeal`));

const renderAppeal = (res, { season, player, values = {}, errors = [], status = 200 }) =>
  res.status(status).render('public/appeal', {
    title: 'Appeal a rating', publicSeason: season, player, values, errors, relationships: RELATIONSHIPS, levelChoices: LEVELS,
  });

router.get('/player/:id/appeal', searchLimiter, async (req, res) => {
  const found = await publicPlayer(req, res);
  if (!found) return;
  const values = req.user ? { name: req.user.name || '', email: req.user.email || '' } : {};
  renderAppeal(res, { ...found, values });
});

router.post(['/player/:id/appeal', '/player/:id/contest'], contestLimiter, async (req, res) => {
  const found = await publicPlayer(req, res);
  if (!found) return;
  const { season, player } = found;
  const values = {
    name: cleanText(req.body.name, 100),
    email: cleanText(req.body.email, 200).toLowerCase(),
    relationship: RELATIONSHIPS.includes(req.body.relationship) ? req.body.relationship : '',
    requested_level: LEVELS.includes(req.body.requested_level) ? req.body.requested_level : '',
    message: cleanText(req.body.message, 2000, { multiline: true }),
    reevaluation: req.body.reevaluation === 'on' || req.body.reevaluation === 'yes',
    next_game: cleanText(req.body.next_game, 40), // not cut to 16: extra characters must fail the strict date check
  };
  // Honeypot: a hidden field people never see. Bots that fill it get a normal-looking thank-you.
  if (cleanText(req.body.website, 200)) {
    req.flash('success', 'Thanks. Your request was sent to the GURHA admins.');
    return res.redirect(req.user ? `/players/${player.id}` : `/player/${player.id}`);
  }
  const errors = [];
  if (values.name.length < 2) errors.push('Enter your name.');
  if (!mailer.SAFE_ADDRESS.test(values.email)) errors.push('Enter a valid email address so an admin can reply.');
  if (!values.requested_level) errors.push('Choose the rating you think the player should have.');
  if (values.message.length < 20) errors.push('Explain why the current rating is inaccurate (at least 20 characters).');
  let nextGameAt = null;
  if (values.reevaluation) {
    nextGameAt = parseLocalDateTime(values.next_game);
    const now = Date.now();
    if (!nextGameAt) errors.push('Enter the date and time of your next game for the reevaluation.');
    else if (nextGameAt.getTime() < now - 60 * 60 * 1000) errors.push('The next game date and time is in the past.');
    else if (nextGameAt.getTime() > now + 366 * 24 * 60 * 60 * 1000) errors.push('The next game must be within the next year.');
  }
  if (/<\s*\/?\s*(script|iframe|object|embed|style|link|meta|svg)\b|javascript:/i.test(`${values.name} ${values.message}`)) {
    errors.push('Please remove the HTML or code from your message.');
  }
  if (errors.length) {
    return renderAppeal(res, { season, player, values, errors, status: 422 });
  }
  const contest = await db.one(
    `INSERT INTO rating_contests (player_id, season_id, name, email, relationship, requested_level, message, reevaluation, next_game_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [player.id, season.id, values.name, values.email, values.relationship || null, values.requested_level, values.message, values.reevaluation, nextGameAt]
  );
  await audit(null, 'rating_appealed', 'player', player.id, { appeal_id: contest.id, season_id: season.id, from: values.name, reevaluation: values.reevaluation });

  const admins = await db.many(`SELECT id, email FROM users WHERE role = 'admin' AND status = 'approved' AND can_login AND notify_access_requests AND email IS NOT NULL`);
  const { n: openCount } = await db.one(`SELECT count(*)::int AS n FROM rating_contests WHERE status = 'open'`);
  for (const a of admins) {
    mailer.sendQuietly({
      to: a.email,
      userId: a.id,
      replyTo: values.email,
      ...emails.ratingContest({
        playerName: `${player.first_name} ${player.last_name}`,
        teams: player.teams.map((t) => t.team).join(', '),
        name: values.name,
        email: values.email,
        relationship: values.relationship,
        currentLevel: player.rating ? player.rating.level : null,
        requestedLevel: values.requested_level,
        message: values.message,
        reevaluation: values.reevaluation ? formatDateTime(nextGameAt) : null,
        reviewUrl: `${config.appUrl}/reviews/appeals`,
        openCount,
      }),
    });
  }
  req.flash('success', `Thanks. Your appeal${values.reevaluation ? ' and reevaluation request were' : ' was'} sent to the GURHA rating committee, who will review it and may reply by email.`);
  res.redirect(req.user ? `/players/${player.id}` : `/player/${player.id}`);
});

// ---------- Request a new rating (anyone) ----------
// For a listed player (?player=<id>) or someone not listed yet (name, team, number typed in).

async function requestTarget(req) {
  const id = Number(req.query.player || (req.body && req.body.player_id));
  if (!Number.isInteger(id) || id <= 0) return null;
  const season = await publicSeason();
  const row = season ? await db.one(`${PUBLIC_PLAYERS} AND p.id = $2`, [season.id, id]) : null;
  return row ? { season, player: row } : null;
}

const renderRequest = (req, res, { target, values = {}, errors = [], status = 200 }) =>
  res.status(status).render('public/request', { title: 'Request a rating', target, values, errors });

router.get('/request-rating', searchLimiter, async (req, res) => {
  const target = await requestTarget(req);
  const values = req.user ? { name: req.user.name || '', email: req.user.email || '' } : {};
  if (!target && req.query.name) values.player_name = cleanText(req.query.name, 100);
  renderRequest(req, res, { target, values });
});

router.post('/request-rating', contestLimiter, async (req, res) => {
  const target = await requestTarget(req);
  const values = {
    player_name: cleanText(req.body.player_name, 100),
    team_text: cleanText(req.body.team_text, 100),
    jersey: cleanText(req.body.jersey, 10).replace(/^#/, ''),
    name: cleanText(req.body.name, 100),
    email: cleanText(req.body.email, 200).toLowerCase(),
    next_game: cleanText(req.body.next_game, 40),
    message: cleanText(req.body.message, 2000, { multiline: true }),
  };
  const done = () => {
    req.flash('success', 'Thanks. Your rating request was sent to the GURHA rating committee.');
    return res.redirect(target ? (req.user ? `/players/${target.player.id}` : `/player/${target.player.id}`) : '/');
  };
  if (cleanText(req.body.website, 200)) return done(); // honeypot
  const errors = [];
  if (!target && values.player_name.length < 3) errors.push("Enter the player's name.");
  if (values.jersey && !/^[0-9A-Za-z]{1,5}$/.test(values.jersey)) errors.push('The number can only contain letters and digits.');
  if (values.name.length < 2) errors.push('Enter your name.');
  if (!mailer.SAFE_ADDRESS.test(values.email)) errors.push('Enter a valid email address so the committee can reply.');
  let nextGameAt = null;
  if (values.next_game) {
    nextGameAt = parseLocalDateTime(values.next_game);
    if (!nextGameAt) errors.push('Enter the next game as a date and time, or leave it blank.');
    else if (nextGameAt.getTime() < Date.now() - 60 * 60 * 1000) errors.push('The next game date and time is in the past.');
    else if (nextGameAt.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) errors.push('The next game must be within the next year.');
  }
  if (/<\s*\/?\s*(script|iframe|object|embed|style|link|meta|svg)\b|javascript:/i.test(`${values.player_name} ${values.team_text} ${values.name} ${values.message}`)) {
    errors.push('Please remove the HTML or code from your request.');
  }
  if (errors.length) return renderRequest(req, res, { target, values, errors, status: 422 });

  const season = target ? target.season : await publicSeason();
  const row = await db.one(
    `INSERT INTO rating_requests (player_id, season_id, player_name, team_text, jersey, name, email, user_id, next_game_at, message)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [target ? target.player.id : null, season ? season.id : null, target ? null : values.player_name, target ? null : values.team_text || null,
      target ? null : values.jersey || null, values.name, values.email, req.user ? req.user.id : null, nextGameAt, values.message || null]
  );
  await audit(req.user ? req.user.id : null, 'rating_requested', target ? 'player' : 'rating_request', target ? target.player.id : row.id, { request_id: row.id, from: values.name });

  const playerName = target ? `${target.player.first_name} ${target.player.last_name}` : values.player_name;
  const teams = target ? target.player.teams.map((t) => t.team).join(', ') : [values.team_text, values.jersey ? `#${values.jersey}` : ''].filter(Boolean).join(' ');
  const admins = await db.many(`SELECT id, email FROM users WHERE role = 'admin' AND status = 'approved' AND can_login AND notify_access_requests AND email IS NOT NULL`);
  const { n: openCount } = await db.one(`SELECT count(*)::int AS n FROM rating_requests WHERE status = 'open'`);
  for (const a of admins) {
    mailer.sendQuietly({
      to: a.email, userId: a.id, replyTo: values.email,
      ...emails.ratingRequested({ playerName, listed: Boolean(target), teams, name: values.name, email: values.email, nextGame: nextGameAt ? formatDateTime(nextGameAt) : null, message: values.message, reviewUrl: `${config.appUrl}/reviews/requests`, openCount }),
    });
  }
  return done();
});

module.exports = router;
module.exports.cleanText = cleanText;
module.exports.likeLiteral = likeLiteral;
