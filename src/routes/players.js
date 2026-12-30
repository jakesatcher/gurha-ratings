'use strict';

const express = require('express');
const config = require('../config');
const db = require('../db');
const { requireAuth, requireRater } = require('../middleware/auth');
const { audit } = require('../lib/audit');
const R = require('../lib/ratings');
const roster = require('../lib/roster');
const levels = require('../lib/levels');
const { levelForScore } = levels;
const TS = require('../lib/teamscore');
const { toCsv } = require('../lib/csv');
const { nameKey } = require('../lib/identity');

const router = express.Router();

// ---------- Where to go after rating: back to the roster the player was opened from ----------

// Pages that list players to rate. Viewing one remembers it, so rating a player opened from it
// (directly or via the player's page) comes back to the same list, filters included.
const ROSTER_PAGES = [/^\/teams\/\d+$/, /^\/leagues\/[^/]+$/, /^\/players$/, /^\/reports\/teams$/, /^\/reports\/leagues\/[^/]+$/];

// Only same-site paths to a roster page are allowed (no open redirects).
function safeRosterUrl(v) {
  const s = String(v || '');
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || s.length > 500 || /[\r\n]/.test(s)) return null;
  const path = s.split(/[?#]/)[0];
  return ROSTER_PAGES.some((re) => re.test(path)) ? s : null;
}

router.use((req, res, next) => {
  if (req.method === 'GET' && req.user && ROSTER_PAGES.some((re) => re.test(req.path))) req.session.rosterUrl = req.originalUrl;
  res.locals.backToRoster = safeRosterUrl(req.query.back) || safeRosterUrl(req.body && req.body.back) || safeRosterUrl(req.session && req.session.rosterUrl);
  next();
});

function canSeeRaterNames(user) {
  return user.role === 'admin' || config.showRaterNamesToRaters;
}

async function seasonLeagueNames(seasonId) {
  return (await db.many('SELECT DISTINCT division FROM teams WHERE season_id = $1 AND division IS NOT NULL ORDER BY division', [seasonId])).map((r) => r.division);
}

function noSeason(req, res) {
  return res.status(404).render('error', {
    title: 'No seasons yet',
    message: req.user.role === 'admin' ? 'Create a season under Admin → Seasons to get started.' : 'No season has been set up yet. Check back soon.',
  });
}

// Switch the season being viewed.
router.post('/season', requireAuth, async (req, res) => {
  const season = await db.one('SELECT id, archived_at FROM seasons WHERE id = $1', [Number(req.body.season_id) || 0]);
  // Archived seasons are for admins only.
  if (season && (!season.archived_at || req.user.role === 'admin')) req.session.seasonId = season.id;
  const back = String(req.body.return_to || '');
  // Player pages stay put; anything season-specific (forms, filters) goes back to its list.
  const safe = back.startsWith('/') && !back.startsWith('//') ? back.replace(/\/(rate|edit)$/, '').split('?')[0] : '/players';
  res.redirect(safe.startsWith('/admin/ratings') ? '/players' : safe);
});

// ---------- Browse: league → team → player ----------

const NO_LEAGUE = '_none';
const leagueKey = (division) => (division ? encodeURIComponent(division) : NO_LEAGUE);

// Everything the browse pages need for a season, computed once: teams with roster stats, grouped by league.
async function browseData(season, userId) {
  const [players, teams, mineRows] = await Promise.all([
    roster.searchRoster(season.id),
    roster.seasonTeams(season.id),
    db.many('SELECT player_id FROM ratings WHERE rater_id = $1 AND season_id = $2', [userId, season.id]),
  ]);
  const summaries = await R.summariesForPlayers(players, season.id);
  const mine = new Set(mineRows.map((r) => r.player_id));
  const stats = (list) => {
    const rated = list.filter((p) => summaries.get(p.id).rated);
    const scores = rated.map((p) => summaries.get(p.id).avgOverall).filter((v) => v !== null);
    const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
    return {
      players: list.length,
      rated: rated.length,
      ratedByMe: list.filter((p) => mine.has(p.id)).length,
      review: list.filter((p) => summaries.get(p.id).needsReview).length,
      avg,
      level: levelForScore(avg),
    };
  };
  const teamRows = teams.map((t) => {
    const members = players.filter((p) => p.memberships.some((m) => m.team_id === t.id));
    return { ...t, members, stats: stats(members) };
  });
  const leagues = new Map();
  for (const t of teamRows) {
    const key = leagueKey(t.division);
    if (!leagues.has(key)) leagues.set(key, { key, name: t.division || 'No league', division: t.division || null, teams: [] });
    leagues.get(key).teams.push(t);
  }
  for (const l of leagues.values()) {
    const people = [...new Map(l.teams.flatMap((t) => t.members).map((p) => [p.id, p])).values()];
    l.stats = stats(people);
  }
  const unassigned = players.filter((p) => !p.memberships.some((m) => m.team_id));
  const sorted = [...leagues.values()].sort((a, b) => (a.key === NO_LEAGUE) - (b.key === NO_LEAGUE) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { players, summaries, mine, leagues: sorted, unassigned, totals: stats(players) };
}

router.get('/players', requireAuth, async (req, res, next) => {
  if (!req.season) return noSeason(req, res);
  const searching = ['q', 'team', 'position', 'status', 'sort'].some((k) => req.query[k]) || req.query.view === 'all';
  if (searching) return next();
  const data = await browseData(req.season, req.user.id);
  res.render('players/leagues', { title: 'Leagues', ...data });
});

router.get('/leagues/:key', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  const data = await browseData(req.season, req.user.id);
  const league = data.leagues.find((l) => l.key === leagueKey(req.params.key === NO_LEAGUE ? null : req.params.key));
  if (!league) return res.status(404).render('error', { title: 'Not found', message: `That league isn't in ${req.season.name}.` });
  res.render('players/league', { title: league.name, league, leagueNames: data.leagues.map((l) => l.division).filter(Boolean) });
});

router.get('/teams/:id', requireAuth, async (req, res) => {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [Number(req.params.id) || 0]);
  if (!team) return res.status(404).render('error', { title: 'Not found', message: 'Team not found.' });
  if (!req.season || req.season.id !== team.season_id) {
    // Follow the team into its season so ratings and links line up.
    req.session.seasonId = team.season_id;
    return res.redirect(req.originalUrl);
  }
  const players = await roster.teamRoster(team.id);
  const summaries = await R.summariesForPlayers(players, req.season.id);
  const mine = new Set(
    (await db.many('SELECT player_id FROM ratings WHERE rater_id = $1 AND season_id = $2', [req.user.id, req.season.id])).map((r) => r.player_id)
  );
  const rated = players.filter((p) => summaries.get(p.id).rated).length;
  res.render('players/team', {
    title: team.name,
    team,
    ...(await teamCheck(team, players, summaries)),
    captains: await db.many(`SELECT id, name, email FROM users WHERE role = 'captain' AND captain_team_id = $1 ORDER BY lower(name)`, [team.id]),
    canManageRoster: require('./captains').canManage(req.user, team),
    canSetPositions: require('./captains').canSetPositions(req.user, team),
    leagueHref: `/leagues/${leagueKey(team.division)}`,
    players,
    summaries,
    mine,
    rated,
    ratedByMe: players.filter((p) => mine.has(p.id)).length,
    leagueNames: await seasonLeagueNames(team.season_id),
  });
});

