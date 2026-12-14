'use strict';

// League analytics ("league insights"): per-league, per-team and crossover statistics for a season,
// computed from live ratings. Saved as snapshots that admins refresh on demand (POST
// /api/analytics/refresh); the Analytics page draws the latest snapshot.
//
// Definitions (as in the original league-insights page):
//   - a player's average is their rating average for the season (counted ratings only);
//   - the weighted average counts every rating (players rated more often count more), the simple
//     average counts each rated player once; unrated players count as players but not in averages;
//   - league and team counts include subs; a "crossover" player is on teams in 2+ leagues.
const db = require('../db');
const R = require('./ratings');
const roster = require('./roster');
const levels = require('./levels');

const round2 = (v) => levels.roundHalfUp(v, 2);
const POS = { F: 'Forward', D: 'Defense', G: 'Goalie' };

function emptyLevels() {
  return Object.fromEntries([...levels.LEVELS, 'none'].map((l) => [l, 0]));
}

// people: [{ a: average|null, c: ratings, lv: level|'' }]
function stats(people) {
  const rated = people.filter((p) => p.a !== null);
  const ratings = rated.reduce((s, p) => s + p.c, 0);
  const lv = emptyLevels();
  for (const p of people) lv[p.lv && lv[p.lv] !== undefined ? p.lv : 'none'] += 1;
  return {
    players: people.length,
    rated: rated.length,
    ratings,
    // Weighted by ratings this season; a carried-over or assigned rating counts once.
    wavg: rated.length ? round2(rated.reduce((s, p) => s + p.a * (p.c || 1), 0) / rated.reduce((s, p) => s + (p.c || 1), 0)) : null,
    avg: rated.length ? round2(rated.reduce((s, p) => s + p.a, 0) / rated.length) : null,
    levels: lv,
  };
}

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '') || 'league';

