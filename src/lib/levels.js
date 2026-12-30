'use strict';

// GURHA rating scale. Each category is rated by level, and most levels have a Low / Medium / High
// step; Beginner and A are single values. Each choice ("grade") is worth a fixed number of points,
// and the average of those points (0–20) maps back to a level.
const MAX_POINTS = 20;
const STEP_NAMES = { L: 'Low', M: 'Medium', H: 'High' };
const STEP_SHORT = { L: 'Low', M: 'Med', H: 'High' };

// Points changed in December 2026 (`previousPoints` keeps the old values for the How it works page;
// every existing rating was rescored from the level and step it records). Names changed earlier that
// month: D3 → D2, D2 → D1, D1/C2 → C2 (`formerly`). Tier names are colour classes.
const BANDS = [
  { level: 'BEG', name: 'Beginner', tier: 'beg', points: { '': 0 }, previousPoints: { '': 0 } },
  { level: 'D2', formerly: 'D3', tier: 'd3', points: { L: 1, M: 2, H: 3 }, previousPoints: { L: 1, M: 1.5, H: 2 } },
  { level: 'D1', formerly: 'D2', tier: 'd2', points: { L: 4, M: 5, H: 6 }, previousPoints: { L: 3, M: 4, H: 5 } },
  { level: 'C2', formerly: 'D1/C2', tier: 'dc', points: { L: 7, M: 8, H: 9 }, previousPoints: { L: 6, M: 7, H: 8 } },
  { level: 'C1/B2', tier: 'cb', points: { L: 10, M: 11, H: 12 }, previousPoints: { L: 9, M: 10, H: 11 } },
  { level: 'B1/A2', tier: 'ba', points: { L: 13, M: 14, H: 15 }, previousPoints: { L: 12, M: 13, H: 14 } },
  { level: 'A', tier: 'a', points: { '': 20 }, previousPoints: { '': 15 } },
];
// The middle point value of each level (Medium, or the single value): used for team caps.
for (const b of BANDS) b.mid = b.points.M !== undefined ? b.points.M : b.points[''];
const LEVELS = BANDS.map((b) => b.level);

// Every selectable grade: key "D1:M" (or just "BEG" / "A"), its level, step and points.
const GRADES = BANDS.flatMap((b) =>
  Object.entries(b.points).map(([step, points]) => ({
    key: step ? `${b.level}:${step}` : b.level,
    level: b.level,
    step: step || null,
    points,
    label: step ? `${b.level} ${STEP_NAMES[step]}` : b.name || b.level,
  }))
);
const GRADE_BY_KEY = new Map(GRADES.map((g) => [g.key, g]));

// A score below `upper` belongs to the band: halfway between this band's top and the next band's bottom.
const BOUNDS = BANDS.map((b, i) => {
  const next = BANDS[i + 1];
  const top = Math.max(...Object.values(b.points));
  return { level: b.level, tier: b.tier, upper: next ? (top + Math.min(...Object.values(next.points))) / 2 : Infinity };
});

function gradeByKey(key) {
  return GRADE_BY_KEY.get(key) || null;
}

// The grade worth exactly these points (paper forms record points), or null.
function gradeForPoints(points) {
  const n = Number(points);
  return GRADES.find((g) => g.points === n) || null;
}

// Standard rounding (halves round up) to `places` decimals. The tiny nudge absorbs floating-point
// error, so a weighted average that is mathematically 2.5 but computes as 2.4999999… still rounds up.
function roundHalfUp(value, places = 0) {
  const f = 10 ** places;
  return Math.round(Number(value) * f + 1e-9) / f;
}

// Aggregate score → level: round to the nearest whole point (2.4 → 2 = D3, 2.5 → 3 = D2), then find
// the level that point value belongs to.
function levelForScore(score) {
  if (score === null || score === undefined || score === '' || Number.isNaN(Number(score))) return null;
  const points = roundHalfUp(score);
  return BOUNDS.find((b) => points < b.upper).level;
}

function levelIndex(level) {
  const idx = LEVELS.indexOf(level);
  return idx === -1 ? null : idx;
}

function isLevel(v) {
  return LEVELS.includes(v);
}

// Accepts typed levels loosely (paper entry): "c2", "D1", "b1/a2", "b", "beginner" → canonical level.
function normalizeLevel(input) {
  const s = String(input || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[-–]/g, '/');
  if (!s) return null;
  if (s === 'BEGINNER') return 'BEG';
  if (s === 'B') return 'B1/A2';
  const exact = LEVELS.find((l) => l === s);
  if (exact) return exact;
  const part = LEVELS.find((l) => l.split('/').includes(s));
  return part || null;
}

// A league/division name → its level, or null. A season's league names use either the old level
// names ('former': D3 is today's D2, D2 is today's D1, D1C2 is today's C2, as SportsEngine still sends
// them) or today's ('current'). The season's naming is matched first, so "D2" is D1 in a 'former'
// season and D2 in a 'current' one; names that only exist in the other naming still match.
const flatName = (l) => String(l || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function levelForDivision(division, naming = 'former') {
  const s = flatName(division);
  if (!s) return null;
  if (s === 'BEG' || s === 'BEGINNER') return 'BEG';
  const former = BANDS.find((b) => b.formerly && flatName(b.formerly) === s);
  const current = BANDS.find((b) => flatName(b.level) === s);
  const hit = naming === 'current' ? current || former : former || current;
  return hit ? hit.level : null;
}

// An old league name → today's name ("D3" → "D2", "D2" → "D1", "D1C2" → "C2"), keeping the compact
// style used for league names (C1/B2 → "C1B2"). Names that aren't old level names come back as is.
function currentDivisionName(division) {
  const band = BANDS.find((b) => b.formerly && flatName(b.formerly) === flatName(division));
  return band ? band.level.replace('/', '') : division;
}

// Does a set of league names use the old names? Only an old-only name tells (D3, D1/C2): "D2" and "D1"
// are names in both schemes. Files that already use today's names (C1B2, C2, D1, D2) are left as they are.
function usesOldDivisionNames(divisions) {
  const current = new Set(BANDS.map((b) => flatName(b.level)));
  const oldOnly = new Set(BANDS.filter((b) => b.formerly && !current.has(flatName(b.formerly))).map((b) => flatName(b.formerly)));
  return divisions.some((d) => oldOnly.has(flatName(d)));
}

function levelLabel(level) {
  const band = BANDS.find((b) => b.level === level);
  return (band && band.name) || level;
}

// Colour tier: beg, d3, d2, dc, cb, ba, a. Older level names (C3, B2…) fall back to their letter.
function levelTier(level) {
  if (!level) return 'none';
  const band = BANDS.find((b) => b.level === level);
  if (band) return band.tier;
  return level === 'BEG' ? 'beg' : /^[abcd]/i.test(level) ? level[0].toLowerCase() : 'none';
}

module.exports = {
  MAX_POINTS, STEP_NAMES, STEP_SHORT, BANDS, LEVELS, GRADES, BOUNDS,
  roundHalfUp, gradeByKey, gradeForPoints, levelForScore, levelIndex, isLevel, normalizeLevel, levelForDivision, currentDivisionName, usesOldDivisionNames, levelLabel, levelTier,
};
