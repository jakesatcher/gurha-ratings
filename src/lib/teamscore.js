'use strict';

// Team "Score": the sum of the team's players' final ratings (average points), compared with the
// league's cap for the season.
const db = require('../db');
const { roundHalfUp, levelForDivision, BANDS } = require('./levels');

// Players counted toward a team's cap.
const ROSTER_SIZE = 17;

// Regular roster players only (subs fill in and don't count against a team). Unrated players add 0
// to the Score; the per-player average is over rated players only.
function teamScore(players, summaries, isSub) {
  const regulars = players.filter((p) => !isSub(p));
  const rated = regulars.filter((p) => summaries.get(p.id).avgOverall !== null);
  const total = rated.reduce((sum, p) => sum + summaries.get(p.id).avgOverall, 0);
  return {
    score: roundHalfUp(total, 2),
    counted: regulars.length,
    rated: rated.length,
    unrated: regulars.length - rated.length,
    avgPerPlayer: rated.length ? roundHalfUp(total / rated.length, 2) : null,
  };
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
function autoCap(division) {
  const level = levelForDivision(division);
  const band = level && BANDS.find((b) => b.level === level);
  return band ? { cap: ROSTER_SIZE * band.mid, level, mid: band.mid, source: 'auto' } : null;
}

// For one season: division → { cap, source: 'override' | 'auto', level, mid } (or null for no cap).
async function capsFor(seasonId) {
  const rows = await db.many('SELECT division, max_points FROM league_caps WHERE season_id = $1', [seasonId]);
  const overrides = new Map(rows.map((r) => [r.division, Number(r.max_points)]));
  return (division) => {
    const auto = autoCap(division);
    if (overrides.has(capKey(division))) return { ...(auto || {}), cap: overrides.get(capKey(division)), source: 'override', autoCap: auto ? auto.cap : null };
    return auto;
  };
}

module.exports = { ROSTER_SIZE, teamScore, capStatus, capKey, autoCap, capsFor };