// ---------- Raters add unlisted players to a team ----------

// Someone not on the roster (or not wearing their rostered number): a name and/or number plus a short
// description. They join the team as an "added" spot that doesn't count toward the team Score, and
// admins can later merge them into the real player from Admin → Duplicates.
async function addableTeam(req, res) {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [Number(req.params.id) || 0]);
  if (!team) {
    res.status(404).render('error', { title: 'Not found', message: 'Team not found.' });
    return null;
  }
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [team.season_id]);
  if (!season.ratings_open) {
    res.status(403).render('error', { title: 'Ratings closed', message: `Ratings for ${season.name} are closed, so players can't be added.` });
    return null;
  }
  return team;
}

function parseAddedPlayer(body) {
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const number = String(body.number || '').trim().replace(/^#/, '').slice(0, 5);
  const note = String(body.note || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const errors = [];
  if (!name && !number) errors.push('Enter a name, a number, or both.');
  if (number && !/^[0-9A-Za-z]{1,5}$/.test(number)) errors.push('The number can only contain letters and digits (e.g. 12 or 00).');
  if (/[<>]/.test(name)) errors.push("The name can't contain < or >.");
  if (!note) errors.push('Add a brief description so admins can tell who this is (e.g. "red helmet, left-handed D, wearing #12 but rostered as #21").');
  const words = name ? name.split(' ') : [];
  const first = words.length > 1 ? words.slice(0, -1).join(' ') : words[0] || 'Unlisted';
  const last = words.length > 1 ? words[words.length - 1] : number ? `#${number}` : '(unlisted)';
  return { name, number, note, first, last, errors };
}

router.get('/teams/:id/add-player', requireRater, async (req, res) => {
  const team = await addableTeam(req, res);
  if (!team) return;
  res.render('players/add-player', { title: `Add a player to ${team.name}`, team, values: {}, errors: [] });
});

router.post('/teams/:id/add-player', requireRater, async (req, res) => {
  const team = await addableTeam(req, res);
  if (!team) return;
  const v = parseAddedPlayer(req.body);
  if (v.errors.length) {
    return res.status(422).render('players/add-player', { title: `Add a player to ${team.name}`, team, values: req.body, errors: v.errors });
  }
  // Two raters adding the same unlisted person: reuse the earlier entry instead of making a second one.
  const existing = await db.one(
    `SELECT p.id FROM players p
       JOIN season_players sp ON sp.player_id = p.id AND sp.season_id = $1
       JOIN team_rosters tr ON tr.season_player_id = sp.id AND tr.team_id = $2
      WHERE p.added_by IS NOT NULL AND lower(p.first_name) = lower($3) AND lower(p.last_name) = lower($4)
        AND coalesce(tr.jersey_number, '') = $5
      LIMIT 1`,
    [team.season_id, team.id, v.first, v.last, v.number]
  );
  if (existing) {
    req.flash('info', `${v.first} ${v.last} was already added to ${team.name}. Rate them here.`);
    return res.redirect(`/players/${existing.id}/rate?back=${encodeURIComponent(`/teams/${team.id}`)}`);
  }
  const player = await db.tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO players (first_name, last_name, name_key, source, added_by, added_note) VALUES ($1, $2, $3, 'manual', $4, $5) RETURNING id`,
      [v.first, v.last, nameKey(v.first, v.last), req.user.id, v.note]
    );
    const spId = await roster.ensureSeasonPlayer(c, team.season_id, rows[0].id, 'rater');
    await roster.upsertMembership(c, spId, { team_id: team.id, jersey_number: v.number || null, is_sub: true, source: 'rater' });
    await audit(req.user.id, 'player_added_by_rater', 'player', rows[0].id, {
      team: team.name, team_id: team.id, season_id: team.season_id, name: v.name || null, number: v.number || null, description: v.note,
    }, c);
    return rows[0];
  });
  req.session.seasonId = team.season_id;
  req.flash('success', `Added ${v.first} ${v.last} to ${team.name}.`);
  res.redirect(`/players/${player.id}/rate?back=${encodeURIComponent(`/teams/${team.id}`)}`);
});

// ---------- Players suggest a rating (approved by raters/admins under Reviews) ----------

async function suggestable(req, res) {
  if (!req.user.isPlayer) {
    res.status(403).render('error', { title: 'Not available', message: 'Suggestions are for player accounts. Raters rate players directly.' });
    return null;
  }
  const player = await ratablePlayer(req, res);
  if (!player) return null;
  if (player.added_by) {
    res.status(404).render('error', { title: 'Not available', message: 'Ratings can\'t be suggested for a rater-added placeholder.' });
    return null;
  }
  const existing = await db.one('SELECT id FROM ratings WHERE season_id = $1 AND player_id = $2 AND rater_id = $3', [req.season.id, player.id, req.user.id]);
  const pending = await db.one(`SELECT id FROM rating_suggestions WHERE season_id = $1 AND player_id = $2 AND user_id = $3 AND status = 'pending'`, [req.season.id, player.id, req.user.id]);
  if (existing || pending) {
    req.flash('info', existing ? 'Your suggestion for this player was already approved this season.' : 'You already have a suggestion waiting for approval for this player.');
    res.redirect(`/players/${player.id}`);
    return null;
  }
  return player;
}

router.get('/players/:id/suggest', requireAuth, async (req, res) => {
  const player = await suggestable(req, res);
  if (!player) return;
  res.render('players/suggest', { title: `Suggest a rating for ${player.first_name} ${player.last_name}`, player, categories: await R.getCategories(), values: {}, errors: [] });
});

router.post('/players/:id/suggest', requireAuth, async (req, res) => {
  const player = await suggestable(req, res);
  if (!player) return;
  const categories = await R.getCategories();
  const parsed = R.parseRatingForm(req.body, categories);
  const comment = String(req.body.evidence || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 2000);
  const errors = parsed.errors.map((e) => e.replace(/^[^:]+: /, ''));
  if (comment.length < 10) errors.push('Say briefly why (at least 10 characters).');
  if (parsed.scores.length !== 1) errors.push('Choose one level.');
  if (errors.length) {
    return res.status(422).render('players/suggest', { title: `Suggest a rating for ${player.first_name} ${player.last_name}`, player, categories, values: req.body, errors });
  }
  const s = parsed.scores[0];
  try {
    const row = await db.one(
      `INSERT INTO rating_suggestions (season_id, player_id, user_id, grade, score, comment) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.season.id, player.id, req.user.id, s.grade, s.score, comment]
    );
    await audit(req.user.id, 'rating_suggested', 'player', player.id, { suggestion_id: row.id, grade: s.grade, season_id: req.season.id });
  } catch (err) {
    if (err.code !== '23505') throw err; // a pending suggestion already exists (double submit)
  }
  const grade = levels.gradeByKey(s.grade);
  req.flash('success', `Thanks. Your suggestion (${grade ? grade.label : s.grade}) was sent to the raters for approval.`);
  res.redirect(`/players/${player.id}`);
});