async function compute(seasonId) {
  const season = await db.one('SELECT id, name, division_names FROM seasons WHERE id = $1', [seasonId]);
  if (!season) throw new Error('Season not found.');
  // Active players on the season's roster; rater-added placeholders ("Unlisted #12") are left out.
  const rows = (await roster.searchRoster(season.id)).filter((p) => !p.added_by);
  const summaries = await R.summariesForPlayers(rows, season.id);
  const teams = await roster.seasonTeams(season.id);

  // Leagues, ordered by level (lowest first), then name.
  const divisions = [...new Set(teams.map((t) => t.division || ''))];
  const metas = divisions
    .map((d) => {
      const level = levels.levelForDivision(d, season.division_names);
      return { division: d, level, name: level || d || 'No league' };
    })
    .sort((a, b) => (levels.levelIndex(a.level) ?? 99) - (levels.levelIndex(b.level) ?? 99) || a.name.localeCompare(b.name));
  const used = new Set();
  metas.forEach((m, i) => {
    m.key = `L${i}`;
    let slug = slugify(m.name);
    while (used.has(slug)) slug += 'x';
    used.add(slug);
    m.slug = slug;
  });
  const keyOfDivision = new Map(metas.map((m) => [m.division, m.key]));
  const teamById = new Map(teams.map((t) => [t.id, { ...t, key: keyOfDivision.get(t.division || '') }]));

  // One entry per player: average, ratings, level, and their team spots.
  const people = rows.map((p) => {
    const s = summaries.get(p.id);
    const spots = p.memberships.filter((m) => m.team_id && teamById.has(m.team_id));
    return {
      id: p.id,
      n: `${p.first_name} ${p.last_name}`,
      j: p.jersey_number || '',
      pos: POS[p.position] || '',
      a: s.count || s.assigned || s.carried ? s.avgOverall : null,
      c: s.count,
      lv: s.rated ? s.level : '',
      spots,
      leagues: [...new Set(spots.map((m) => teamById.get(m.team_id).key))].sort(),
    };
  });
  const crossover = people.filter((p) => p.leagues.length > 1);
  const isCrossover = new Set(crossover.map((p) => p.id));

  const pairs = {};
  const combos = new Map();
  for (const p of crossover) {
    for (let i = 0; i < p.leagues.length; i++) {
      for (let j = i + 1; j < p.leagues.length; j++) {
        const k = `${p.leagues[i]}|${p.leagues[j]}`;
        pairs[k] = (pairs[k] || 0) + 1;
      }
    }
    const ck = p.leagues.join(',');
    combos.set(ck, (combos.get(ck) || 0) + 1);
  }

  const leagues = {};
  for (const m of metas) {
    const members = people.filter((p) => p.leagues.includes(m.key));
    const partners = {};
    for (const p of members) for (const o of p.leagues) if (o !== m.key) partners[o] = (partners[o] || 0) + 1;
    leagues[m.key] = {
      ...stats(members),
      name: m.name,
      division: m.division,
      level: m.level,
      slug: m.slug,
      teams: teams.filter((t) => (t.division || '') === m.division).map((t) => t.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      x: stats(members.filter((p) => isCrossover.has(p.id))),
      solo: stats(members.filter((p) => !isCrossover.has(p.id))),
      partners,
      scores: members.filter((p) => p.a !== null).map((p) => p.a).sort((a, b) => a - b),
    };
  }

  const teamStats = teams.map((t) => {
    const members = people.filter((p) => p.spots.some((m) => m.team_id === t.id));
    const rated = members.filter((p) => p.a !== null).sort((a, b) => a.a - b.a);
    return {
      ...stats(members),
      name: t.name,
      league: keyOfDivision.get(t.division || ''),
      subs: members.filter((p) => !p.spots.some((m) => m.team_id === t.id && !m.is_sub)).length,
      x: members.filter((p) => isCrossover.has(p.id)).length,
      scores: rated.map((p) => p.a),
      pts: rated.map((p) => [p.a, p.lv || 'none']),
    };
  });

  const bycount = {};
  for (let i = 1; i <= metas.length; i++) bycount[i] = people.filter((p) => p.leagues.length === i).length;

  return {
    meta: {
      season: season.name,
      seasonId: season.id,
      generatedAt: new Date().toISOString(),
      maxPoints: levels.MAX_POINTS,
      levels: [...levels.LEVELS, 'none'],
      // [from, to, level] point ranges of each level, for the strip under each curve.
      bands: levels.BOUNDS.map((b, i) => [i === 0 ? 0 : levels.BOUNDS[i - 1].upper, b.upper === Infinity ? levels.MAX_POINTS : b.upper, b.level]),
      order: metas.map((m) => m.key),
    },
    overall: { ...stats(people), teams: teams.length, multi: crossover.length, bycount },
    leagues,
    teams: teamStats,
    pairs,
    combos: [...combos.entries()].map(([k, n]) => [k.split(','), n]).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length),
    xplayers: crossover
      .map((p) => ({
        n: p.n, j: p.j, pos: p.pos, lv: p.lv, a: p.a, c: p.c,
        tm: p.spots.map((m) => [teamById.get(m.team_id).name, teamById.get(m.team_id).key, Boolean(m.is_sub)]),
      }))
      .sort((a, b) => a.n.split(' ').slice(-1)[0].localeCompare(b.n.split(' ').slice(-1)[0]) || a.n.localeCompare(b.n)),
  };
}

// Recompute and save a snapshot for the season.
async function refresh(seasonId, userId) {
  const data = await compute(seasonId);
  const row = await db.one(
    'INSERT INTO analytics_snapshots (season_id, data, created_by) VALUES ($1, $2, $3) RETURNING id, created_at',
    [seasonId, JSON.stringify(data), userId || null]
  );
  return { id: row.id, created_at: row.created_at, data };
}

// The latest snapshot for a season (or null).
async function latest(seasonId) {
  return db.one(
    `SELECT a.id, a.season_id, a.data, a.created_at, u.name AS created_by_name
       FROM analytics_snapshots a LEFT JOIN users u ON u.id = a.created_by
      WHERE a.season_id = $1 ORDER BY a.id DESC LIMIT 1`,
    [seasonId]
  );
}

// One snapshot by id (or null).
async function byId(id) {
  return db.one(
    `SELECT a.id, a.season_id, a.data, a.created_at, u.name AS created_by_name
       FROM analytics_snapshots a LEFT JOIN users u ON u.id = a.created_by
      WHERE a.id = $1`,
    [id]
  );
}

// Every update for a season, newest first (without the data).
async function list(seasonId) {
  return db.many(
    `SELECT a.id, a.created_at, u.name AS created_by_name
       FROM analytics_snapshots a LEFT JOIN users u ON u.id = a.created_by
      WHERE a.season_id = $1 ORDER BY a.id DESC`,
    [seasonId]
  );
}

module.exports = { compute, refresh, latest, byId, list, stats };
