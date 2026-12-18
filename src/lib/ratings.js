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

// Aggregates a player's ratings into their rating, level and review flag.
//
// Ratings are cumulative across seasons: a player's rating in a season counts every rating from that
// season and every earlier one, with each rater counted once (a rater's latest rating replaces their
// earlier one). A rating assigned while deciding an appeal or rating request is a fresh start: it
// replaces every rating before it and counts as one rating, and ratings submitted after it average in.
// Ratings from later seasons never change an earlier season's rating.
//
//   allRatings: the player's ratings (any seasons; legacy and disqualified ones are reported, not counted)
//   player:     the season entry (level_override, review_signature, carried_points/carried_from_name as a
//               fallback, and points_override/points_override_at when ctx.assignments isn't given)
//   ctx:        { seasonId, rankOf(seasonId) -> order (undefined = unknown), nameOf(seasonId),
//                 assignments: [{ season_id, points, at }] }. Without ctx everything is one season.
function summarize(allRatings, categories, player = {}, ctx = {}) {
  const seasonId = ctx.seasonId === undefined ? null : ctx.seasonId;
  const rankOf = ctx.rankOf || (() => 0);
  const nameOf = ctx.nameOf || (() => null);
  const myRank = seasonId === null ? 0 : rankOf(seasonId);
  const inScope = (sid) => {
    const r = rankOf(sid);
    return r !== undefined && r <= myRank;
  };
  const isThisSeason = (sid) => seasonId === null || sid === seasonId;
  const own = allRatings.filter((r) => isThisSeason(r.season_id));
  const legacyCount = own.filter((r) => r.legacy).length;
  const disqualifiedCount = own.filter((r) => r.disqualified && !r.legacy).length;
  const usable = allRatings.filter((r) => !r.legacy && !r.disqualified && inScope(r.season_id));
  const seasonCount = usable.filter((r) => isThisSeason(r.season_id)).length;

  const assignments = (ctx.assignments
    || (player.points_override === null || player.points_override === undefined ? [] : [{ season_id: seasonId, points: Number(player.points_override), at: player.points_override_at }])
  ).filter((a) => a && a.points !== null && a.points !== undefined && inScope(a.season_id));
  // Oldest first. An assignment with no time counts as the end of its season.
  const time = (d) => (d ? new Date(d).getTime() : Infinity);
  const events = [
    ...usable.map((r) => ({ rank: rankOf(r.season_id), at: time(r.created_at), r })),
    ...assignments.map((a) => ({ rank: rankOf(a.season_id), at: time(a.at), a })),
  ].sort((x, y) => x.rank - y.rank || x.at - y.at || (x.a ? 1 : 0) - (y.a ? 1 : 0));
  const latest = new Map();
  let baseline = null;
  for (const e of events) {
    if (e.a) {
      latest.clear();
      baseline = { points: Number(e.a.points), season_id: e.a.season_id, at: e.a.at || null };
    } else {
      // Each rater counts once (their latest rating); a rating with no rater counts on its own.
      latest.set(e.r.rater_id !== null && e.r.rater_id !== undefined ? `u${e.r.rater_id}` : e.r, e.r);
    }
  }
  const counted = [...latest.values()];
  const count = counted.length;

  const categoryAverages = {};
  for (const cat of categories) {
    const vals = counted.map((r) => r.scoreMap[cat.id]).filter(Boolean).map((x) => x.score);
    categoryAverages[cat.id] = vals.length ? roundHalfUp(vals.reduce((a, b) => a + b, 0) / vals.length, 2) : null;
  }
  const values = counted.map((r) => r.overall).filter((v) => v !== null);
  if (baseline) values.push(baseline.points);
  let avgOverall = values.length ? roundHalfUp(values.reduce((a, b) => a + b, 0) / values.length, 2) : null;

  // Which seasons the rating comes from.
  const sources = new Set(counted.map((r) => r.season_id));
  if (baseline) sources.add(baseline.season_id);
  const latestSource = [...sources].sort((a, b) => (rankOf(b) || 0) - (rankOf(a) || 0))[0];
  let carried = avgOverall !== null && seasonId !== null && !sources.has(seasonId);
  let carriedFrom = carried ? nameOf(latestSource) : null;
  // A rating recorded when the roster was brought in, used only when there's nothing to count.
  const storedCarry = player.carried_points === null || player.carried_points === undefined ? null : Number(player.carried_points);
  if (avgOverall === null && storedCarry !== null) {
    avgOverall = storedCarry;
    carried = true;
    carriedFrom = player.carried_from_name || null;
  }
  const fromEarlier = [...sources].some((sid) => !isThisSeason(sid));

  const assigned = Boolean(baseline) && isThisSeason(baseline.season_id);
  const assignedPoints = assigned ? baseline.points : null;
  const fmt = (v) => Number(v).toFixed(2);
  const parts = [];
  if (baseline) parts.push(`assigned ${fmt(baseline.points)}`);
  if (count) parts.push(`${count} rating${count === 1 ? '' : 's'}`);
  const basis = avgOverall === null
    ? null
    : carried
      ? `carried over${carriedFrom ? ` from ${carriedFrom}` : ''}${parts.length ? ` (${parts.join(' + ')})` : ''}`
      : `${parts.join(' + ')}${fromEarlier ? ' incl. earlier seasons' : ''}`;

  const finalIdx = counted.map((r) => levelIndex(r.effective_level)).filter((v) => v !== null);
  const levelSpread = finalIdx.length > 1 ? Math.max(...finalIdx) - Math.min(...finalIdx) : 0;
  // Fingerprint of the counted ratings. A closed third review stays closed only while this matches.
  const reviewSignature = counted.map((r) => `${r.id}:${new Date(r.updated_at).getTime()}`).sort().join(',');
  const flagged = levelSpread >= REVIEW_FLAG_GAP;
  const reviewClosed = flagged && Boolean(player.review_signature) && player.review_signature === reviewSignature;
  return {
    count, // raters counted in the rating (each once, latest rating), this season and earlier
    seasonCount, // ratings submitted this season
    legacyCount,
    disqualifiedCount,
    categoryAverages,
    avgOverall, // the player's points: the cumulative average (with any assigned rating as one rating)
    ratersAverage: avgOverall,
    counted, // the ratings counted, newest season last
    baseline, // the assigned rating everything since builds on, if any: { points, season_id, at }
    assigned, // this season's assigned rating is the starting point
    assignedPoints,
    fromEarlier, // includes ratings (or an assigned rating) from earlier seasons
    carried, // nothing from this season yet: the rating comes from earlier seasons
    carriedPoints: carried ? avgOverall : null,
    carriedFrom,
    basis, // e.g. "3 ratings incl. earlier seasons", "assigned 7.00 + 1 rating", "carried over from Fall"
    calculatedLevel: levelForScore(avgOverall),
    level: player.level_override || levelForScore(avgOverall),
    overridden: Boolean(player.level_override),
    rated: avgOverall !== null || Boolean(player.level_override),
    levelSpread,
    needsReview: flagged && !reviewClosed,
    reviewClosed,
    reviewSignature,
  };
}