// ---------- Search / filtered list ----------

router.get('/players', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  const filters = {
    q: String(req.query.q || '').trim().slice(0, 100),
    team: String(req.query.team || ''),
    position: String(req.query.position || ''),
    status: String(req.query.status || ''),
    sort: String(req.query.sort || 'name'),
  };
  let players = await roster.searchRoster(req.season.id, { ...filters, teamId: filters.team });
  const summaries = await R.summariesForPlayers(players, req.season.id);
  const mine = new Set(
    (await db.many('SELECT player_id FROM ratings WHERE rater_id = $1 AND season_id = $2', [req.user.id, req.season.id])).map((r) => r.player_id)
  );
  if (filters.status === 'unrated') players = players.filter((p) => !mine.has(p.id));
  if (filters.status === 'rated') players = players.filter((p) => mine.has(p.id));
  if (filters.status === 'review') players = players.filter((p) => summaries.get(p.id).needsReview);
  if (filters.status === 'none') players = players.filter((p) => !summaries.get(p.id).rated);
  if (filters.sort === 'rating') {
    players.sort((a, b) => (summaries.get(b.id).avgOverall ?? -1) - (summaries.get(a.id).avgOverall ?? -1));
  }
  res.render('players/index', { title: 'Players', players, summaries, mine, filters, teams: await roster.seasonTeams(req.season.id), seasonExceptions: await TS.exceptionsFor(req.season.id) });
});

