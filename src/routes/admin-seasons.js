'use strict';

// Admin: seasons, teams, and the SportsEngine season/team browser. Mounted inside the admin router.
const express = require('express');

const db = require('../db');
const sportsengine = require('../lib/sportsengine');
const roster = require('../lib/roster');
const R = require('../lib/ratings');
const levels = require('../lib/levels');
const { upsertPlayers } = require('../lib/players');
const { audit } = require('../lib/audit');
const { carryOpenReviews } = require('../lib/reviews-carry');

const router = express.Router();
const id = (req) => Number(req.params.id) || 0;

// Same-site page the form came from (Express 5 dropped redirect('back')).
function back(req, fallback) {
  try {
    const ref = new URL(req.get('Referer'));
    if (ref.host === req.get('host')) return ref.pathname + ref.search;
  } catch {
    /* ignore */
  }
  return fallback;
}

function parseDate(v) {
  const s = String(v || '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null;
}

function seasonFromBody(body) {
  return {
    name: String(body.name || '').trim().slice(0, 100),
    start_date: parseDate(body.start_date),
    end_date: parseDate(body.end_date),
    ratings_open: body.ratings_open === 'on',
  };
}

async function makeCurrent(client, seasonId) {
  await client.query('UPDATE seasons SET is_current = false WHERE is_current AND id <> $1', [seasonId]);
  await client.query('UPDATE seasons SET is_current = true, updated_at = now() WHERE id = $1', [seasonId]);
}

async function nameTaken(name, exceptId = 0) {
  return Boolean(await db.one('SELECT 1 FROM seasons WHERE lower(name) = lower($1) AND id <> $2', [name, exceptId]));
}

// Final ratings of a season's players (assigned, the raters' average, or one carried in from before):
// player id → points. Players with no rating are left out.
async function finalRatings(seasonId) {
  const players = await roster.searchRoster(seasonId, { includeInactive: true });
  const summaries = await R.summariesForPlayers(players, seasonId);
  const out = new Map();
  for (const p of players) {
    const pts = summaries.get(p.id).avgOverall;
    if (pts !== null && pts !== undefined) out.set(p.id, pts);
  }
  return out;
}

// Ports one season into another: teams, active listed players and their team spots (number, position,
// sub), and optionally each returning player's final rating (as a carried-over starting rating), the
// league caps and rules, team exceptions, and team captains. The source season's own ratings are never
// touched. Safe to run more than once: anything already in the target season is left as it is.
async function portSeason(client, fromId, toId, { carryRatings = true, copyRules = true, moveCaptains = true, finals = null } = {}) {
  const out = { teams: 0, players: 0, carried: 0, rules: 0, exceptions: 0, captains: 0, appeals: 0, requests: 0 };
  // League names: from a season on the old names into one on today's, convert them (D3 → D2, ...).
  const { rows: namings } = await client.query('SELECT id, division_names FROM seasons WHERE id = ANY($1::int[])', [[fromId, toId]]);
  const naming = (sid) => (namings.find((n) => n.id === sid) || {}).division_names;
  const convert = naming(fromId) === 'former' && naming(toId) === 'current';
  const div = (d) => (convert && d ? levels.currentDivisionName(d) : d);
  const { rows: srcTeams } = await client.query('SELECT name, division FROM teams WHERE season_id = $1', [fromId]);
  for (const t of srcTeams) {
    out.teams += (await client.query(
      'INSERT INTO teams (season_id, name, division) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [toId, t.name, div(t.division)]
    )).rowCount;
  }
  out.players = (await client.query(
    `INSERT INTO season_players (season_id, player_id, source)
     SELECT $2, sp.player_id, 'copy' FROM season_players sp JOIN players p ON p.id = sp.player_id
      WHERE sp.season_id = $1 AND p.active AND p.added_by IS NULL
     ON CONFLICT (season_id, player_id) DO NOTHING`,
    [fromId, toId]
  )).rowCount;
  await client.query(
    `INSERT INTO team_rosters (season_player_id, team_id, jersey_number, position, is_sub, source)
     SELECT nsp.id, nt.id, tr.jersey_number, tr.position, tr.is_sub, 'copy'
       FROM season_players osp
       JOIN team_rosters tr ON tr.season_player_id = osp.id
       JOIN season_players nsp ON nsp.season_id = $2 AND nsp.player_id = osp.player_id
       LEFT JOIN teams ot ON ot.id = tr.team_id
       LEFT JOIN teams nt ON nt.season_id = $2 AND lower(nt.name) = lower(ot.name)
      WHERE osp.season_id = $1
        AND NOT EXISTS (SELECT 1 FROM team_rosters x WHERE x.season_player_id = nsp.id AND x.team_id IS NOT DISTINCT FROM nt.id)
     ON CONFLICT DO NOTHING`,
    [fromId, toId]
  );
  if (carryRatings && finals && finals.size) {
    const ids = [...finals.keys()];
    out.carried = (await client.query(
      `UPDATE season_players sp SET carried_points = v.pts, carried_from_season_id = $2
         FROM unnest($3::int[], $4::numeric[]) AS v(player_id, pts)
        WHERE sp.season_id = $1 AND sp.player_id = v.player_id AND sp.carried_points IS NULL`,
      [toId, fromId, ids, ids.map((k) => finals.get(k))]
    )).rowCount;
  }
  if (copyRules) {
    for (const c of (await client.query('SELECT * FROM league_caps WHERE season_id = $1', [fromId])).rows) {
      out.rules += (await client.query(
        `INSERT INTO league_caps (season_id, division, max_points, roster_size, per_player, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [toId, div(c.division) || '', c.max_points, c.roster_size, c.per_player, c.updated_by]
      )).rowCount;
    }
    for (const r of (await client.query('SELECT * FROM league_rules WHERE season_id = $1', [fromId])).rows) {
      out.rules += (await client.query(
        `INSERT INTO league_rules (season_id, division, max_rating, top_rating, max_top, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [toId, div(r.division) || '', r.max_rating, r.top_rating, r.max_top, r.updated_by]
      )).rowCount;
    }
    out.exceptions = (await client.query(
      `INSERT INTO team_exceptions (team_id, player_id, reason, created_by, created_at)
       SELECT nt.id, e.player_id, e.reason, e.created_by, e.created_at
         FROM team_exceptions e JOIN teams ot ON ot.id = e.team_id AND ot.season_id = $1
         JOIN teams nt ON nt.season_id = $2 AND lower(nt.name) = lower(ot.name)
       ON CONFLICT DO NOTHING`,
      [fromId, toId]
    )).rowCount;
  }
  // Open appeals and rating requests follow the roster into the new season.
  const carried = await carryOpenReviews(client, fromId, toId);
  out.appeals = carried.appeals;
  out.requests = carried.requests;
  if (moveCaptains) {
    out.captains = (await client.query(
      `UPDATE users u SET captain_team_id = nt.id
         FROM teams ot JOIN teams nt ON nt.season_id = $2 AND lower(nt.name) = lower(ot.name)
        WHERE u.captain_team_id = ot.id AND ot.season_id = $1`,
      [fromId, toId]
    )).rowCount;
  }
  return out;
}

const portOptions = (body) => ({
  carryRatings: body.carry_ratings === 'on',
  copyRules: body.copy_rules === 'on',
  moveCaptains: body.move_captains === 'on',
});

function portSummary(r) {
  const parts = [`${r.players} player${r.players === 1 ? '' : 's'}`, `${r.teams} team${r.teams === 1 ? '' : 's'}`];
  if (r.carried) parts.push(`${r.carried} rating${r.carried === 1 ? '' : 's'} carried over`);
  if (r.rules) parts.push(`${r.rules} league cap${r.rules === 1 ? '' : 's'} and rule${r.rules === 1 ? '' : 's'}`);
  if (r.exceptions) parts.push(`${r.exceptions} exception${r.exceptions === 1 ? '' : 's'}`);
  if (r.captains) parts.push(`${r.captains} captain${r.captains === 1 ? '' : 's'} moved`);
  const moved = carriedText(r);
  if (moved) parts.push(`${moved} carried over`);
  return parts.join(', ');
}

// "2 open appeals and 1 rating request", or '' when none moved.
function carriedText({ appeals = 0, requests = 0 } = {}) {
  const parts = [];
  if (appeals) parts.push(`${appeals} open appeal${appeals === 1 ? '' : 's'}`);
  if (requests) parts.push(`${requests} rating request${requests === 1 ? '' : 's'}`);
  return parts.join(' and ');
}

// ---------- Seasons ----------

router.get('/seasons', async (req, res) => {
  const seasons = await db.many(
    `SELECT s.*,
            (SELECT count(*) FROM teams t WHERE t.season_id = s.id)::int AS team_count,
            (SELECT count(*) FROM season_players sp WHERE sp.season_id = s.id)::int AS player_count,
            (SELECT count(*) FROM ratings r WHERE r.season_id = s.id)::int AS rating_count
       FROM seasons s ORDER BY coalesce(s.start_date, s.created_at::date) DESC, s.id DESC`
  );
  res.render('admin/seasons', { title: 'Seasons', seasonsList: seasons });
});

router.post('/seasons', async (req, res) => {
  const s = seasonFromBody(req.body);
  if (!s.name) {
    req.flash('error', 'Season name is required.');
    return res.redirect('/admin/seasons');
  }
  if (await nameTaken(s.name)) {
    req.flash('error', `A season named "${s.name}" already exists.`);
    return res.redirect('/admin/seasons');
  }
  const copyFrom = Number(req.body.copy_from) || 0;
  const source = copyFrom ? await db.one('SELECT id, name FROM seasons WHERE id = $1', [copyFrom]) : null;
  const opts = portOptions(req.body);
  const finals = source && opts.carryRatings ? await finalRatings(source.id) : null;
  const created = await db.tx(async (c) => {
    const { rows } = await c.query(
      'INSERT INTO seasons (name, start_date, end_date, ratings_open) VALUES ($1, $2, $3, $4) RETURNING *',
      [s.name, s.start_date, s.end_date, s.ratings_open]
    );
    const season = rows[0];
    if (req.body.make_current === 'on') await makeCurrent(c, season.id);
    season.ported = source ? await portSeason(c, source.id, season.id, { ...opts, finals }) : null;
    if (source && req.body.archive_source === 'on') await archive(c, source.id, req.user.id);
    await audit(req.user.id, 'season_created', 'season', season.id, { name: s.name, copied_from: source ? source.id : null, ...(season.ported || {}), archived_source: Boolean(source && req.body.archive_source === 'on') }, c);
    return season;
  });
  req.session.seasonId = created.id;
  req.flash('success', `Season "${created.name}" created${created.ported ? ` from ${source.name}: ${portSummary(created.ported)}` : ''}${source && req.body.archive_source === 'on' ? `. ${source.name} is archived` : ''}. You're now viewing it.`);
  res.redirect(`/admin/seasons/${created.id}`);
});

// Port another season's roster into this one (e.g. a season that was created empty).
router.post('/seasons/:id/port', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  const source = await db.one('SELECT id, name FROM seasons WHERE id = $1 AND id <> $2', [Number(req.body.copy_from) || 0, season.id]);
  if (!source) {
    req.flash('error', 'Choose a season to bring the roster in from.');
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  if (season.archived_at) {
    req.flash('error', `${season.name} is archived. Unarchive it first.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  const opts = portOptions(req.body);
  const finals = opts.carryRatings ? await finalRatings(source.id) : null;
  const result = await db.tx(async (c) => {
    const r = await portSeason(c, source.id, season.id, { ...opts, finals });
    await audit(req.user.id, 'season_roster_ported', 'season', season.id, { from: source.id, from_name: source.name, ...r }, c);
    return r;
  });
  req.flash('success', `Brought in from ${source.name}: ${portSummary(result)}.`);
  res.redirect(`/admin/seasons/${season.id}`);
});

// ---------- Compare two seasons' rosters ----------

// Each player on a season's roster with their teams that season.
async function seasonRosterMap(seasonId) {
  const rows = await db.many(
    `SELECT p.id, p.first_name, p.last_name, p.active, p.added_by, p.added_note,
            coalesce((SELECT json_agg(json_build_object('team', t.name, 'division', t.division, 'jersey', tr.jersey_number, 'sub', tr.is_sub) ORDER BY tr.is_sub, t.name)
                        FROM team_rosters tr JOIN teams t ON t.id = tr.team_id WHERE tr.season_player_id = sp.id), '[]'::json) AS teams
       FROM season_players sp JOIN players p ON p.id = sp.player_id
      WHERE sp.season_id = $1`,
    [seasonId]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

const teamKey = (teams) => teams.map((t) => `${t.team.toLowerCase()}${t.sub ? ':sub' : ''}`).sort().join('|');
const byName = (a, b) => a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name);

// Why a player on the older roster isn't on the newer one.
function missingReason(p) {
  if (p.added_by) return 'Added by a rater (placeholder, not brought over)';
  if (!p.active) return 'Inactive (not brought over)';
  if (!p.teams.length) return 'No team last season';
  return 'Not on the new roster';
}

router.get('/seasons/compare', async (req, res) => {
  const seasons = await db.many('SELECT id, name, archived_at, is_current FROM seasons ORDER BY coalesce(start_date, created_at::date) DESC, id DESC');
  const pick = (v, fallback) => seasons.find((x) => x.id === (Number(v) || 0)) || fallback;
  const to = pick(req.query.to, seasons.find((x) => x.is_current) || seasons[0]);
  const from = pick(req.query.from, seasons.find((x) => to && x.id !== to.id && x.archived_at) || seasons.find((x) => to && x.id !== to.id));
  let diff = null;
  if (from && to && from.id !== to.id) {
    const [a, b] = await Promise.all([seasonRosterMap(from.id), seasonRosterMap(to.id)]);
    const toTeams = new Set((await db.many('SELECT lower(name) AS n FROM teams WHERE season_id = $1', [to.id])).map((t) => t.n));
    const onlyFrom = [...a.values()].filter((p) => !b.has(p.id)).sort(byName).map((p) => ({
      ...p,
      reason: missingReason(p),
      canAdd: p.teams.some((t) => toTeams.has(t.team.toLowerCase())),
    }));
    const onlyTo = [...b.values()].filter((p) => !a.has(p.id)).sort(byName);
    const moved = [...b.values()].filter((p) => a.has(p.id) && teamKey(p.teams) !== teamKey(a.get(p.id).teams)).sort(byName)
      .map((p) => ({ ...p, before: a.get(p.id).teams }));
    diff = { onlyFrom, onlyTo, moved, fromCount: a.size, toCount: b.size, same: [...b.keys()].filter((k) => a.has(k)).length };
  }
  res.render('admin/season-compare', { title: 'Compare rosters', allSeasons: seasons, from, to, diff });
});

// Add players from the older season to the newer one, on the team with the same name.
router.post('/seasons/compare/add', async (req, res) => {
  const from = await db.one('SELECT * FROM seasons WHERE id = $1', [Number(req.body.from) || 0]);
  const to = await db.one('SELECT * FROM seasons WHERE id = $1', [Number(req.body.to) || 0]);
  if (!from || !to || from.id === to.id) return res.redirect('/admin/seasons/compare');
  const back = `/admin/seasons/compare?from=${from.id}&to=${to.id}`;
  if (to.archived_at) {
    req.flash('error', `${to.name} is archived. Unarchive it first.`);
    return res.redirect(back);
  }
  const ids = [].concat(req.body.player_ids || []).map(Number).filter(Boolean).slice(0, 500);
  if (!ids.length) {
    req.flash('error', 'Tick the players to add.');
    return res.redirect(back);
  }
  const added = await db.tx(async (c) => {
    const { rows: spots } = await c.query(
      `SELECT sp.player_id, tr.jersey_number, tr.position, tr.is_sub, nt.id AS new_team_id
         FROM season_players sp
         JOIN team_rosters tr ON tr.season_player_id = sp.id
         JOIN teams ot ON ot.id = tr.team_id
         JOIN teams nt ON nt.season_id = $2 AND lower(nt.name) = lower(ot.name)
        WHERE sp.season_id = $1 AND sp.player_id = ANY($3::int[])`,
      [from.id, to.id, ids]
    );
    const done = new Set();
    for (const s of spots) {
      const spId = await roster.ensureSeasonPlayer(c, to.id, s.player_id, 'copy');
      await roster.upsertMembership(c, spId, { team_id: s.new_team_id, jersey_number: s.jersey_number, position: s.position, is_sub: s.is_sub, source: 'copy' });
      done.add(s.player_id);
    }
    await audit(req.user.id, 'season_players_added_from_compare', 'season', to.id, { from: from.id, players: [...done] }, c);
    return done.size;
  });
  const skipped = ids.length - added;
  req.flash(added ? 'success' : 'error', `${added} player${added === 1 ? '' : 's'} added to ${to.name}${skipped ? `; ${skipped} skipped (their team isn't in ${to.name})` : ''}. Their ratings carry over.`);
  res.redirect(back);
});

// ---------- League names: old → today's ----------

// The renames converting a season's old league names would make: [{ from, to, teams }].
async function divisionRenames(seasonId) {
  const rows = await db.many('SELECT division, count(*)::int AS teams FROM teams WHERE season_id = $1 AND division IS NOT NULL GROUP BY division ORDER BY division', [seasonId]);
  return rows.map((r) => ({ from: r.division, to: levels.currentDivisionName(r.division), teams: r.teams })).filter((r) => r.to !== r.from);
}

const MARK = '~renaming~';

// Rename every old league name in a season to today's (teams, caps and rules), and read the season's
// names as today's from now on.
router.post('/seasons/:id/division-names', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  if (season.archived_at) {
    req.flash('error', `${season.name} is archived. Unarchive it first.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  if (season.division_names === 'current') {
    req.flash('info', `${season.name} already uses today's league names.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  const renames = await divisionRenames(season.id);
  await db.tx(async (c) => {
    const map = new Map(renames.map((r) => [r.from, r.to]));
    // Two steps, so D3 → D2 and D2 → D1 don't run into each other.
    for (const [from, to] of map) {
      await c.query('UPDATE teams SET division = $3, updated_at = now() WHERE season_id = $1 AND division = $2', [season.id, from, `${MARK}${to}`]);
    }
    await c.query('UPDATE teams SET division = substr(division, $2 + 1) WHERE season_id = $1 AND left(division, $2) = $3', [season.id, MARK.length, MARK]);
    // Caps and rules are keyed by league name: move them in two steps so D3 → D2 and D2 → D1 don't collide.
    for (const table of ['league_caps', 'league_rules']) {
      for (const [from, to] of map) {
        await c.query(`UPDATE ${table} SET division = $3 WHERE season_id = $1 AND division = $2`, [season.id, from, `${MARK}${to}`]);
      }
      // A renamed league wins over a row already under the new name.
      await c.query(`DELETE FROM ${table} t WHERE season_id = $1 AND left(division, $2) <> $3 AND EXISTS (SELECT 1 FROM ${table} x WHERE x.season_id = t.season_id AND x.division = $3 || t.division)`, [season.id, MARK.length, MARK]);
      await c.query(`UPDATE ${table} SET division = substr(division, $2 + 1) WHERE season_id = $1 AND left(division, $2) = $3`, [season.id, MARK.length, MARK]);
    }
    await c.query(`UPDATE seasons SET division_names = 'current', updated_at = now() WHERE id = $1`, [season.id]);
    await audit(req.user.id, 'league_names_converted', 'season', season.id, { renames }, c);
  });
  req.flash('success', renames.length
    ? `League names updated in ${season.name}: ${renames.map((r) => `${r.from} → ${r.to} (${r.teams} team${r.teams === 1 ? '' : 's'})`).join(', ')}. Caps and rules moved with them.`
    : `${season.name} now reads its league names as today's names.`);
  res.redirect(`/admin/seasons/${season.id}`);
});

// ---------- Archive ----------

async function archive(client, seasonId, userId) {
  await client.query('UPDATE seasons SET archived_at = now(), archived_by = $2, ratings_open = false, updated_at = now() WHERE id = $1 AND archived_at IS NULL', [seasonId, userId]);
  // Its open appeals and rating requests move to the current season, so they can still be decided.
  const { rows } = await client.query('SELECT id FROM seasons WHERE is_current AND id <> $1', [seasonId]);
  return rows.length ? carryOpenReviews(client, seasonId, rows[0].id) : { appeals: 0, requests: 0 };
}

// Archived seasons are read-only and left out of the everyday season picker. Their ratings stay, and
// they're still on each player's history and under Admin → Seasons.
router.post('/seasons/:id/archive', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  if (req.body.action === 'unarchive') {
    await db.query('UPDATE seasons SET archived_at = NULL, archived_by = NULL, updated_at = now() WHERE id = $1', [season.id]);
    await audit(req.user.id, 'season_unarchived', 'season', season.id, { name: season.name });
    req.flash('success', `${season.name} is unarchived and can be changed again. Ratings stay closed until you open them.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  if (season.is_current) {
    req.flash('error', `${season.name} is the current season. Make another season current before archiving it.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  const moved = await db.tx((c) => archive(c, season.id, req.user.id));
  await audit(req.user.id, 'season_archived', 'season', season.id, { name: season.name, ...moved });
  if (req.session.seasonId === season.id) delete req.session.seasonId;
  const movedText = carriedText(moved);
  req.flash('success', `${season.name} is archived: read-only, with its ratings kept. It's still listed here and on each player's history.${movedText ? ` ${movedText} moved to the current season.` : ''}`);
  res.redirect('/admin/seasons');
});

router.get('/seasons/:id', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  const teams = await roster.seasonTeams(season.id);
  const unassigned = (
    await db.one(
      `SELECT count(*)::int AS n FROM season_players sp
        WHERE sp.season_id = $1 AND NOT EXISTS (SELECT 1 FROM team_rosters tr WHERE tr.season_player_id = sp.id AND tr.team_id IS NOT NULL)`,
      [season.id]
    )
  ).n;
  const ratingCount = (await db.one('SELECT count(*)::int AS n FROM ratings WHERE season_id = $1', [season.id])).n;
  const otherSeasons = await db.many('SELECT id, name, archived_at FROM seasons WHERE id <> $1 ORDER BY coalesce(start_date, created_at::date) DESC, id DESC', [season.id]);
  const archivedByName = season.archived_by ? ((await db.one('SELECT name FROM users WHERE id = $1', [season.archived_by])) || {}).name : null;
  const renames = season.division_names === 'former' ? await divisionRenames(season.id) : [];
  const notOnRoster = await roster.notOnRoster(season.id);
  res.render('admin/season', { title: season.name, editSeason: season, teams, unassigned, ratingCount, otherSeasons, archivedByName, renames, notOnRoster });
});

// Carried-over players the imported roster doesn't list: keep them, or take them off the team (a person
// left with no team stays in the season, unrostered). Ratings are never touched.
router.post('/seasons/:id/not-on-roster', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  const ids = [].concat(req.body.spots || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const flagged = new Map((await roster.notOnRoster(season.id)).map((r) => [r.id, r]));
  const picked = ids.filter((i) => flagged.has(i));
  if (!picked.length) {
    req.flash('error', 'Select at least one player.');
    return res.redirect(`/admin/seasons/${season.id}#not-on-roster`);
  }
  const remove = req.body.action === 'remove';
  await db.tx(async (c) => {
    if (remove) {
      const { rows } = await c.query('DELETE FROM team_rosters WHERE id = ANY($1::int[]) RETURNING season_player_id', [picked]);
      for (const spId of new Set(rows.map((r) => r.season_player_id))) await roster.upsertMembership(c, spId, { team_id: null, source: 'manual' });
    } else {
      await c.query(`UPDATE team_rosters SET source = 'kept', updated_at = now() WHERE id = ANY($1::int[])`, [picked]);
    }
    await audit(req.user.id, remove ? 'carried_spots_removed' : 'carried_spots_kept', 'season', season.id, {
      spots: picked.map((i) => ({ player_id: flagged.get(i).player_id, team: flagged.get(i).team })),
    }, c);
  });
  req.flash('success', `${picked.length} player${picked.length === 1 ? '' : 's'} ${remove ? 'taken off their team (ratings kept)' : 'kept on their team'}.`);
  res.redirect(`/admin/seasons/${season.id}#not-on-roster`);
});

router.post('/seasons/:id', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  const s = seasonFromBody(req.body);
  if (!s.name || (await nameTaken(s.name, season.id))) {
    req.flash('error', s.name ? `A season named "${s.name}" already exists.` : 'Season name is required.');
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  await db.query('UPDATE seasons SET name = $1, start_date = $2, end_date = $3, ratings_open = $4, updated_at = now() WHERE id = $5', [
    s.name, s.start_date, s.end_date, s.ratings_open && !season.archived_at, season.id,
  ]);
  await audit(req.user.id, 'season_updated', 'season', season.id, { name: s.name, ratings_open: s.ratings_open });
  req.flash('success', 'Season saved.');
  res.redirect(`/admin/seasons/${season.id}`);
});

router.post('/seasons/:id/current', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (season && season.archived_at) {
    req.flash('error', `${season.name} is archived. Unarchive it before making it current.`);
  } else if (season) {
    await db.tx((c) => makeCurrent(c, season.id));
    await audit(req.user.id, 'season_made_current', 'season', season.id);
    req.flash('success', `"${season.name}" is now the current season. Everyone sees it by default.`);
  }
  res.redirect('/admin/seasons');
});

router.post('/seasons/:id/delete', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [id(req)]);
  if (!season) return res.redirect('/admin/seasons');
  const ratings = (await db.one('SELECT count(*)::int AS n FROM ratings WHERE season_id = $1', [season.id])).n;
  if (ratings) {
    req.flash('error', `"${season.name}" has ${ratings} ratings and can't be deleted. Close ratings for it instead.`);
    return res.redirect(`/admin/seasons/${season.id}`);
  }
  await db.query('DELETE FROM seasons WHERE id = $1', [season.id]);
  await audit(req.user.id, 'season_deleted', 'season', season.id, { name: season.name });
  if (req.session.seasonId === season.id) delete req.session.seasonId;
  req.flash('success', `Season "${season.name}" deleted.`);
  res.redirect('/admin/seasons');
});

// ---------- Teams ----------

const cleanTeamName = (v) => String(v || '').replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
const cleanLeague = (v) => cleanTeamName(v) || null;

// Where to go after a team change: a same-site path from the form, else the fallback.
function teamBack(req, fallback) {
  const b = String(req.body.back || '');
  return b.startsWith('/') && !b.startsWith('//') && !/[\\\s<>"]/.test(b) ? b : fallback;
}

// Add a team to a season (the season being viewed unless the form names one).
router.post('/teams', async (req, res) => {
  const season = await db.one('SELECT * FROM seasons WHERE id = $1', [Number(req.body.season_id) || (req.season && req.season.id) || 0]);
  if (!season) return res.redirect('/admin/seasons');
  const back = teamBack(req, `/admin/seasons/${season.id}`);
  if (season.archived_at) {
    req.flash('error', `${season.name} is archived, so teams can't be added.`);
    return res.redirect(back);
  }
  const name = cleanTeamName(req.body.name);
  const division = cleanLeague(req.body.division);
  if (!name) {
    req.flash('error', 'Team name is required.');
    return res.redirect(back);
  }
  if (await db.one('SELECT 1 FROM teams WHERE season_id = $1 AND lower(name) = lower($2)', [season.id, name])) {
    req.flash('error', `${season.name} already has a team named "${name}".`);
    return res.redirect(back);
  }
  const team = await db.one('INSERT INTO teams (season_id, name, division) VALUES ($1, $2, $3) RETURNING *', [season.id, name, division]);
  await audit(req.user.id, 'team_created', 'team', team.id, { name, division, season_id: season.id });
  req.flash('success', `Team "${name}" added${division ? ` to ${division}` : ''}. Add players from its page.`);
  res.redirect(req.body.back ? back : `/teams/${team.id}`);
});

// Rename a team or move it to another league (division). Its players, captain and exceptions go with it;
// the new league's cap and rules apply from now on.
router.post('/teams/:id', async (req, res) => {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [id(req)]);
  if (!team) return res.redirect('/admin/seasons');
  const back = teamBack(req, `/admin/seasons/${team.season_id}`);
  const name = cleanTeamName(req.body.name);
  const division = cleanLeague(req.body.division);
  const clash = name && (await db.one('SELECT 1 FROM teams WHERE season_id = $1 AND lower(name) = lower($2) AND id <> $3', [team.season_id, name, team.id]));
  if (!name || clash) {
    req.flash('error', name ? `This season already has a team named "${name}".` : 'Team name is required.');
    return res.redirect(back);
  }
  await db.query('UPDATE teams SET name = $1, division = $2, updated_at = now() WHERE id = $3', [name, division, team.id]);
  if (name !== team.name) await require('../lib/registrations').rememberRename(db, team, name, req.user.id);
  const moved = (team.division || null) !== division;
  await audit(req.user.id, moved ? 'team_moved' : 'team_updated', 'team', team.id, { name, division, from_division: team.division || null, from_name: team.name });
  req.flash('success', moved ? `${name} moved from ${team.division || 'No league'} to ${division || 'No league'}. Its players came with it.` : `Team "${name}" saved.`);
  res.redirect(back);
});

// Delete a team but keep its players: each stays on the season roster (with their ratings). A player whose
// only team this was keeps their number and position with no team; a player on other teams just loses
// this spot.
router.post('/teams/:id/delete', async (req, res) => {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [id(req)]);
  if (!team) return res.redirect('/admin/seasons');
  const kept = await db.tx(async (c) => {
    const { rowCount } = await c.query(
      `UPDATE team_rosters tr SET team_id = NULL, is_sub = false, updated_at = now()
        WHERE tr.team_id = $1
          AND NOT EXISTS (SELECT 1 FROM team_rosters x WHERE x.season_player_id = tr.season_player_id AND x.id <> tr.id AND (x.team_id IS NULL OR x.team_id <> $1))`,
      [team.id]
    );
    const { rows } = await c.query(`SELECT count(*)::int AS n FROM team_rosters WHERE team_id = $1`, [team.id]);
    await c.query('DELETE FROM teams WHERE id = $1', [team.id]);
    await audit(req.user.id, 'team_deleted', 'team', team.id, { name: team.name, division: team.division, season_id: team.season_id, players_without_team: rowCount, players_on_other_teams: rows[0].n }, c);
    return rowCount + rows[0].n;
  });
  req.flash('success', `Team "${team.name}" deleted. Its ${kept} player${kept === 1 ? '' : 's'} stay on the ${(await db.one('SELECT name FROM seasons WHERE id = $1', [team.season_id])).name} roster with their ratings.`);
  const back = teamBack(req, `/admin/seasons/${team.season_id}`);
  // Never send them back to the deleted team's own page.
  res.redirect(back.startsWith(`/teams/${team.id}`) || back.includes(`team=${team.id}`) ? `/admin/seasons/${team.season_id}` : back);
});

// ---------- SportsEngine browser ----------

function seOff(req, res) {
  if (sportsengine.isConfigured()) return false;
  res.render('admin/sportsengine', { title: 'SportsEngine', step: 'off' });
  return true;
}

// Step 1: pick a SportsEngine season (or browse all teams if the API has no seasons).
router.get('/sportsengine', async (req, res) => {
  if (seOff(req, res)) return;
  let result = null;
  let error = null;
  try {
    result = await sportsengine.listSeasons();
  } catch (err) {
    error = err.message;
  }
  const linked = new Map((await db.many(`SELECT id, name, external_id FROM seasons WHERE external_id LIKE 'se:%'`)).map((s) => [s.external_id.slice(3), s]));
  res.render('admin/sportsengine', { title: 'SportsEngine', step: 'seasons', result, error, linked });
});

// Step 2: pick teams within that season, and the local season to import into.
router.get('/sportsengine/teams', async (req, res) => {
  if (seOff(req, res)) return;
  const seSeason = {
    id: String(req.query.season || '').slice(0, 100) || null,
    name: String(req.query.name || '').slice(0, 100) || null,
    start_date: parseDate(req.query.start),
    end_date: parseDate(req.query.end),
  };
  let result = null;
  let error = null;
  try {
    result = await sportsengine.listTeams(seSeason.id);
  } catch (err) {
    error = err.message;
  }
  const localSeasons = await roster.listSeasons();
  const linked = seSeason.id ? localSeasons.find((s) => s.external_id === `se:${seSeason.id}`) : null;
  const imported = new Set(
    (await db.many(`SELECT external_id FROM teams WHERE external_id LIKE 'se:%'${linked ? ' AND season_id = $1' : ' AND false'}`, linked ? [linked.id] : [])).map(
      (t) => t.external_id.slice(3)
    )
  );
  // When SportsEngine can't say which season a team is in, narrow the list by created date and status.
  // First visit defaults to teams created up to ~4 months before the season starts, and active teams.
  let filters = null;
  if (result && result.filter === 'none' && result.teams.some((t) => t.created || t.status)) {
    const applied = req.query.applied === '1';
    const statuses = [...new Set(result.teams.map((t) => t.status).filter(Boolean))].sort();
    let since = parseDate(req.query.created_since);
    if (!applied && !since && seSeason.start_date) {
      const d = new Date(`${seSeason.start_date}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() - 4);
      since = d.toISOString().slice(0, 10);
    }
    let status = statuses.includes(req.query.status) ? req.query.status : null;
    if (!applied && !status) status = statuses.find((s) => /^active$/i.test(s)) || null;
    const total = result.teams.length;
    const hasCreated = result.teams.some((t) => t.created);
    result.teams = result.teams.filter(
      (t) => (!since || !t.created || String(t.created).slice(0, 10) >= since) && (!status || t.status === status)
    );
    filters = { since, status, statuses, total, hasCreated };
  }
  res.render('admin/sportsengine', { title: 'SportsEngine', step: 'teams', seSeason, result, error, localSeasons, linked, imported, filters });
});

// Step 3: import the selected teams' rosters into a local season.
router.post('/sportsengine/import', async (req, res) => {
  if (seOff(req, res)) return;
  const teamIds = [].concat(req.body.team_ids || []).map(String).filter(Boolean);
  const seSeasonId = String(req.body.se_season_id || '') || null;
  if (!teamIds.length) {
    req.flash('error', 'Select at least one team to import.');
    return res.redirect(`/admin/sportsengine/teams?${new URLSearchParams({ season: seSeasonId || '', name: req.body.se_season_name || '' })}`);
  }

  // Resolve (or create) the local season.
  let season;
  if (req.body.target === 'new') {
    const name = String(req.body.new_season_name || '').trim().slice(0, 100);
    if (!name || (await nameTaken(name))) {
      req.flash('error', name ? `A season named "${name}" already exists. Pick it from the list instead.` : 'Enter a name for the new season.');
      return res.redirect(back(req, '/admin/sportsengine'));
    }
    const externalId = seSeasonId ? `se:${seSeasonId}` : null;
    const clash = externalId && (await db.one('SELECT id FROM seasons WHERE external_id = $1', [externalId]));
    season = await db.one('INSERT INTO seasons (name, start_date, end_date, external_id) VALUES ($1, $2, $3, $4) RETURNING *', [
      name,
      parseDate(req.body.se_start_date),
      parseDate(req.body.se_end_date),
      clash ? null : externalId,
    ]);
    if (req.body.make_current === 'on') await db.tx((c) => makeCurrent(c, season.id));
    await audit(req.user.id, 'season_created', 'season', season.id, { name, source: 'sportsengine', se_season_id: seSeasonId });
  } else {
    season = await db.one('SELECT * FROM seasons WHERE id = $1', [Number(req.body.target) || 0]);
    if (!season) {
      req.flash('error', 'Choose a season to import into.');
      return res.redirect(back(req, '/admin/sportsengine'));
    }
    if (seSeasonId && !season.external_id) {
      await db.query(`UPDATE seasons SET external_id = $1 WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM seasons WHERE external_id = $1)`, [
        `se:${seSeasonId}`,
        season.id,
      ]);
    }
  }

  try {
    const [players, { teams }] = await Promise.all([
      sportsengine.fetchRoster({ teamIds, seasonId: seSeasonId }),
      sportsengine.listTeams(seSeasonId),
    ]);
    const selectedTeams = teams.filter((t) => teamIds.includes(t.id));
    const result = await db.tx(async (c) => {
      // Create every selected team, even ones with no players yet.
      const oldNames = require('../lib/levels').usesOldDivisionNames(teams.map((t) => t.division));
      for (const t of selectedTeams) await roster.findOrCreateTeam(c, season.id, { name: t.name, division: t.division, external_id: `se:${t.id}`, oldNames });
      return upsertPlayers(players, 'sportsengine', season.id, c, { oldNames });
    });
    await audit(req.user.id, 'sportsengine_import', 'season', season.id, {
      se_season_id: seSeasonId,
      teams: selectedTeams.map((t) => t.name),
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
    });
    req.session.seasonId = season.id;
    res.render('admin/sportsengine', { title: 'SportsEngine', step: 'done', importResult: result, importSeason: season, teamCount: selectedTeams.length });
  } catch (err) {
    console.error(err);
    req.flash('error', `${err.message} — try SportsEngine diagnostics for details.`);
    res.redirect('/admin/sportsengine');
  }
});

// Dry run: shows what the API returns and which players would be imported, without saving anything.
router.get('/sportsengine/diagnostics', (req, res) => {
  res.render('admin/sportsengine-diagnostics', { title: 'SportsEngine diagnostics', seConfigured: sportsengine.isConfigured(), report: null });
});

router.post('/sportsengine/diagnostics', async (req, res) => {
  const diagnostics = {};
  let players = [];
  let error = null;
  sportsengine.resetCache();
  try {
    players = await sportsengine.fetchRoster({ diagnostics });
  } catch (err) {
    error = err.message;
  }
  // How teams link to seasons, checked against the current SportsEngine season.
  try {
    const seasonsLog = {};
    const { seasons, currentId } = await sportsengine.listSeasons(seasonsLog);
    const current = seasons.find((s) => s.id === currentId) || null;
    diagnostics.seasons = { query: seasonsLog.seasonsQuery, source: seasonsLog.seasonsSource, count: seasons.length, current: current && current.name };
    if (current) {
      const { teams, filter } = await sportsengine.listTeams(current.id);
      diagnostics.seasons.filter = filter;
      diagnostics.seasons.currentTeams = teams.length;
    }
  } catch (err) {
    diagnostics.seasons = { error: err.message };
  }
  const sample = diagnostics.sample === undefined ? null : JSON.stringify(diagnostics.sample, null, 2);
  res.render('admin/sportsengine-diagnostics', {
    title: 'SportsEngine diagnostics',
    seConfigured: sportsengine.isConfigured(),
    report: {
      error,
      diagnostics,
      players: players.slice(0, 25),
      total: players.length,
      sample: sample && sample.length > 20000 ? `${sample.slice(0, 20000)}\n… (truncated)` : sample,
    },
  });
});

module.exports = router;
