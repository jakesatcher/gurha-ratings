'use strict';

const db = require('../db');
const { levelForScore, levelIndex, gradeByKey, roundHalfUp, MAX_POINTS } = require('./levels');

const ALREADY_RATED_MESSAGE =
  'You already rated this player. If you feel this is an error, or would like to change your rating, please contact an Admin';

// Two raters whose levels differ by this many steps or more => flag for a third review.
const REVIEW_FLAG_GAP = 2;

async function getCategories({ includeInactive = false } = {}) {
  return db.many(
    `SELECT * FROM categories ${includeInactive ? '' : 'WHERE active'} ORDER BY sort_order, id`
  );
}

// Weighted overall score (0–20) for a set of {category_id, score} using category weights.
function weightedOverall(scores, categories) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  let total = 0;
  let weightSum = 0;
  for (const s of scores) {
    const cat = byId.get(s.category_id);
    if (!cat || s.score === null || s.score === undefined) continue;
    const w = Number(cat.weight);
    total += Number(s.score) * w;
    weightSum += w;
  }
  if (weightSum === 0) return null;
  return roundHalfUp(total / weightSum, 2);
}

function toArray(v) {
  if (v === undefined || v === null || v === '') return [];
  return Array.isArray(v) ? v : [v];
}

function cleanText(v, max = 4000) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

// Validates a submitted rating form. Returns { errors, data, scores }.
// Fields: score_{categoryId} = a grade key ("D2:M", "BEG", "A"), evidence = the rater's comments.
// The level comes only from the scores; raters no longer give a separate recommended level.
function parseRatingForm(body, categories) {
  const errors = [];
  const scores = [];
  for (const cat of categories) {
    const grade = gradeByKey(body[`score_${cat.id}`]);
    if (!grade) {
      errors.push(`${cat.name}: choose a level (and Low, Medium or High).`);
      continue;
    }
    scores.push({ category_id: cat.id, grade: grade.key, score: grade.points, comment: null });
  }

  // Sections dropped from the form are cleared so an admin edit of an older rating leaves nothing stale.
  const data = {
    independent_level: null,
    game_performance: null,
    game_performance_note: null,
    age_limited: null,
    age_areas: [],
    age_comments: null,
    injury: null,
    injury_affects: [],
    injury_temporary: null,
    injury_normal_level: null,
    injury_current_level: null,
    injury_comments: null,
    evidence: cleanText(body.evidence),
    strengths: null,
    improvements: null,
    final_level: null,
    scale: 2,
  };

  return { errors, data, scores };
}

const RATING_FIELDS = [
  'independent_level', 'game_performance', 'game_performance_note', 'age_limited', 'age_areas', 'age_comments',
  'injury', 'injury_affects', 'injury_temporary', 'injury_normal_level', 'injury_current_level', 'injury_comments',
  'evidence', 'strengths', 'improvements', 'final_level', 'scale',
];