router.get('/players/:id', requireAuth, async (req, res) => {
  const playerId = Number(req.params.id) || 0;
  const base = await db.one('SELECT * FROM players WHERE id = $1', [playerId]);
  if (!base || (!base.active && req.user.role !== 'admin')) {
    return res.status(404).render('error', { title: 'Not found', message: 'Player not found.' });
  }
  const entry = req.season ? await roster.seasonPlayer(req.season.id, playerId) : null;
  const player = entry || base;
  // Ratings are cumulative: this season's ratings plus earlier seasons' (each rater once, latest rating).
  const { summary, categories, ratings, earlier } = req.season
    ? await R.seasonSummary(player, req.season.id)
    : { summary: R.summarize([], await R.getCategories(), player), categories: await R.getCategories(), ratings: [], earlier: [] };
  const myRating = ratings.find((r) => r.rater_id === req.user.id) || null;
  const showNames = canSeeRaterNames(req.user);
  // Raters are numbered the same way in both lists.
  const raterNo = new Map();
  [...earlier, ...ratings].forEach((r) => {
    if (!raterNo.has(r.rater_id)) raterNo.set(r.rater_id, raterNo.size + 1);
    r.display_name = showNames || r.rater_id === req.user.id ? r.rater_name : `Rater ${raterNo.get(r.rater_id)}`;
  });
  const history = await R.playerHistory(playerId);
  // Archived seasons are for admins only.
  if (req.user.role !== 'admin') history.seasons = history.seasons.filter((h) => !h.archived_at);
  res.render('players/show', {
    reviewClosedByName: entry && entry.review_closed_by ? ((await db.one('SELECT name FROM users WHERE id = $1', [entry.review_closed_by])) || {}).name : null,
    canAppeal: Boolean(
      base.active && !base.added_by &&
        (await db.one(
          `SELECT 1 AS ok FROM season_players WHERE player_id = $1 AND season_id =
             (SELECT id FROM seasons ORDER BY is_current DESC, coalesce(start_date, created_at::date) DESC, id DESC LIMIT 1)`,
          [base.id]
        ))
    ),
    mySuggestion: req.user.isPlayer && req.season
      ? await db.one(`SELECT * FROM rating_suggestions WHERE season_id = $1 AND player_id = $2 AND user_id = $3 ORDER BY id DESC LIMIT 1`, [req.season.id, base.id, req.user.id])
      : null,
    playerExceptions: new Map((await db.many('SELECT team_id, reason FROM team_exceptions WHERE player_id = $1', [base.id])).map((e) => [e.team_id, e])),
    assignedByName: entry && entry.points_override_by ? ((await db.one('SELECT name FROM users WHERE id = $1', [entry.points_override_by])) || {}).name : null,
    addedByName: base.added_by ? ((await db.one('SELECT name FROM users WHERE id = $1', [base.added_by])) || {}).name : null,
    // Admins can match a rater-added player to the rostered player they really are.
    matchChoices: base.added_by && req.user.role === 'admin' && req.season
      ? (await roster.searchRoster(req.season.id, { includeInactive: true }))
          .filter((x) => x.id !== base.id && !x.added_by)
          .sort((x, y) => (x.team || '').localeCompare(y.team || '') || x.last_name.localeCompare(y.last_name))
      : [],
    title: `${player.first_name} ${player.last_name}`,
    player,
    onRoster: Boolean(entry),
    ratings,
    earlier,
    categories,
    summary,
    myRating,
    history,
    canRate: Boolean(req.user.canRate && entry && base.active && req.season.ratings_open),
  });
});

