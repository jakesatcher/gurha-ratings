'use strict';

// Archived seasons are read-only. Any change to a season's data (ratings, rosters, positions, rules,
// caps, exceptions, assigned ratings, imports) is refused when the season it belongs to is archived.
// The season is found from the thing being changed (a team, a rating, an appeal) or, for pages that
// work on "the season you're viewing", from the season picker.
const db = require('../db');

const BY_ID = [
  [/^\/(?:admin\/)?teams\/(\d+)(?:\/|$)/, 'SELECT season_id FROM teams WHERE id = $1'],
  [/^\/admin\/ratings\/(\d+)(?:\/|$)/, 'SELECT season_id FROM ratings WHERE id = $1'],
  [/^\/reviews\/appeals\/(\d+)\/assign$/, 'SELECT season_id FROM rating_contests WHERE id = $1'],
  [/^\/reviews\/requests\/(\d+)\/assign$/, 'SELECT season_id FROM rating_requests WHERE id = $1'],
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

module.exports = { lockArchived, seasonFor };