async function createRating(client, seasonId, playerId, raterId, data, scores) {
  const cols = ['season_id', 'player_id', 'rater_id', 'updated_by', ...RATING_FIELDS];
  const vals = [seasonId, playerId, raterId, raterId, ...RATING_FIELDS.map((f) => (f === 'scale' ? data.scale || 2 : data[f]))];
  const { rows } = await client.query(
    `INSERT INTO ratings (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals
  );
  const ratingId = rows[0].id;
  await insertScores(client, ratingId, scores);
  return ratingId;
}

async function updateRating(client, ratingId, actorId, data, scores) {
  const sets = RATING_FIELDS.map((f, i) => `${f} = $${i + 1}`);
  await client.query(
    `UPDATE ratings SET ${sets.join(', ')}, updated_at = now(), updated_by = $${RATING_FIELDS.length + 1}
     WHERE id = $${RATING_FIELDS.length + 2}`,
    [...RATING_FIELDS.map((f) => data[f]), actorId, ratingId]
  );
  await client.query('DELETE FROM rating_scores WHERE rating_id = $1 AND category_id = ANY($2::int[])', [
    ratingId,
    scores.map((s) => s.category_id),
  ]);
  await insertScores(client, ratingId, scores);
}

async function insertScores(client, ratingId, scores) {
  for (const s of scores) {
    await client.query('INSERT INTO rating_scores (rating_id, category_id, score, grade, comment) VALUES ($1, $2, $3, $4, $5)', [
      ratingId,
      s.category_id,
      s.score,
      s.grade,
      s.comment,
    ]);
  }
}

// Loads ratings (with scores) and computes per-rating overall/level.
// Filter by ratingId, or by playerIds and optionally seasonId (omit seasonId for all seasons).
async function loadRatings({ playerIds, ratingId, seasonId } = {}) {
  const categories = await getCategories();
  const where = [];
  const params = [];
  if (ratingId) {
    params.push(ratingId);
    where.push(`r.id = $${params.length}`);
  } else {
    params.push(playerIds);
    where.push(`r.player_id = ANY($${params.length}::int[])`);
    if (seasonId) {
      params.push(seasonId);
      where.push(`r.season_id = $${params.length}`);
    }
  }
  const ratings = await db.many(
    `SELECT r.*, u.name AS rater_name, u.email AS rater_email, ub.name AS updated_by_name, s.name AS season_name,
            pf.code AS paper_form_code, pf.id AS paper_form_id, dq.name AS disqualified_by_name
       FROM ratings r
       JOIN users u ON u.id = r.rater_id
       JOIN seasons s ON s.id = r.season_id
       LEFT JOIN users ub ON ub.id = r.updated_by
       LEFT JOIN users dq ON dq.id = r.disqualified_by
       LEFT JOIN paper_submissions ps ON ps.id = r.paper_submission_id
       LEFT JOIN paper_forms pf ON pf.id = ps.form_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.created_at`,
    params
  );
  if (!ratings.length) return { ratings, categories };
  const scoreRows = await db.many(
    `SELECT rs.*, c.name AS category_name, c.weight AS category_weight, c.active AS category_active, c.sort_order
       FROM rating_scores rs JOIN categories c ON c.id = rs.category_id
      WHERE rs.rating_id = ANY($1::int[]) ORDER BY c.sort_order, c.id`,
    [ratings.map((r) => r.id)]
  );
  const byRating = new Map();
  for (const s of scoreRows) {
    s.score = s.score === null ? null : Number(s.score); // numeric comes back as a string
    s.gradeInfo = gradeByKey(s.grade);
    if (!byRating.has(s.rating_id)) byRating.set(s.rating_id, []);
    byRating.get(s.rating_id).push(s);
  }
  for (const r of ratings) {
    r.scores = byRating.get(r.id) || [];
    r.scoreMap = Object.fromEntries(r.scores.map((s) => [s.category_id, s]));
    // Ratings from the old 0–11 scale are shown for reference but kept out of every average.
    r.legacy = r.scale === 1;
    r.disqualified = Boolean(r.disqualified_at);
    // Old 0–11 ratings were scored on categories that are now inactive; use their own categories for them.
    r.overall = r.legacy
      ? weightedOverall(r.scores, r.scores.map((s) => ({ id: s.category_id, weight: s.category_weight })))
      : weightedOverall(r.scores, categories);
    r.calculated_level = r.legacy ? null : levelForScore(r.overall);
    // Older ratings may carry a rater-recommended level; current ratings are judged by their scores.
    r.effective_level = r.legacy ? r.final_level : r.calculated_level;
  }
  return { ratings, categories };
}

// Aggregates a player's ratings into averages, level and review flag.
function summarize(allRatings, categories, player = {}) {
  const ratings = allRatings.filter((r) => !r.legacy && !r.disqualified);
  const legacyCount = allRatings.filter((r) => r.legacy).length;
  const disqualifiedCount = allRatings.filter((r) => r.disqualified && !r.legacy).length;
  const count = ratings.length;
  const categoryAverages = {};
  for (const cat of categories) {
    const vals = ratings.map((r) => r.scoreMap[cat.id]).filter(Boolean).map((s) => s.score);
    categoryAverages[cat.id] = vals.length ? roundHalfUp(vals.reduce((a, b) => a + b, 0) / vals.length, 2) : null;
  }
  const overalls = ratings.map((r) => r.overall).filter((v) => v !== null);
  const ratersAverage = overalls.length ? roundHalfUp(overalls.reduce((a, b) => a + b, 0) / overalls.length, 2) : null;
  // Points a reviewer assigned (deciding an appeal or rating request) replace the raters' average.
  const assignedPoints = player.points_override === null || player.points_override === undefined ? null : Number(player.points_override);
  const assigned = assignedPoints !== null;
  // A returning player's final rating from an earlier season stands until this season has a rating.
  const carriedPoints = player.carried_points === null || player.carried_points === undefined ? null : Number(player.carried_points);
  const carried = !assigned && ratersAverage === null && carriedPoints !== null;
  const avgOverall = assigned ? assignedPoints : ratersAverage !== null ? ratersAverage : carried ? carriedPoints : null;

  const finalIdx = ratings.map((r) => levelIndex(r.effective_level)).filter((v) => v !== null);
  const levelSpread = finalIdx.length > 1 ? Math.max(...finalIdx) - Math.min(...finalIdx) : 0;

  const calculatedLevel = levelForScore(ratersAverage);
  // Fingerprint of the counted ratings. A closed third review stays closed only while this matches.
  const reviewSignature = ratings.map((r) => `${r.id}:${new Date(r.updated_at).getTime()}`).sort().join(',');
  const flagged = levelSpread >= REVIEW_FLAG_GAP;
  const reviewClosed = flagged && Boolean(player.review_signature) && player.review_signature === reviewSignature;
  return {
    count,
    legacyCount,
    disqualifiedCount,
    categoryAverages,
    avgOverall, // the player's points: assigned points, else the raters' average, else a carried-over rating
    ratersAverage,
    assigned,
    assignedPoints,
    carried, // true while the points come from an earlier season
    carriedPoints,
    carriedFrom: carried ? player.carried_from_name || null : null,
    calculatedLevel, // from the raters' average
    level: player.level_override || levelForScore(avgOverall),
    overridden: Boolean(player.level_override),
    rated: count > 0 || assigned || carried || Boolean(player.level_override),
    levelSpread,
    needsReview: flagged && !reviewClosed,
    reviewClosed,
    reviewSignature,
  };
}

// Ratings carry over from season to season: a player with no carried rating recorded for this season
// gets their latest final rating from an earlier season (assigned, raters' average or carried there),
// set on the row as carried_points / carried_from_name. It only counts while the player has no rating
// (or assigned rating) of their own this season. Mutates and returns the rows.
async function fillCarried(players, seasonId) {
  const need = players.filter((p) => p && (p.carried_points === null || p.carried_points === undefined));
  if (!need.length || !seasonId) return players;
  const earlier = await db.many(
    `SELECT s.id, s.name FROM seasons s, seasons cur
      WHERE cur.id = $1 AND (coalesce(s.start_date, s.created_at::date), s.id) < (coalesce(cur.start_date, cur.created_at::date), cur.id)
      ORDER BY coalesce(s.start_date, s.created_at::date) DESC, s.id DESC`,
    [seasonId]
  );
  if (!earlier.length) return players;
  const ids = [...new Set(need.map((p) => p.id))];
  const seasonIds = earlier.map((s) => s.id);
  const entries = await db.many(
    `SELECT player_id, season_id, points_override, carried_points, level_override FROM season_players
      WHERE player_id = ANY($1::int[]) AND season_id = ANY($2::int[])`,
    [ids, seasonIds]
  );
  const { ratings, categories } = await loadRatings({ playerIds: ids });
  const entryOf = new Map(entries.map((e) => [`${e.season_id}:${e.player_id}`, e]));
  const ratingsOf = new Map();
  for (const r of ratings) {
    const k = `${r.season_id}:${r.player_id}`;
    if (!ratingsOf.has(k)) ratingsOf.set(k, []);
    ratingsOf.get(k).push(r);
  }
  const found = new Map();
  for (const pid of ids) {
    for (const s of earlier) {
      const k = `${s.id}:${pid}`;
      if (!entryOf.has(k) && !ratingsOf.has(k)) continue;
      const pts = summarize(ratingsOf.get(k) || [], categories, entryOf.get(k) || {}).avgOverall;
      if (pts !== null && pts !== undefined) { found.set(pid, { pts, name: s.name }); break; }
    }
  }
  for (const p of need) {
    const f = found.get(p.id);
    if (f) { p.carried_points = f.pts; p.carried_from_name = f.name; }
  }
  return players;
}

// players: roster rows for one season (level_override comes from the season entry).
async function summariesForPlayers(players, seasonId) {
  if (!players.length) return new Map();
  await fillCarried(players, seasonId);
  const { ratings, categories } = await loadRatings({ playerIds: players.map((p) => p.id), seasonId });
  const grouped = new Map(players.map((p) => [p.id, []]));
  for (const r of ratings) grouped.get(r.player_id).push(r);
  const out = new Map();
  for (const p of players) out.set(p.id, summarize(grouped.get(p.id), categories, p));
  return out;
}

// One summary per season the player was rostered or rated in, newest first.
async function playerHistory(playerId) {
  const entries = await db.many(
    `SELECT s.id AS season_id, s.name AS season_name, s.start_date, s.archived_at, sp.level_override, sp.points_override, sp.review_signature,
            sp.carried_points, (SELECT x.name FROM seasons x WHERE x.id = sp.carried_from_season_id) AS carried_from_name,
            (SELECT string_agg(coalesce(t.name, 'No team') || CASE WHEN tr.is_sub THEN ' (sub)' ELSE '' END, ', ' ORDER BY tr.is_sub, t.name)
               FROM team_rosters tr LEFT JOIN teams t ON t.id = tr.team_id WHERE tr.season_player_id = sp.id) AS teams,
            (SELECT tr.jersey_number FROM team_rosters tr WHERE tr.season_player_id = sp.id AND tr.jersey_number IS NOT NULL
              ORDER BY tr.is_sub, tr.id LIMIT 1) AS jersey_number
       FROM seasons s
       LEFT JOIN season_players sp ON sp.season_id = s.id AND sp.player_id = $1
      WHERE sp.id IS NOT NULL OR EXISTS (SELECT 1 FROM ratings r WHERE r.season_id = s.id AND r.player_id = $1)
      ORDER BY coalesce(s.start_date, s.created_at::date) DESC, s.id DESC`,
    [playerId]
  );
  const { ratings, categories } = await loadRatings({ playerIds: [playerId] });
  // Oldest first, so a season with no rating of its own carries the latest earlier one.
  let last = null;
  const seasons = entries.slice().reverse().map((e) => {
    if ((e.carried_points === null || e.carried_points === undefined) && last) {
      e.carried_points = last.pts;
      e.carried_from_name = last.name;
    }
    const summary = summarize(ratings.filter((r) => r.season_id === e.season_id), categories, e);
    if (summary.avgOverall !== null) last = { pts: summary.avgOverall, name: e.season_name };
    return { ...e, summary };
  });
  return { categories, seasons: seasons.reverse() };
}

module.exports = {
  playerHistory,
  ALREADY_RATED_MESSAGE,
  MAX_POINTS,
  REVIEW_FLAG_GAP,
  getCategories,
  weightedOverall,
  parseRatingForm,
  createRating,
  updateRating,
  loadRatings,
  summarize,
  summariesForPlayers,
  fillCarried,
};