function renderAlreadyRated(res, player) {
  return res.status(409).render('ratings/already-rated', { title: 'Already rated', player, message: R.ALREADY_RATED_MESSAGE });
}

// Returns the season roster row if this player can be rated in the selected season, else renders why not.
async function ratablePlayer(req, res) {
  if (!req.season) {
    noSeason(req, res);
    return null;
  }
  const player = await roster.seasonPlayer(req.season.id, Number(req.params.id) || 0);
  if (!player || !player.active) {
    res.status(404).render('error', { title: 'Not found', message: `That player isn't on the ${req.season.name} roster.` });
    return null;
  }
  if (!req.season.ratings_open) {
    res.status(403).render('error', { title: 'Ratings closed', message: `Ratings for ${req.season.name} are closed.` });
    return null;
  }
  return player;
}

async function existingRating(req, player) {
  return db.one('SELECT id FROM ratings WHERE season_id = $1 AND player_id = $2 AND rater_id = $3', [req.season.id, player.id, req.user.id]);
}

router.get('/players/:id/rate', requireRater, async (req, res) => {
  const player = await ratablePlayer(req, res);
  if (!player) return;
  if (await existingRating(req, player)) return renderAlreadyRated(res, player);
  const categories = await R.getCategories();
  res.render('ratings/form', { title: `Rate ${player.first_name} ${player.last_name}`, player, categories, values: {}, errors: [], mode: 'create', R });
});

