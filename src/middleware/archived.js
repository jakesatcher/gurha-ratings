'use strict';

// Archived seasons are read-only. Any change to a season's data (ratings, rosters, positions, rules,
// caps, exceptions, assigned ratings, imports) is refused when the season it belongs to is archived.
// The season is found from the thing being changed (a team, a rating, a paper form) or, for pages that
// work on "the season you're viewing", from the season picker.
const db = require('../db');

const BY_ID = [
  [/^\/(?:admin\/)?teams\/(\d+)(?:\/|$)/, 'SELECT season_id FROM teams WHERE id = $1'],
  [/^\/admin\/ratings\/(\d+)(?:\/|$)/, 'SELECT season_id FROM ratings WHERE id = $1'],
  [/^\/admin\/paper\/forms\/(\d+)\/enter$/, 'SELECT season_id FROM paper_forms WHERE id = $1'],
];

// Pages that change the season being viewed.
const VIEWED = [
  /^\/players\/\d+\/(?:rate|suggest)$/,
  /^\/reviews\/players\/\d+\//,
  /^\/admin\/players(?:\/\d+(?:\/(?:override))?)?$/,
  /^\/admin\/(?:league-rules|league-caps|import)(?:\/|$)/,
  /^\/admin\/paper\/forms$/,
];

async function seasonFor(req) {
  for (const [re, sql] of BY_ID) {
    const m = re.exec(req.path);
    if (m) {
      const row = await db.one(sql, [Number(m[1])]);
      return row && row.season_id ? row.season_id : null;
    }
  }
  // Appeals and rating requests aren't locked here: an open one in an archived season carries over to
  // the current season when it's decided (see assignFromReview in routes/reviews.js).
  if (req.season && VIEWED.some((re) => re.test(req.path))) return req.season.id;
  return null;
}

async function lockArchived(req, res, next) {
  if (req.method !== 'POST' || !req.user) return next();
  const seasonId = await seasonFor(req);
  if (!seasonId) return next();
  const season = await db.one('SELECT id, name, archived_at FROM seasons WHERE id = $1', [seasonId]);
  if (!season || !season.archived_at) return next();
  res.status(403).render('error', {
    title: 'Season archived',
    message: `${season.name} is archived, so it's read-only: its ratings, rosters and rules can't be changed.${
      req.user.role === 'admin' ? ' Unarchive it under Admin → Seasons to make changes.' : ''
    }`,
  });
}

// Archived seasons are visible to admins only. For everyone else, a link into an archived season (a
// team page, a team summary, an analytics update or ?season=) goes to the current season instead: the
// same-named team when there is one.

async function hideArchived(req, res, next) {
  if (!req.user || req.user.role === 'admin' || req.method !== 'GET') return next();
  const m = /^\/teams\/(\d+)(?:\/|$)/.exec(req.path);
  const inQuery = !m && req.path === '/reports/teams' && req.query.team;
  const teamId = m ? Number(m[1]) : inQuery ? Number(req.query.team) || null : null;
  if (teamId) {
    const team = await db.one('SELECT t.*, s.archived_at FROM teams t JOIN seasons s ON s.id = t.season_id WHERE t.id = $1', [teamId]);
    if (team && team.archived_at) {
      const twin = await require('../lib/roster').currentTwin(team);
      if (!twin) return res.status(404).render('error', { title: 'Not found', message: `${team.name} isn't in the current season.` });
      return res.redirect(m ? req.originalUrl.replace(/^\/teams\/\d+/, `/teams/${twin.id}`) : `/reports/teams?team=${twin.id}`);
    }
    return next();
  }
  const seasonParam = Number(req.query.season) || 0;
  if (seasonParam) {
    const s = await db.one('SELECT archived_at FROM seasons WHERE id = $1', [seasonParam]);
    if (s && s.archived_at) return res.redirect(req.path);
  }
  if (req.query.update && /^\/(api\/)?analytics$/.test(req.path)) {
    const s = await db.one('SELECT s.archived_at FROM analytics_snapshots a JOIN seasons s ON s.id = a.season_id WHERE a.id = $1', [Number(req.query.update) || 0]).catch(() => null);
    if (s && s.archived_at) return res.redirect(req.path);
  }
  return next();
}

module.exports = { lockArchived, hideArchived, seasonFor };
