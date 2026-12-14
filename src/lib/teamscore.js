'use strict';

// Team "Score": the sum of the team's players' final ratings (average points), compared with the
// league's cap for the season.
const db = require('../db');
const { roundHalfUp, levelForDivision, BANDS } = require('./levels');

// Players counted toward a team's cap: a full roster is 14 full-time skaters and 3 subs.
const ROSTER_SIZE = 17;

const isGoaliePosition = (position) => String(position || '').trim().toUpperCase() === 'G';

// Every skater on the roster counts, full-time players and subs alike; goalies are labelled and left
// out of the Score, the average and the rules. Players a rater added as a placeholder (added_by) stay
// out of the Score until they're merged into a real player. Unrated players add 0 to the Score; the
// per-player average is over rated players only.
function teamScore(players, summaries, isSub, isGoalie = () => false) {
  const goalies = players.filter((p) => isGoalie(p)).length;
  const skaters = players.filter((p) => !isGoalie(p) && !p.added_by);
  const rated = skaters.filter((p) => summaries.get(p.id).avgOverall !== null);
  const total = rated.reduce((sum, p) => sum + summaries.get(p.id).avgOverall, 0);
  const subs = skaters.filter((p) => isSub(p)).length;
  return {
    score: roundHalfUp(total, 2),
    counted: skaters.length,
    regulars: skaters.length - subs,
    subs,
    rated: rated.length,
    unrated: skaters.length - rated.length,
    avgPerPlayer: rated.length ? roundHalfUp(total / rated.length, 2) : null,
    goalies,
  };
}

// For one season: division → { maxRating, topRating, maxTop } (each null when not set), or null.
async function rulesFor(seasonId) {
  const rows = await db.many('SELECT division, max_rating, top_rating, max_top FROM league_rules WHERE season_id = $1', [seasonId]);
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const byDivision = new Map(rows.map((r) => [r.division, { maxRating: num(r.max_rating), topRating: num(r.top_rating), maxTop: num(r.max_top) }]));
  return (division) => byDivision.get(capKey(division)) || null;
}

// For one season: team id → Map(player id → { reason, created_at, created_by_name }).
async function exceptionsFor(seasonId) {
  const rows = await db.many(
    `SELECT e.team_id, e.player_id, e.reason, e.created_at, u.name AS created_by_name
       FROM team_exceptions e JOIN teams t ON t.id = e.team_id LEFT JOIN users u ON u.id = e.created_by
      WHERE t.season_id = $1`,
    [seasonId]
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.team_id)) out.set(r.team_id, new Map());
    out.get(r.team_id).set(r.player_id, r);
  }
  return (teamId) => out.get(teamId) || new Map();
}

const f2 = (n) => Number(n).toFixed(2);

// Checks a team against its league's rules: the points cap, the highest rating allowed, and how many
// players may be rated over the threshold. Every rated player who isn't a goalie is checked, subs
// included; an exception exempts a player from the two
// rating rules (their points still count).
// Returns { ok, issues: [text], flags: Map(player id → 'over-max' | 'over-top' | 'exempt'), topCount }.
function compliance({ players, summaries, isSub, isGoalie = () => false, exceptions = new Map(), rules, score, cap }) {
  const issues = [];
  const flags = new Map();
  const name = (p) => `${p.first_name} ${p.last_name}${isSub(p) ? ' (sub)' : ''}`;
  if (cap !== null && cap !== undefined && score !== null && score > Number(cap)) {
    issues.push(`Team points ${f2(score)} are ${f2(score - Number(cap))} over the ${f2(cap)} cap.`);
  }
  const checked = players.filter((p) => !isGoalie(p) && summaries.get(p.id).avgOverall !== null);
  const rating = (p) => summaries.get(p.id).avgOverall;
  const r = rules || {};
  let topCount = 0;
  if (r.maxRating !== null && r.maxRating !== undefined) {
    for (const p of checked.filter((x) => rating(x) > r.maxRating)) {
      if (exceptions.has(p.id)) { flags.set(p.id, 'exempt'); continue; }
      flags.set(p.id, 'over-max');
      issues.push(`${name(p)} is rated ${f2(rating(p))}, above the highest rating allowed (${f2(r.maxRating)}).`);
    }
  }
  if (r.topRating !== null && r.topRating !== undefined && r.maxTop !== null && r.maxTop !== undefined) {
    const over = checked.filter((x) => rating(x) > r.topRating);
    for (const p of over) {
      if (exceptions.has(p.id)) flags.set(p.id, 'exempt');
      else if (!flags.has(p.id)) flags.set(p.id, 'over-top');
    }
    topCount = over.filter((p) => !exceptions.has(p.id)).length;
    if (topCount > r.maxTop) {
      issues.push(`${topCount} players are rated over ${f2(r.topRating)}; ${r.maxTop} ${r.maxTop === 1 ? 'is' : 'are'} allowed.`);
    }
  }
  return { ok: issues.length === 0, issues, flags, topCount, hasRules: Boolean(cap !== null && cap !== undefined) || Boolean(rules) };
}

// green: at or under; yellow: up to 5 over; orange: over 5 up to 10; red: more than 10 over.
function capStatus(score, cap) {
  if (cap === null || cap === undefined) return { status: 'none', over: null };
  const over = roundHalfUp(score - Number(cap), 2);
  const status = over <= 0 ? 'green' : over <= 5 ? 'yellow' : over <= 10 ? 'orange' : 'red';
  return { status, over };
}

const capKey = (division) => division || '';

// The automatic cap for a league: 17 × the middle points of the league's level (e.g. D2: 17 × 2 = 34).
// Null when the league's name isn't a level.
function autoCap(division, naming = 'former') {
  const level = levelForDivision(division, naming);
  const band = level && BANDS.find((b) => b.level === level);
  return band ? { cap: ROSTER_SIZE * band.mid, level, mid: band.mid, source: 'auto', rosterSize: ROSTER_SIZE, perPlayer: band.mid } : null;
}

// For one season: division → { cap, source: 'override' | 'auto', rosterSize, perPlayer, level, mid }
// (or null for no cap). An admin's cap is roster size × points per player.
async function capsFor(seasonId) {
  const rows = await db.many('SELECT division, max_points, roster_size, per_player FROM league_caps WHERE season_id = $1', [seasonId]);
  const naming = ((await db.one('SELECT division_names FROM seasons WHERE id = $1', [seasonId])) || {}).division_names || 'former';
  const overrides = new Map(rows.map((r) => {
    const cap = Number(r.max_points);
    const rosterSize = r.roster_size || ROSTER_SIZE;
    return [r.division, { cap, rosterSize, perPlayer: r.per_player !== null ? Number(r.per_player) : roundHalfUp(cap / rosterSize, 2) }];
  }));
  return (division) => {
    const auto = autoCap(division, naming);
    const o = overrides.get(capKey(division));
    if (o) return { ...(auto || {}), ...o, source: 'override', autoCap: auto ? auto.cap : null };
    return auto;
  };
}

module.exports = { ROSTER_SIZE, isGoaliePosition, teamScore, capStatus, capKey, autoCap, capsFor, rulesFor, exceptionsFor, compliance };