router.post('/players/:id/rate', requireRater, async (req, res) => {
  const player = await ratablePlayer(req, res);
  if (!player) return;
  // Guard against the season being switched in another tab while the form was open.
  if (req.body.season_id && Number(req.body.season_id) !== req.season.id) {
    req.flash('error', 'You switched seasons while rating. Please check the season and submit again.');
    return res.redirect(`/players/${player.id}`);
  }
  if (await existingRating(req, player)) return renderAlreadyRated(res, player);

  const categories = await R.getCategories();
  const { errors, data, scores } = R.parseRatingForm(req.body, categories);
  if (errors.length) {
    return res.status(422).render('ratings/form', {
      title: `Rate ${player.first_name} ${player.last_name}`, player, categories, values: req.body, errors, mode: 'create', R,
    });
  }
  try {
    const ratingId = await db.tx(async (c) => {
      const id = await R.createRating(c, req.season.id, player.id, req.user.id, data, scores);
      await audit(req.user.id, 'rating_created', 'rating', id, { player_id: player.id, season_id: req.season.id }, c);
      return id;
    });
    req.flash('success', `Rating submitted for ${player.first_name} ${player.last_name}. Thank you!`);
    const back = safeRosterUrl(req.body.back) || safeRosterUrl(req.session.rosterUrl);
    res.redirect(back ? `${back.split('#')[0]}#player-${player.id}` : `/players/${player.id}#rating-${ratingId}`);
  } catch (err) {
    // Unique (season, player, rater) violation: a concurrent duplicate submission.
    if (err.code === '23505') return renderAlreadyRated(res, player);
    throw err;
  }
});

// ---------- Team summary report (mirrors the GURHA Team Player Rating & Division Summary) ----------

// ---------- Teams tab: league → team → team summary (with Score vs allowed points) ----------

// Adds score / cap / status and rule compliance to each team in each league.
async function withScores(data, seasonId) {
  const [caps, rules, exceptions] = await Promise.all([TS.capsFor(seasonId), TS.rulesFor(seasonId), TS.exceptionsFor(seasonId)]);
  for (const l of data.leagues) {
    l.capInfo = caps(l.division);
    l.cap = l.capInfo ? l.capInfo.cap : null;
    l.rules = rules(l.division);
    for (const t of l.teams) {
      const isSub = (p) => !p.memberships.some((m) => m.team_id === t.id && !m.is_sub);
      const isGoalie = (p) => p.memberships.some((m) => m.team_id === t.id && TS.isGoaliePosition(m.position));
      t.goalieIds = new Set(t.members.filter(isGoalie).map((p) => p.id));
      t.exceptions = exceptions(t.id);
      Object.assign(t, TS.teamScore(t.members, data.summaries, isSub, isGoalie));
      Object.assign(t, { cap: l.cap, capPer: l.capInfo ? l.capInfo.perPlayer : null, capInfo: l.capInfo }, TS.capStatus(t.score, l.cap));
      t.compliance = TS.compliance({ players: t.members, summaries: data.summaries, isSub, isGoalie, exceptions: t.exceptions, rules: l.rules, score: t.score, cap: l.cap });
    }
  }
  return data;
}