// Season order (by start date, then creation) and names, for cumulative ratings.
async function seasonOrder() {
  const rows = await db.many('SELECT id, name FROM seasons ORDER BY coalesce(start_date, created_at::date), id');
  const rank = new Map(rows.map((r, i) => [r.id, i]));
  const name = new Map(rows.map((r) => [r.id, r.name]));
  return { rankOf: (id) => rank.get(id), nameOf: (id) => name.get(id) || null };
}

// Everything needed for cumulative ratings of these players: all their ratings (every season) and
// every assigned rating.
async function cumulativeData(playerIds) {
  const ids = [...new Set(playerIds)].filter(Boolean);
  const [{ ratings, categories }, assigned, order] = await Promise.all([
    ids.length ? loadRatings({ playerIds: ids }) : { ratings: [], categories: await getCategories() },
    ids.length
      ? db.many(
          `SELECT player_id, season_id, points_override AS points, points_override_at AS at FROM season_players
            WHERE player_id = ANY($1::int[]) AND points_override IS NOT NULL`,
          [ids]
        )
      : [],
    seasonOrder(),
  ]);
  const ratingsOf = new Map(ids.map((id) => [id, []]));
  for (const r of ratings) ratingsOf.get(r.player_id).push(r);
  const assignmentsOf = new Map(ids.map((id) => [id, []]));
  for (const a of assigned) assignmentsOf.get(a.player_id).push({ ...a, points: Number(a.points) });
  return { ratingsOf, assignmentsOf, categories, ...order };
}

const summaryFrom = (data, player, seasonId) =>
  summarize(data.ratingsOf.get(player.id) || [], data.categories, player, {
    seasonId, rankOf: data.rankOf, nameOf: data.nameOf, assignments: data.assignmentsOf.get(player.id) || [],
  });

// players: roster rows for one season (level_override, review_signature and any recorded carried
// rating come from the season entry). Returns Map(player id -> summary).
async function summariesForPlayers(players, seasonId) {
  if (!players.length) return new Map();
  const data = await cumulativeData(players.map((p) => p.id));
  return new Map(players.map((p) => [p.id, summaryFrom(data, p, seasonId)]));
}

// One player in one season: the summary, that season's ratings (for listing) and the ratings from
// earlier seasons that still count.
async function seasonSummary(player, seasonId) {
  const data = await cumulativeData([player.id]);
  const summary = summaryFrom(data, player, seasonId);
  const all = data.ratingsOf.get(player.id) || [];
  return {
    summary,
    categories: data.categories,
    ratings: all.filter((r) => r.season_id === seasonId),
    earlier: summary.counted.filter((r) => r.season_id !== seasonId),
  };
}

// One summary per season the player was rostered or rated in, newest first. Each season's rating is
// cumulative up to that season.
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
  const data = await cumulativeData([playerId]);
  const seasons = entries.map((e) => ({ ...e, summary: summaryFrom(data, { ...e, id: playerId }, e.season_id) }));
  return { categories: data.categories, seasons };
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
  seasonSummary,
  cumulativeData,
  seasonOrder,
};