// One team's roster (from roster.teamRoster) checked against its league: score, cap and compliance.
async function teamCheck(team, players, summaries) {
  const [caps, rules, exceptions] = await Promise.all([TS.capsFor(team.season_id), TS.rulesFor(team.season_id), TS.exceptionsFor(team.season_id)]);
  const capInfo = caps(team.division);
  const cap = capInfo ? capInfo.cap : null;
  const isSub = (p) => p.team_is_sub;
  const isGoalie = (p) => TS.isGoaliePosition(p.team_position);
  const score = TS.teamScore(players, summaries, isSub, isGoalie);
  const ex = exceptions(team.id);
  const leagueRules = rules(team.division);
  return {
    score: { ...score, cap, capInfo, capPer: capInfo ? capInfo.perPlayer : null, ...TS.capStatus(score.score, cap) },
    rules: leagueRules,
    exceptions: ex,
    goalieIds: new Set(players.filter(isGoalie).map((p) => p.id)),
    compliance: TS.compliance({ players, summaries, isSub, isGoalie, exceptions: ex, rules: leagueRules, score: score.score, cap }),
  };
}

router.get('/reports/teams', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  if (req.query.team) {
    const team = await db.one('SELECT * FROM teams WHERE id = $1', [Number(req.query.team) || 0]);
    if (!team) return res.status(404).render('error', { title: 'Not found', message: 'Team not found.' });
    if (req.season.id !== team.season_id) {
      req.session.seasonId = team.season_id;
      return res.redirect(req.originalUrl);
    }
    const players = await roster.teamRoster(team.id);
    const summaries = await R.summariesForPlayers(players, req.season.id);
    return res.render('players/team-report', {
      title: `${team.name} summary`,
      team,
      players,
      summaries,
      showControls: req.user.canRate || require('./captains').canManage(req.user, team),
      ...(await teamCheck(team, players, summaries)),
      leagueHref: `/reports/leagues/${leagueKey(team.division)}`,
      leagueNames: await seasonLeagueNames(team.season_id),
    });
  }
  const data = await withScores(await browseData(req.season, req.user.id), req.season.id);
  res.render('players/report-leagues', { title: 'Teams', ...data });
});

router.get('/reports/leagues/:key', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  const data = await withScores(await browseData(req.season, req.user.id), req.season.id);
  const league = data.leagues.find((l) => l.key === leagueKey(req.params.key === NO_LEAGUE ? null : req.params.key));
  if (!league) return res.status(404).render('error', { title: 'Not found', message: `That league isn't in ${req.season.name}.` });
  res.render('players/report-league', { title: `${league.name} teams`, league, rosterSize: TS.ROSTER_SIZE, scripts: ['js/league-rules.js'], leagueNames: data.leagues.map((l) => l.division).filter(Boolean) });
});

// ---------- Export: League, Team, Player, Number, Rating (CSV or printable page) ----------

const jerseySort = (j) => {
  const n = parseInt(String(j || '').replace(/\D/g, ''), 10);
  return Number.isNaN(n) ? Infinity : n;
};

// One row per team spot, ordered league → team → jersey → name, and after each team two summary rows:
// its points total (the team Score, against the cap) and its average per player. Scope with
// ?league=<key> or ?team=<id>.
async function exportRows(req) {
  const data = await withScores(await browseData(req.season, req.user.id), req.season.id);
  const teamId = Number(req.query.team) || null;
  const leagueParam = req.query.league ? String(req.query.league) : null;
  const rows = [];
  for (const l of data.leagues) {
    if (leagueParam && l.key !== leagueKey(leagueParam === NO_LEAGUE ? null : leagueParam)) continue;
    for (const t of [...l.teams].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      if (teamId && t.id !== teamId) continue;
      const spots = t.members.map((p) => {
        const regular = p.memberships.find((m) => m.team_id === t.id && !m.is_sub);
        const spot = regular || p.memberships.find((m) => m.team_id === t.id);
        return { p, jersey: spot.jersey_number, sub: !regular, goalie: t.goalieIds.has(p.id) };
      });
      spots.sort((a, b) => a.sub - b.sub || jerseySort(a.jersey) - jerseySort(b.jersey) || a.p.last_name.localeCompare(b.p.last_name));
      for (const { p, jersey, sub, goalie } of spots) {
        const s = data.summaries.get(p.id);
        const flag = t.compliance.flags.get(p.id);
        rows.push({
          league: l.division || 'No league',
          team: t.name,
          player: `${p.last_name}, ${p.first_name}${p.added_by ? ' (Added)' : sub ? ' (Sub)' : goalie ? ' (Goalie)' : ''}${flag === 'exempt' ? ' (Exception)' : flag === 'over-max' ? ' (Over max rating)' : ''}`,
          goalie,
          flag,
          number: jersey || '',
          rating: s.avgOverall,
          level: s.level,
          overridden: s.overridden || s.assigned,
          playerId: p.id,
        });
      }
      const base = { league: l.division || 'No league', team: t.name, number: '', overridden: false, summary: true };
      rows.push({ ...base, player: 'Team points total', rating: t.score, level: t.cap !== null ? `Cap ${t.cap.toFixed(2)}${t.over > 0 ? ` (${t.over.toFixed(2)} over)` : ''}` : null, status: t.status });
      rows.push({ ...base, player: 'Average per player', rating: t.avgPerPlayer, level: t.avgPerPlayer !== null ? levels.levelForScore(t.avgPerPlayer) : null });
      rows.push({ ...base, player: 'Compliance', rating: null, level: !t.compliance.hasRules ? 'No rules set' : t.compliance.ok ? 'OK' : `Out of compliance: ${t.compliance.issues.join(' ')}`, compliance: t.compliance.ok ? 'ok' : 'out' });
    }
  }
  if (!teamId && !leagueParam) {
    for (const p of data.unassigned) {
      const s = data.summaries.get(p.id);
      rows.push({ league: '', team: 'No team', player: `${p.last_name}, ${p.first_name}`, number: '', rating: s.avgOverall, level: s.level, overridden: s.overridden || s.assigned, playerId: p.id });
    }
  }
  const scope = teamId ? (rows[0] ? rows[0].team : 'Team') : leagueParam ? (leagueParam === NO_LEAGUE ? 'No league' : leagueParam) : 'All leagues';
  return { rows, scope };
}

router.get('/reports/export.csv', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  const { rows, scope } = await exportRows(req);
  const fmt2 = (n) => (n === null || n === undefined ? '' : Number(n).toFixed(2));
  const csv = toCsv([
    ['League', 'Team', 'Player', 'Number', 'Rating', 'Level'],
    ...rows.map((r) => [r.league, r.team, r.player, r.number, fmt2(r.rating), r.level ? `${r.level}${r.overridden ? ' *' : ''}` : '']),
  ]);
  const name = `gurha-${req.season.name}-${scope}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}.csv"`);
  res.send(csv);
});

router.get('/reports/export', requireAuth, async (req, res) => {
  if (!req.season) return noSeason(req, res);
  const { rows, scope } = await exportRows(req);
  const query = new URLSearchParams(Object.entries({ league: req.query.league || '', team: req.query.team || '' }).filter(([, v]) => v)).toString();
  res.render('players/export', { title: `Ratings export – ${scope}`, rows, scope, csvHref: `/reports/export.csv${query ? `?${query}` : ''}` });
});

module.exports = router;
