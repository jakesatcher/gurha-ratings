'use strict';

const express = require('express');
const multer = require('multer');

const db = require('../db');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const sportsengine = require('../lib/sportsengine');
const TS = require('../lib/teamscore');
const levels = require('../lib/levels');
const { requireAdmin } = require('../middleware/auth');
const { verifyCsrf } = require('../middleware/security');
const { audit } = require('../lib/audit');
const { parseUpload, upsertPlayers, previewPlayers, normalizePosition, parseDate } = require('../lib/players');
const { parseSportsEngineExport } = require('../lib/seExport');
const { isLevel } = require('../lib/levels');
const R = require('../lib/ratings');
const roster = require('../lib/roster');
const { nameKey } = require('../lib/identity');
const { userMatcher } = require('../lib/user-match');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

router.use(requireAdmin);
router.use(require('./admin-seasons'));
router.use(require('./admin-people'));
router.use(require('./admin-email'));
router.use(require('./admin-paper'));
router.use(require('./admin-raters'));
router.use(require('./admin-feedback'));

const id = (req) => Number(req.params.id) || 0;
const { safeBack } = require('../lib/back');

// Most admin pages work on the season selected in the season bar.
function needSeason(req, res) {
  if (req.season) return true;
  req.flash('error', 'Create a season first.');
  res.redirect('/admin/seasons');
  return false;
}

// ---------- Dashboard ----------

router.get('/', async (req, res) => {
  const seasonId = req.season ? req.season.id : 0;
  const stats = await db.one(
    `SELECT
      (SELECT count(*) FROM users WHERE status = 'pending')::int AS pending,
      (SELECT count(*) FROM rating_contests WHERE status = 'open')::int AS contests,
      (SELECT count(*) FROM users WHERE status = 'approved' AND can_login)::int AS users,
      (SELECT count(*) FROM season_players sp JOIN players p ON p.id = sp.player_id WHERE sp.season_id = $1 AND p.active)::int AS players,
      (SELECT count(*) FROM ratings WHERE season_id = $1)::int AS ratings,
      (SELECT count(*) FROM season_players sp JOIN players p ON p.id = sp.player_id
        WHERE sp.season_id = $1 AND p.active AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.player_id = p.id AND r.season_id = $1))::int AS unrated`,
    [seasonId]
  );
  const players = req.season ? await roster.searchRoster(seasonId) : [];
  const summaries = await R.summariesForPlayers(players, seasonId);
  const flagged = players.filter((p) => summaries.get(p.id).needsReview);
  stats.unrated = players.filter((p) => !summaries.get(p.id).rated).length; // carried-over ratings count as rated
  const weights = await db.one('SELECT coalesce(sum(weight), 0)::float AS total FROM categories WHERE active');
  res.render('admin/dashboard', {
    title: 'Admin',
    stats,
    flagged,
    summaries,
    weightTotal: weights.total,
    mailConfigured: mailer.isConfigured(),
    seConfigured: sportsengine.isConfigured(),
  });
});

// ---------- Users ----------

const USER_STATUS_GROUPS = [
  ['pending', 'Waiting for approval'],
  ['unverified', 'Waiting for email confirmation'],
  ['approved', 'Approved'],
  ['rejected', 'Rejected'],
  ['disabled', 'Disabled'],
];

function usersBack(req) {
  const back = String(req.body.back || '');
  return back.startsWith('/admin/users') && !back.startsWith('//') ? back : '/admin/users';
}

router.get('/users', async (req, res) => {
  const all = await db.many(
    `SELECT u.*, a.name AS approved_by_name, (SELECT count(*) FROM ratings r WHERE r.rater_id = u.id)::int AS rating_count,
            ct.name AS captain_team_name, nc.name AS name_checked_by_name
       FROM users u LEFT JOIN users a ON a.id = u.approved_by LEFT JOIN teams ct ON ct.id = u.captain_team_id
       LEFT JOIN users nc ON nc.id = u.name_checked_by
      WHERE u.can_login -- paper raters (no login) are listed under Admin → Paper forms
      ORDER BY lower(u.name), u.id`
  );
  const match = await userMatcher();
  const admins = all.filter((u) => u.role === 'admin' && u.status === 'approved').length;
  for (const u of all) {
    u.match = match(u.name);
    u.flagged = (u.match.status === 'none' || u.match.status === 'incomplete') && !u.name_checked_at;
    u.self = u.id === req.user.id;
    u.lastAdmin = u.role === 'admin' && u.status === 'approved' && admins <= 1;
    u.canDelete = !u.self && !u.lastAdmin && u.rating_count === 0;
  }

  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const filters = { q: str(req.query.q), status: str(req.query.status), role: str(req.query.role), name: str(req.query.name), sort: str(req.query.sort) };
  const words = filters.q.toLowerCase().split(/\s+/).filter(Boolean);
  let users = all.filter((u) => {
    const hay = `${u.name} ${u.email || ''}`.toLowerCase();
    if (words.some((w) => !hay.includes(w))) return false;
    if (filters.status && u.status !== filters.status) return false;
    if (filters.role && u.role !== filters.role) return false;
    if (filters.name === 'flagged' && !u.flagged) return false;
    if (filters.name === 'checked' && !u.name_checked_at) return false;
    if (['match', 'close'].includes(filters.name) && u.match.status !== filters.name) return false;
    return true;
  });
  const time = (d) => (d ? new Date(d).getTime() : 0);
  if (filters.sort === 'newest') users.sort((a, b) => time(b.created_at) - time(a.created_at));
  else if (filters.sort === 'login') users.sort((a, b) => time(b.last_login_at) - time(a.last_login_at));

  const counts = {
    all: all.length,
    pending: all.filter((u) => u.status === 'pending').length,
    approved: all.filter((u) => u.status === 'approved').length,
    flagged: all.filter((u) => u.flagged).length,
    closed: all.filter((u) => u.status === 'rejected' || u.status === 'disabled').length,
  };
  // Without a status filter the list is split into sections by status; flagged accounts are first in each.
  const groups = filters.status
    ? [{ key: filters.status, label: (USER_STATUS_GROUPS.find(([k]) => k === filters.status) || [, filters.status])[1], users }]
    : USER_STATUS_GROUPS.map(([key, label]) => ({ key, label, users: users.filter((u) => u.status === key) })).filter((g) => g.users.length);
  const filtered = Object.values(filters).some(Boolean);
  res.render('admin/users', { title: 'Users', groups, filters, filtered, counts, shown: users.length, back: req.originalUrl });
});

// Accounts are deleted only when they have no ratings (deleting a rater would delete their ratings);
// otherwise disable them.
async function deleteUser(req, target) {
  if (target.id === req.user.id) return 'You cannot delete your own account.';
  if (target.role === 'admin' && target.status === 'approved' && (await adminCount()) <= 1) return 'You cannot delete the last admin.';
  const { n } = await db.one('SELECT count(*)::int AS n FROM ratings WHERE rater_id = $1', [target.id]);
  if (n) return `${target.name} has ${n} rating${n === 1 ? '' : 's'}; disable the account instead so the ratings are kept.`;
  await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId') = $1::text`, [target.id]);
  await db.query('DELETE FROM users WHERE id = $1', [target.id]);
  await audit(req.user.id, 'user_deleted', 'user', target.id, { email: target.email, name: target.name });
  return null;
}

router.post('/users/delete', async (req, res) => {
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(Number.isInteger);
  let deleted = 0;
  const skipped = [];
  for (const uid of ids) {
    const target = await db.one('SELECT * FROM users WHERE id = $1 AND can_login', [uid]);
    if (!target) continue;
    const err = await deleteUser(req, target);
    if (err) skipped.push(err);
    else deleted++;
  }
  if (deleted) req.flash('success', `${deleted} account${deleted === 1 ? '' : 's'} deleted.`);
  if (skipped.length) req.flash('error', skipped.join(' '));
  if (!deleted && !skipped.length) req.flash('error', 'Tick the accounts to delete first.');
  res.redirect(usersBack(req));
});

router.post('/users/:id/delete', async (req, res) => {
  const target = await db.one('SELECT * FROM users WHERE id = $1 AND can_login', [id(req)]);
  if (!target) return res.redirect('/admin/users');
  const err = await deleteUser(req, target);
  req.flash(err ? 'error' : 'success', err || `${target.name}'s account deleted.`);
  res.redirect(usersBack(req));
});

router.post('/users/:id/name-check', async (req, res) => {
  const target = await db.one('SELECT * FROM users WHERE id = $1', [id(req)]);
  if (!target) return res.redirect('/admin/users');
  const undo = req.body.action === 'undo';
  await db.query('UPDATE users SET name_checked_at = $1, name_checked_by = $2, updated_at = now() WHERE id = $3', [
    undo ? null : new Date(),
    undo ? null : req.user.id,
    target.id,
  ]);
  await audit(req.user.id, undo ? 'user_name_check_cleared' : 'user_name_checked', 'user', target.id, { name: target.name });
  req.flash('success', undo ? `${target.name} is flagged again if their name doesn't match a player.` : `${target.name} marked as checked; they won't be flagged.`);
  res.redirect(usersBack(req));
});

async function adminCount() {
  return (await db.one(`SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND status = 'approved'`)).n;
}

router.post('/users/:id/:action', async (req, res) => {
  const target = await db.one('SELECT * FROM users WHERE id = $1', [id(req)]);
  if (!target) return res.redirect('/admin/users');
  const { action } = req.params;
  const self = target.id === req.user.id;
  const isLastAdmin = target.role === 'admin' && target.status === 'approved' && (await adminCount()) <= 1;

  switch (action) {
    case 'approve':
    case 'approve-rater':
    case 'approve-player': {
      // Approving an admin keeps them an admin; otherwise use the chosen (or requested) role.
      const role = target.role === 'admin' ? 'admin' : action === 'approve-player' ? 'player' : action === 'approve-rater' ? 'rater' : target.role;
      await db.query(`UPDATE users SET status = 'approved', role = $1, requested_role = NULL, approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $3`, [
        role,
        req.user.id,
        target.id,
      ]);
      mailer.sendQuietly({ to: target.email, userId: target.id, ...emails.accessApproved({ name: target.name, role }) });
      if (role === 'player') await require('../lib/captain-marks').grantPendingCaptain(target.id).catch(() => null);
      req.flash('success', `${target.name} approved as ${{ admin: 'an admin', rater: 'a rater', player: 'a player', captain: 'a captain' }[role]}.`);
      break;
    }
    case 'reject':
      if (self) break;
      await db.query(`UPDATE users SET status = 'rejected', updated_at = now() WHERE id = $1`, [target.id]);
      if (req.body.notify !== 'no') mailer.sendQuietly({ to: target.email, userId: target.id, ...emails.accessRejected({ name: target.name }) });
      req.flash('success', `${target.name}'s request rejected.`);
      break;
    case 'disable':
      if (self || isLastAdmin) {
        req.flash('error', 'You cannot disable yourself or the last admin.');
        break;
      }
      await db.query(`UPDATE users SET status = 'disabled', updated_at = now() WHERE id = $1`, [target.id]);
      await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId') = $1::text`, [target.id]);
      req.flash('success', `${target.name} disabled.`);
      break;
    case 'enable':
      await db.query(`UPDATE users SET status = 'approved', updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} re-enabled.`);
      break;
    case 'make-admin':
      await db.query(`UPDATE users SET role = 'admin', captain_team_id = NULL, requested_role = NULL, updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now an admin.`);
      break;
    case 'make-rater':
      if (self || isLastAdmin) {
        req.flash('error', 'You cannot remove your own admin role or the last admin.');
        break;
      }
      await db.query(`UPDATE users SET role = 'rater', captain_team_id = NULL, requested_role = NULL, updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now a rater.`);
      break;
    case 'make-player':
      if (self || isLastAdmin) {
        req.flash('error', 'You cannot remove your own admin role or the last admin.');
        break;
      }
      await db.query(`UPDATE users SET role = 'player', captain_team_id = NULL, updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now a player (read only).`);
      break;
    case 'reset-mfa':
      await db.query(`UPDATE users SET mfa_method = NULL, totp_secret_enc = NULL, updated_at = now() WHERE id = $1`, [target.id]);
      mailer.sendQuietly({
        to: target.email,
        userId: target.id,
        ...emails.securityNotice({ name: target.name, what: "An admin reset your two-step verification; you'll set it up again at your next sign-in" }),
      });
      await db.query(`DELETE FROM user_sessions WHERE (sess ->> 'userId') = $1::text`, [target.id]);
      req.flash('success', `${target.name} will set up two-step verification again at next sign-in.`);
      break;
    default:
      return res.redirect('/admin/users');
  }
  await audit(req.user.id, `user_${action.replace('-', '_')}`, 'user', target.id, { email: target.email });
  res.redirect(usersBack(req));
});

// ---------- Players ----------

router.get('/players', async (req, res) => {
  if (!needSeason(req, res)) return;
  const q = String(req.query.q || '').trim().slice(0, 100);
  const view = req.query.view === 'all' ? 'all' : 'season';
  let players;
  if (view === 'all') {
    // Every player, with their roster entry for the selected season if they have one.
    const params = [req.season.id];
    let where = '';
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      where = `WHERE lower(p.first_name || ' ' || p.last_name) LIKE $2 OR lower(p.last_name || ', ' || p.first_name) LIKE $2`;
    }
    players = await db.many(
      `SELECT p.*, r.season_player_id, r.jersey_number, r.position, r.level_override, r.points_override, r.carried_points, r.carried_from_name, r.team, r.division, r.memberships,
              (SELECT count(DISTINCT season_id) FROM season_players x WHERE x.player_id = p.id)::int AS season_count
         FROM players p
         LEFT JOIN (${roster.ROSTER_SELECT} WHERE sp.season_id = $1) r ON r.id = p.id
         ${where}
        ORDER BY lower(p.last_name), lower(p.first_name) LIMIT 2000`,
      params
    );
  } else {
    players = await roster.searchRoster(req.season.id, { q, includeInactive: true });
  }
  const summaries = await R.summariesForPlayers(players, req.season.id);
  res.render('admin/players', { title: 'Manage players', players, summaries, q, view });
});

function playerFromBody(body) {
  const age = Number(body.age);
  return {
    first_name: String(body.first_name || '').trim().slice(0, 100),
    last_name: String(body.last_name || '').trim().slice(0, 100),
    age: Number.isInteger(age) && age > 0 && age < 120 ? age : null,
    birth_date: parseDate(String(body.birth_date || '').trim()),
    email: String(body.email || '').trim().slice(0, 200) || null,
    notes: String(body.notes || '').trim().slice(0, 2000) || null,
    active: body.active === undefined ? true : body.active === 'on' || body.active === 'true',
  };
}

const clip = (v, n) => String(v || '').trim().slice(0, n) || null;

// The season section of the player form: edits to existing team spots plus an optional new one.
function entryFromBody(body) {
  const ids = [].concat(body.membership_ids || []).map(Number).filter(Boolean);
  return {
    on_roster: body.on_roster === undefined || body.on_roster === 'on',
    updates: ids.map((mid) => ({
      id: mid,
      jersey_number: clip(body[`m_${mid}_jersey`], 10)?.replace(/^#/, '') || null,
      position: normalizePosition(body[`m_${mid}_position`]),
      is_sub: body[`m_${mid}_sub`] === 'on',
      remove: body[`m_${mid}_remove`] === 'on',
    })),
    add: {
      team: clip(body.team, 100),
      division: clip(body.division, 100),
      jersey_number: clip(body.jersey_number, 10)?.replace(/^#/, '') || null,
      position: normalizePosition(body.position),
      is_sub: body.is_sub === 'on',
    },
  };
}

const PLAYER_COLS = ['first_name', 'last_name', 'name_key', 'age', 'birth_date', 'email', 'notes', 'active'];

// Saves the player's roster for the season. Existing spots are written exactly as entered.
async function saveEntry(client, seasonId, playerId, e) {
  if (!e.on_roster) {
    await client.query('DELETE FROM season_players WHERE season_id = $1 AND player_id = $2', [seasonId, playerId]);
    return;
  }
  const spId = await roster.ensureSeasonPlayer(client, seasonId, playerId);
  for (const u of e.updates) {
    if (u.remove) {
      await client.query('DELETE FROM team_rosters WHERE id = $1 AND season_player_id = $2', [u.id, spId]);
    } else {
      await client.query(
        'UPDATE team_rosters SET jersey_number = $1, position = $2, is_sub = $3, updated_at = now() WHERE id = $4 AND season_player_id = $5',
        [u.jersey_number, u.position, u.is_sub, u.id, spId]
      );
    }
  }
  const team = e.add.team ? await roster.findOrCreateTeam(client, seasonId, { name: e.add.team, division: e.add.division }) : null;
  await roster.upsertMembership(client, spId, { team_id: team && team.id, ...e.add });
}

async function renderPlayerForm(req, res, { player, entry, errors = [], status = 200, ratingValues = {} }) {
  // Other records that could be the same person (same name, or same last name + date of birth).
  const similar = player.id
    ? await db.many(
        `SELECT p.id, p.first_name, p.last_name, p.birth_date FROM players p
          WHERE p.id <> $1 AND (p.name_key = $2 OR (split_part(p.name_key, '|', 2) = split_part($2, '|', 2)))
          ORDER BY (p.name_key = $2) DESC, p.last_name, p.first_name LIMIT 20`,
        [player.id, player.name_key || '']
      )
    : [];
  const externalIds = player.id
    ? (await db.many('SELECT external_id FROM player_external_ids WHERE player_id = $1 ORDER BY id', [player.id])).map((r) => r.external_id)
    : [];
  // Seasons this player is rostered in, so the form can point to them when they're not on this one.
  const rosteredIn = player.id
    ? await db.many(
        `SELECT s.id, s.name FROM season_players sp JOIN seasons s ON s.id = sp.season_id WHERE sp.player_id = $1
          ORDER BY coalesce(s.start_date, s.created_at::date) DESC, s.id DESC`,
        [player.id]
      )
    : [];
  res.status(status).render('admin/player-form', {
    rosteredIn,
    // New players can be rated right away (as the admin adding them) while the season is open.
    ratingCategories: !player.id && req.season.ratings_open ? await R.getCategories() : [],
    ratingValues,
    title: player.id ? 'Edit player' : 'Add player',
    player,
    entry,
    errors,
    similar,
    externalIds,
    teams: await roster.seasonTeams(req.season.id),
  });
}

router.get('/players/new', async (req, res) => {
  if (!needSeason(req, res)) return;
  await renderPlayerForm(req, res, { player: { active: true }, entry: { on_roster: true, memberships: [] } });
});

router.post('/players', async (req, res) => {
  if (!needSeason(req, res)) return;
  const p = playerFromBody(req.body);
  p.name_key = nameKey(p.first_name, p.last_name);
  const e = entryFromBody({ ...req.body, on_roster: 'on' });
  const errors = [];
  if (!p.first_name || !p.last_name) errors.push('First and last name are required.');
  // Optional rating: given when a level is picked (or comments are typed).
  const categories = await R.getCategories();
  const ratingValues = { evidence: req.body.evidence };
  for (const cat of categories) ratingValues[`score_${cat.id}`] = req.body[`score_${cat.id}`];
  const picked = categories.some((cat) => req.body[`score_${cat.id}`]);
  const wantsRating = picked || String(req.body.evidence || '').trim() !== '';
  let rating = null;
  if (wantsRating) {
    if (!req.season.ratings_open) {
      errors.push(`Ratings for ${req.season.name} are closed, so the player can't be rated now.`);
    } else {
      rating = R.parseRatingForm(req.body, categories);
      const hint = picked ? '' : ' Or clear the comments to add the player without a rating.';
      errors.push(...rating.errors.map((m) => `Rating: ${m}${hint}`));
    }
  }
  if (errors.length) {
    return renderPlayerForm(req, res, { player: p, entry: { on_roster: true, memberships: [], ...e.add }, errors, status: 422, ratingValues });
  }
  const row = await db.tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO players (${PLAYER_COLS.join(', ')}, source) VALUES (${PLAYER_COLS.map((_, i) => `$${i + 1}`).join(', ')}, 'manual') RETURNING id`,
      PLAYER_COLS.map((col) => p[col])
    );
    await saveEntry(c, req.season.id, rows[0].id, e);
    await audit(req.user.id, 'player_created', 'player', rows[0].id, { name: `${p.first_name} ${p.last_name}`, season_id: req.season.id }, c);
    if (rating) {
      const ratingId = await R.createRating(c, req.season.id, rows[0].id, req.user.id, rating.data, rating.scores);
      await audit(req.user.id, 'rating_created', 'rating', ratingId, { player_id: rows[0].id, season_id: req.season.id, with_new_player: true }, c);
    }
    return rows[0];
  });
  const grade = rating && rating.scores.length === 1 ? levels.gradeByKey(rating.scores[0].grade) : null;
  req.flash('success', `${p.first_name} ${p.last_name} added to ${req.season.name}${rating ? `, rated ${grade ? grade.label : 'by you'}` : ''}.`);
  res.redirect(req.body.add_another ? '/admin/players/new' : `/players/${row.id}`);
});

router.get('/players/:id/edit', async (req, res) => {
  if (!needSeason(req, res)) return;
  const player = await db.one('SELECT * FROM players WHERE id = $1', [id(req)]);
  if (!player) return res.redirect('/admin/players');
  // ?season=<id> switches the season being edited (links from the "not on this roster" notice).
  if (req.query.season) {
    const s = await db.one('SELECT id FROM seasons WHERE id = $1', [Number(req.query.season) || 0]);
    if (s) req.session.seasonId = s.id;
    return res.redirect(`/admin/players/${player.id}/edit`);
  }
  const entry = await roster.seasonPlayer(req.season.id, player.id);
  res.locals.back = safeBack(req.query.back);
  await renderPlayerForm(req, res, { player, entry: entry ? { ...entry, on_roster: true } : { on_roster: false, memberships: [] } });
});

router.post('/players/:id', async (req, res) => {
  if (!needSeason(req, res)) return;
  const existing = await db.one('SELECT * FROM players WHERE id = $1', [id(req)]);
  if (!existing) return res.redirect('/admin/players');
  const p = playerFromBody({ ...req.body, active: req.body.active || 'off' });
  p.name_key = nameKey(p.first_name, p.last_name);
  const e = entryFromBody({ ...req.body, on_roster: req.body.on_roster || 'off' });
  const before = await roster.seasonPlayer(req.season.id, existing.id);
  const errors = [];
  if (!p.first_name || !p.last_name) errors.push('First and last name are required.');
  // A number (or position) typed in the "add to a team" section without a team: if the player has
  // exactly one team spot, it's meant for that spot; otherwise ask which team, rather than dropping it.
  const looseAdd = !e.add.team && (e.add.jersey_number || e.add.position || e.add.is_sub);
  const keptSpots = e.updates.filter((u) => !u.remove);
  if (looseAdd && e.on_roster) {
    if (keptSpots.length === 1) {
      if (e.add.jersey_number) keptSpots[0].jersey_number = e.add.jersey_number;
      if (e.add.position) keptSpots[0].position = e.add.position;
      if (e.add.is_sub) keptSpots[0].is_sub = true;
      e.add = { team: null };
    } else if (keptSpots.length > 1) {
      errors.push('Choose a team for the new jersey number, or change the number in that team\'s box above.');
    }
  }
  if (looseAdd && !e.on_roster) errors.push(`Tick "On the ${req.season.name} roster" to give this player a number.`);
  if (e.add.team && !e.on_roster) errors.push(`Tick "On the ${req.season.name} roster" to add this player to a team.`);
  if (errors.length) {
    res.locals.back = safeBack(req.body.back);
    return renderPlayerForm(req, res, {
      player: { ...existing, ...p },
      entry: before ? { ...before, on_roster: e.on_roster } : { on_roster: e.on_roster, memberships: [] },
      errors,
      status: 422,
    });
  }
  await db.tx(async (c) => {
    await c.query(
      `UPDATE players SET ${PLAYER_COLS.map((col, i) => `${col} = $${i + 1}`).join(', ')}, updated_at = now() WHERE id = $${PLAYER_COLS.length + 1}`,
      [...PLAYER_COLS.map((col) => p[col]), existing.id]
    );
    if (existing.added_by && req.body.added_note !== undefined) {
      await c.query('UPDATE players SET added_note = $1 WHERE id = $2', [String(req.body.added_note || '').trim().slice(0, 200) || null, existing.id]);
    }
    await saveEntry(c, req.season.id, existing.id, e);
  });
  // Say exactly what changed, so it's obvious the save worked (or that nothing was different).
  const after = await roster.seasonPlayer(req.season.id, existing.id);
  const spotText = (r) => (r ? r.memberships.map((m) => `${m.team || 'No team'}${m.jersey_number ? ` #${m.jersey_number}` : ''}${m.is_sub ? ' (sub)' : ''}`).sort().join(', ') : 'not on the roster');
  const changes = [];
  if (existing.first_name !== p.first_name || existing.last_name !== p.last_name) changes.push(`name ${existing.first_name} ${existing.last_name} → ${p.first_name} ${p.last_name}`);
  for (const col of ['birth_date', 'age', 'email', 'notes', 'active']) {
    if (String(existing[col] ?? '') !== String(p[col] ?? '')) changes.push(col.replace('_', ' '));
  }
  if (spotText(before) !== spotText(after)) changes.push(`${req.season.name} roster: ${spotText(before)} → ${spotText(after)}`);
  await audit(req.user.id, 'player_updated', 'player', existing.id, { season_id: req.season.id, changes });
  req.flash(changes.length ? 'success' : 'info', changes.length ? `Saved: ${changes.join('; ')}.` : 'No changes to save.');
  res.redirect(safeBack(req.body.back) || `/players/${existing.id}`);
});

router.post('/players/:id/delete', async (req, res) => {
  const player = await db.one('SELECT * FROM players WHERE id = $1', [id(req)]);
  if (player) {
    await db.query('DELETE FROM players WHERE id = $1', [player.id]);
    await audit(req.user.id, 'player_deleted', 'player', player.id, { name: `${player.first_name} ${player.last_name}` });
    req.flash('success', `${player.first_name} ${player.last_name} and all of their ratings were deleted.`);
  }
  res.redirect('/admin/players');
});

// Appeals moved to /reviews (raters and admins); old admin links still work.
router.get(['/contests', '/appeals'], (req, res) => res.redirect(301, '/reviews/appeals'));

// A league's roster rules for the season: the points cap (entered per player; the team cap is that
// × the roster size), the highest rating allowed, and how many players may be rated over a threshold.
// Blank fields clear that rule.
router.post('/league-rules', async (req, res) => {
  const division = String(req.body.division || '').slice(0, 200);
  const leagueUrl = `/reports/leagues/${division ? encodeURIComponent(division) : '_none'}`;
  if (!req.season) return res.redirect('/reports/teams');
  const errors = [];
  const num = (field, label, { max = 20, int = false } = {}) => {
    const raw = String(req.body[field] === undefined ? '' : req.body[field]).trim().replace(',', '.');
    if (raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > max || (int && !Number.isInteger(n)) || !/^\d+(\.\d{1,2})?$/.test(raw)) {
      errors.push(`${label} must be ${int ? 'a whole number' : 'a number'} from 0 to ${max}.`);
      return null;
    }
    return n;
  };
  const perPlayer = num('cap_per_player', 'Points per player');
  const rosterSize = num('roster_size', 'Roster size', { max: 60, int: true });
  if (rosterSize === 0) errors.push('Roster size must be at least 1.');
  const maxRating = num('max_rating', 'Highest rating allowed');
  const topRating = num('top_rating', 'The rating threshold');
  const maxTop = num('max_top', 'Players allowed over the threshold', { max: 99, int: true });
  if ((topRating === null) !== (maxTop === null) && !errors.length) errors.push('Give both the rating threshold and how many players may be over it, or leave both blank.');
  if (maxRating !== null && topRating !== null && topRating > maxRating) errors.push('The threshold should be at or below the highest rating allowed.');
  if (errors.length) {
    req.flash('error', errors.join(' '));
    return res.redirect(leagueUrl);
  }
  const TS = require('../lib/teamscore');
  const size = rosterSize || TS.ROSTER_SIZE;
  const cap = perPlayer === null ? null : Math.round(perPlayer * size * 100) / 100;
  await db.tx(async (c) => {
    if (cap === null) await c.query('DELETE FROM league_caps WHERE season_id = $1 AND division = $2', [req.season.id, division]);
    else {
      await c.query(
        `INSERT INTO league_caps (season_id, division, max_points, roster_size, per_player, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (season_id, division) DO UPDATE SET max_points = EXCLUDED.max_points, roster_size = EXCLUDED.roster_size,
                per_player = EXCLUDED.per_player, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [req.season.id, division, cap, size, perPlayer, req.user.id]
      );
    }
    if (maxRating === null && topRating === null) await c.query('DELETE FROM league_rules WHERE season_id = $1 AND division = $2', [req.season.id, division]);
    else {
      await c.query(
        `INSERT INTO league_rules (season_id, division, max_rating, top_rating, max_top, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (season_id, division) DO UPDATE SET max_rating = EXCLUDED.max_rating, top_rating = EXCLUDED.top_rating,
                max_top = EXCLUDED.max_top, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [req.season.id, division, maxRating, topRating, maxTop, req.user.id]
      );
    }
    await audit(req.user.id, 'league_rules_set', 'season', req.season.id, { division, roster_size: size, cap_per_player: perPlayer, cap, max_rating: maxRating, top_rating: topRating, max_top: maxTop }, c);
  });
  const parts = [
    cap === null ? 'automatic points cap' : `points cap ${cap.toFixed(2)} (${size} players × ${perPlayer})`,
    maxRating === null ? null : `highest rating ${maxRating.toFixed(2)}`,
    topRating === null ? null : `at most ${maxTop} over ${topRating.toFixed(2)}`,
  ].filter(Boolean);
  req.flash('success', `${division || 'No league'} rules for ${req.season.name}: ${parts.join(', ')}.`);
  res.redirect(leagueUrl);
});

// Exempt a player on a team from the league's rating rules (with a reason), or remove the exemption.
router.post('/teams/:id/exceptions', async (req, res) => {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [id(req)]);
  if (!team) return res.redirect('/reports/teams');
  const back = safeBack(req.body.back) || `/teams/${team.id}#compliance`;
  const playerId = Number(req.body.player_id) || 0;
  const onTeam = await db.one(
    `SELECT p.id, p.first_name, p.last_name FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE tr.team_id = $1 AND p.id = $2 LIMIT 1`,
    [team.id, playerId]
  );
  if (!onTeam) {
    req.flash('error', `Choose a player on ${team.name}.`);
    return res.redirect(back);
  }
  const who = `${onTeam.first_name} ${onTeam.last_name}`;
  if (req.body.action === 'remove') {
    await db.query('DELETE FROM team_exceptions WHERE team_id = $1 AND player_id = $2', [team.id, playerId]);
    await audit(req.user.id, 'team_exception_removed', 'player', playerId, { team: team.name, team_id: team.id });
    req.flash('success', `${who} is no longer an exception on ${team.name}.`);
    return res.redirect(back);
  }
  const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (reason.length < 3) {
    req.flash('error', 'Give a reason for the exception (e.g. "Approved by the board, 12/1").');
    return res.redirect(back);
  }
  await db.query(
    `INSERT INTO team_exceptions (team_id, player_id, reason, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (team_id, player_id) DO UPDATE SET reason = EXCLUDED.reason, created_by = EXCLUDED.created_by, created_at = now()`,
    [team.id, playerId, reason, req.user.id]
  );
  await audit(req.user.id, 'team_exception_set', 'player', playerId, { team: team.name, team_id: team.id, reason });
  req.flash('success', `${who} is now an exception on ${team.name}: exempt from the league's rating rules.`);
  res.redirect(back);
});

// Allowed points for teams in a league this season (blank clears it).
router.post('/league-caps', async (req, res) => {
  const division = String(req.body.division || '').slice(0, 200);
  const raw = String(req.body.max_points || '').trim();
  const leagueUrl = `/reports/leagues/${division ? encodeURIComponent(division) : '_none'}`;
  if (!req.season) return res.redirect('/reports/teams');
  if (raw === '') {
    await db.query('DELETE FROM league_caps WHERE season_id = $1 AND division = $2', [req.season.id, division]);
    await audit(req.user.id, 'league_cap_cleared', 'season', req.season.id, { division });
    req.flash('success', `Cap override cleared for ${division || 'No league'}; the automatic cap applies.`);
    return res.redirect(leagueUrl);
  }
  const max = Number(raw);
  if (!Number.isFinite(max) || max < 0 || max > 99999) {
    req.flash('error', 'Allowed points must be a number of 0 or more.');
    return res.redirect(leagueUrl);
  }
  await db.query(
    `INSERT INTO league_caps (season_id, division, max_points, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (season_id, division) DO UPDATE SET max_points = EXCLUDED.max_points, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [req.season.id, division, max, req.user.id]
  );
  await audit(req.user.id, 'league_cap_set', 'season', req.season.id, { division, max_points: max });
  req.flash('success', `${division || 'No league'} cap set to ${max} points per team for ${req.season.name}.`);
  res.redirect(leagueUrl);
});

router.post('/players/:id/override', async (req, res) => {
  if (!needSeason(req, res)) return;
  const entry = await roster.seasonPlayer(req.season.id, id(req));
  if (!entry) {
    req.flash('error', `That player isn't on the ${req.season.name} roster.`);
    return res.redirect(`/players/${id(req)}`);
  }
  const level = isLevel(req.body.level_override) ? req.body.level_override : null;
  const note = String(req.body.level_override_note || '').trim().slice(0, 1000) || null;
  await db.query('UPDATE season_players SET level_override = $1, level_override_note = $2, updated_at = now() WHERE id = $3', [
    level,
    level ? note : null,
    entry.season_player_id,
  ]);
  await audit(req.user.id, level ? 'level_override_set' : 'level_override_cleared', 'player', entry.id, { level, note, season_id: req.season.id });
  req.flash('success', level ? `${req.season.name} final level set to ${level}.` : 'Level override cleared.');
  res.redirect(`/players/${entry.id}`);
});

// ---------- Import ----------

router.get('/import', (req, res) => {
  if (!needSeason(req, res)) return;
  res.render('admin/import', { title: 'Import players', result: null, seConfigured: sportsengine.isConfigured() });
});

router.post('/import', upload.single('file'), verifyCsrf, async (req, res) => {
  if (!needSeason(req, res)) return;
  if (Number(req.body.season_id) !== req.season.id) {
    req.flash('error', 'The selected season changed. Please check the season and import again.');
    return res.redirect('/admin/import');
  }
  let rows;
  try {
    if (req.file) rows = parseUpload(req.file.buffer, req.file.originalname);
    else if (req.body.pasted && req.body.pasted.trim()) rows = parseUpload(Buffer.from(req.body.pasted), '');
    else throw new Error('Choose a CSV or JSON file, or paste data.');
  } catch (err) {
    req.flash('error', `Could not read import: ${err.message}`);
    return res.redirect('/admin/import');
  }
  const result = await db.tx((c) => upsertPlayers(rows, 'import', req.season.id, c));
  await audit(req.user.id, 'players_imported', 'season', req.season.id, { created: result.created, updated: result.updated, skipped: result.skipped });
  res.render('admin/import', { title: 'Import players', result, seConfigured: sportsengine.isConfigured() });
});

// ---------- SportsEngine roster export (.xls) ----------
// Upload → review (pick teams and the target season) → import. The parsed file is held in the
// session between steps (it never touches disk) and cleared once imported or cancelled.

const SE_EXPORT_TTL_MS = 60 * 60 * 1000;

function pendingExport(req) {
  const p = req.session.seExport;
  if (!p || Date.now() - p.at > SE_EXPORT_TTL_MS) {
    delete req.session.seExport;
    return null;
  }
  return p;
}

// ---------- SportsEngine registration report (CSV): compare with rosters, mark goalies ----------
// Upload → review against the selected season's rosters → tick changes → apply. The upload stays in the
// session (for the TTL) so the review can be redone after each change; team picks are saved per season.
const REG = require('../lib/registrations');
function pendingRegs(req) {
  const p = req.session.seRegs;
  if (!p || Date.now() - p.at > SE_EXPORT_TTL_MS) {
    delete req.session.seRegs;
    return null;
  }
  return p;
}
function regSeason(req, res) {
  if (!req.season) {
    req.flash('error', 'Create a season first.');
    res.redirect('/admin/import');
    return null;
  }
  if (req.season.archived_at) {
    req.flash('error', `${req.season.name} is archived. Pick the current season at the top, then upload again.`);
    res.redirect('/admin/import');
    return null;
  }
  return req.season;
}

router.post('/import/registrations', upload.single('file'), verifyCsrf, async (req, res) => {
  if (!req.file) {
    req.flash('error', 'Choose the SportsEngine registration report (.csv) to upload.');
    return res.redirect('/admin/import');
  }
  try {
    const parsed = REG.parseRegistrations(req.file.buffer);
    req.session.seRegs = { filename: String(req.file.originalname || 'registrations.csv').slice(0, 200), at: Date.now(), parsed };
  } catch (err) {
    req.flash('error', `Could not read the registration report: ${err.message}`);
    return res.redirect('/admin/import');
  }
  res.redirect('/admin/import/registrations');
});

router.get('/import/registrations', async (req, res) => {
  const pending = pendingRegs(req);
  if (!pending) {
    req.flash('info', 'Upload a SportsEngine registration report to start.');
    return res.redirect('/admin/import');
  }
  const season = regSeason(req, res);
  if (!season) return;
  const cmp = await REG.compare(season, pending.parsed);
  res.render('admin/registrations', { title: 'Registrations vs rosters', pending, cmp, regSeasonName: season.name });
});

router.post('/import/registrations/teams', async (req, res) => {
  const pending = pendingRegs(req);
  const season = pending && regSeason(req, res);
  if (!season) return pending ? undefined : res.redirect('/admin/import');
  const choices = {};
  for (const l of pending.parsed.labels) {
    if (l.freeAgent) continue;
    const k = `${l.division}|${l.label}`;
    const v = req.body[`team_${Buffer.from(k).toString('hex')}`];
    if (v !== undefined) choices[k] = Number(v) || 0;
  }
  await REG.saveTeamChoices(season, choices, req.user.id);
  req.flash('success', 'Team matches saved. Later uploads for this season use them too.');
  res.redirect('/admin/import/registrations#changes');
});

router.post('/import/registrations/apply', async (req, res) => {
  const pending = pendingRegs(req);
  if (!pending) {
    req.flash('error', 'That upload expired. Please upload the file again.');
    return res.redirect('/admin/import');
  }
  const season = regSeason(req, res);
  if (!season) return;
  const done = await REG.apply(season, pending.parsed, [].concat(req.body.change || []).map(String), req.user.id);
  const parts = [
    done.created && `${done.created} new player${done.created === 1 ? '' : 's'} created`,
    done.added && `${done.added} roster spot${done.added === 1 ? '' : 's'} added`,
    done.goalies && `${done.goalies} goalie${done.goalies === 1 ? '' : 's'} marked`,
    done.skaters && `${done.skaters} goalie mark${done.skaters === 1 ? '' : 's'} cleared`,
    done.removed && `${done.removed} unregistered player${done.removed === 1 ? '' : 's'} taken off their team`,
    done.confirmed && `${done.confirmed} carried-over player${done.confirmed === 1 ? '' : 's'} confirmed on their roster`,
  ].filter(Boolean);
  req.flash('success', parts.length ? `${season.name}: ${parts.join(', ')}. Ratings are unchanged.` : 'Nothing was selected, so nothing changed.');
  res.redirect('/admin/import/registrations');
});

router.post('/import/registrations/cancel', (req, res) => {
  delete req.session.seRegs;
  req.flash('info', 'Registration report closed.');
  res.redirect('/admin/import');
});

router.post('/import/sportsengine', upload.single('file'), verifyCsrf, async (req, res) => {
  if (!req.file) {
    req.flash('error', 'Choose the SportsEngine .xls export to upload.');
    return res.redirect('/admin/import');
  }
  try {
    const parsed = parseSportsEngineExport(req.file.buffer);
    req.session.seExport = { filename: String(req.file.originalname || 'export.xls').slice(0, 200), at: Date.now(), parsed };
  } catch (err) {
    req.flash('error', `Could not read the SportsEngine export: ${err.message}`);
    return res.redirect('/admin/import');
  }
  res.redirect('/admin/import/sportsengine');
});

router.get('/import/sportsengine', async (req, res) => {
  const pending = pendingExport(req);
  if (!pending) {
    req.flash('info', 'Upload a SportsEngine export to start.');
    return res.redirect('/admin/import');
  }
  const localSeasons = await roster.listSeasons();
  const suggested = pending.parsed.suggestedSeasonName;
  const words = (n) => String(n || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const fileWords = new Set(words(suggested).filter((w) => w !== 'season'));
  const fits = (sn) => { const w = words(sn).filter((x) => x !== 'season'); return w.length > 0 && w.every((x) => fileWords.has(x)); };
  const match =
    localSeasons.find((s) => suggested && s.name.toLowerCase() === suggested.toLowerCase()) ||
    localSeasons.find((s) => s.is_current && !s.archived_at && fits(s.name)) ||
    null;

  // Show how every row will be matched: existing person, same person as another row, or new.
  const rows = pending.parsed.teams.flatMap((t) =>
    t.players.map((pl) => ({ ...pl, team: t.team, __label: `${t.team}${pl.jersey_number ? ` #${pl.jersey_number}` : ''}` }))
  );
  const statuses = await previewPlayers(rows, match ? match.id : null);
  let i = 0;
  const preview = pending.parsed.teams.map((t) => t.players.map(() => statuses[i++]));
  const counts = statuses.reduce((acc, st) => ((acc[st.status] = (acc[st.status] || 0) + 1), acc), {});
  // Distinct people: each existing player once, plus every new row (in-file repeats already excluded).
  counts.people = new Set(statuses.filter((st) => st.status === 'existing').map((st) => st.player_id)).size + (counts.new || 0) + (counts['new-ambiguous'] || 0);
  counts.multiTeam = rows.length - counts.people - (counts.error || 0);
  res.render('admin/se-export', { title: 'Review SportsEngine export', pending, localSeasons, match, preview, counts, result: null });
});

// The file says which team(s) each person plays on now. Take them off the other teams in the season
// (a player who changed teams isn't left on the old one too). Ratings belong to the player, so they all
// stay. Teams from sheets that weren't imported are left alone. Returns { moved, emptied }.
async function moveToFileTeams(c, seasonId, placed, skippedSheets) {
  const keep = new Map(); // season_player_id → { player_id, teams: Set }
  for (const pl of placed) {
    if (!pl.team_id) continue;
    if (!keep.has(pl.season_player_id)) keep.set(pl.season_player_id, { player_id: pl.player_id, teams: new Set() });
    keep.get(pl.season_player_id).teams.add(pl.team_id);
  }
  if (!keep.size) return { moved: [], emptied: [] };
  const strip = (n) => String(n || '').trim().toLowerCase().replace(/^[0-9]+\s+/, '');
  const skippedIds = new Set(skippedSheets.map((t) => t.team_external_id).filter(Boolean));
  const skippedNames = new Set(skippedSheets.map((t) => strip(t.team)));
  const { rows } = await c.query(
    `SELECT tr.id, tr.season_player_id, tr.team_id, t.name AS team, t.external_id, p.id AS player_id, p.first_name, p.last_name
       FROM team_rosters tr JOIN teams t ON t.id = tr.team_id
       JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE sp.season_id = $1 AND tr.season_player_id = ANY($2::int[])`,
    [seasonId, [...keep.keys()]]
  );
  const gone = rows.filter((r) => {
    if (keep.get(r.season_player_id).teams.has(r.team_id)) return false;
    return !(r.external_id && skippedIds.has(r.external_id)) && !skippedNames.has(strip(r.team));
  });
  if (!gone.length) return { moved: [], emptied: [] };
  await c.query('DELETE FROM team_rosters WHERE id = ANY($1::int[])', [gone.map((r) => r.id)]);
  const names = new Map((await c.query('SELECT id, name FROM teams WHERE id = ANY($1::int[])', [[...new Set(placed.map((p) => p.team_id).filter(Boolean))]])).rows.map((t) => [t.id, t.name]));
  const moved = gone.map((r) => ({
    player_id: r.player_id,
    name: `${r.first_name} ${r.last_name}`,
    from: r.team,
    to: [...keep.get(r.season_player_id).teams].map((id) => names.get(id)).join(', '),
  }));
  const emptied = (
    await c.query(
      `SELECT t.id, t.name FROM teams t WHERE t.id = ANY($1::int[])
          AND NOT EXISTS (SELECT 1 FROM team_rosters tr WHERE tr.team_id = t.id) ORDER BY lower(t.name)`,
      [[...new Set(gone.map((r) => r.team_id))]]
    )
  ).rows;
  return { moved, emptied };
}

router.post('/import/sportsengine/confirm', async (req, res) => {
  const pending = pendingExport(req);
  if (!pending) {
    req.flash('error', 'That upload expired. Please upload the file again.');
    return res.redirect('/admin/import');
  }
  const picked = new Set([].concat(req.body.sheets || []).map(Number));
  const teams = pending.parsed.teams.filter((t, i) => picked.has(i));
  if (!teams.length) {
    req.flash('error', 'Select at least one team to import.');
    return res.redirect('/admin/import/sportsengine');
  }

  let season;
  if (req.body.target === 'new') {
    const name = String(req.body.new_season_name || '').trim().slice(0, 100);
    if (!name) {
      req.flash('error', 'Enter a name for the new season.');
      return res.redirect('/admin/import/sportsengine');
    }
    if (await db.one('SELECT 1 FROM seasons WHERE lower(name) = lower($1)', [name])) {
      req.flash('error', `A season named "${name}" already exists. Choose it from the list instead.`);
      return res.redirect('/admin/import/sportsengine');
    }
  } else {
    season = await db.one('SELECT * FROM seasons WHERE id = $1', [Number(req.body.target) || 0]);
    if (!season) {
      req.flash('error', 'Choose a season to import into.');
      return res.redirect('/admin/import/sportsengine');
    }
  }

  const result = await db.tx(async (c) => {
    if (!season) {
      season = (await c.query('INSERT INTO seasons (name) VALUES ($1) RETURNING *', [String(req.body.new_season_name).trim().slice(0, 100)])).rows[0];
      if (req.body.make_current === 'on') {
        await c.query('UPDATE seasons SET is_current = false WHERE is_current');
        await c.query('UPDATE seasons SET is_current = true WHERE id = $1', [season.id]);
      }
      await audit(req.user.id, 'season_created', 'season', season.id, { name: season.name, source: 'sportsengine_export' }, c);
    }
    const total = { created: 0, updated: 0, skipped: 0, errors: [], matches: [], ambiguous: [], moved: [], emptied: [] };
    const seen = new Set(); // people already handled in this import (someone on two sheets counts once)
    const placed = [];
    // SportsEngine sent the old league names for a while (D3, D1/C2); newer files use today's names.
    const oldNames = require('../lib/levels').usesOldDivisionNames(pending.parsed.teams.map((t) => t.division));
    // A name on two teams in the file (4 ODD PELICANS in C2, 7 ODD PELICANS in C1B2) only matches in its own league.
    const bare = (n) => String(n || '').trim().toLowerCase().replace(/^[0-9]+\s+/, '');
    const nameCount = new Map();
    for (const t of pending.parsed.teams) nameCount.set(bare(t.team), (nameCount.get(bare(t.team)) || 0) + 1);
    for (const t of teams) {
      await roster.findOrCreateTeam(c, season.id, { name: t.team, division: t.division, external_id: t.team_external_id, oldNames, anyLeague: nameCount.get(bare(t.team)) === 1 });
      const rows = t.players.map((p) => ({ ...p, team: t.team, division: t.division, team_external_id: t.team_external_id }));
      const r = await upsertPlayers(rows, 'sportsengine', season.id, c, { seen, oldNames });
      total.created += r.created;
      total.updated += r.updated;
      total.skipped += r.skipped;
      total.errors.push(...r.errors.map((e) => `${t.team}: ${e}`));
      total.matches.push(...r.matches.map((m) => ({ ...m, team: t.team })));
      total.ambiguous.push(...r.ambiguous.map((m) => ({ ...m, team: t.team })));
      placed.push(...r.placed);
    }
    if (req.body.move === 'on') Object.assign(total, await moveToFileTeams(c, season.id, placed, pending.parsed.teams.filter((t, i) => !picked.has(i))));
    await audit(req.user.id, 'sportsengine_export_import', 'season', season.id, {
      file: pending.filename,
      teams: teams.map((t) => t.team),
      created: total.created,
      updated: total.updated,
      skipped: total.skipped,
      moved: total.moved.length,
    }, c);
    total.notOnRoster = (await roster.notOnRoster(season.id, c)).length;
    return total;
  });

  delete req.session.seExport;
  req.session.seasonId = season.id;
  res.render('admin/se-export', { title: 'SportsEngine export imported', pending: null, result, importSeason: season, teamCount: teams.length });
});

router.post('/import/sportsengine/cancel', (req, res) => {
  delete req.session.seExport;
  req.flash('info', 'Import cancelled. Nothing was saved.');
  res.redirect('/admin/import');
});

router.get('/import/template.csv', (req, res) => {
  res.type('text/csv').attachment('gurha-players-template.csv');
  res.send('first_name,last_name,jersey_number,team,division,position,age,email,external_id\nWayne,Example,99,Blue Liners,C2,F,42,wayne@example.com,\n');
});

// ---------- Ratings (admin edit / delete) ----------

router.get('/ratings/:id/edit', async (req, res) => {
  const { ratings, categories } = await R.loadRatings({ ratingId: id(req) });
  const rating = ratings[0];
  if (!rating) return res.redirect('/players');
  const player = await ratingPlayer(rating);
  res.render('ratings/form', {
    title: `Edit rating – ${player.first_name} ${player.last_name}`,
    player,
    categories,
    values: ratingToValues(rating),
    errors: [],
    mode: 'edit',
    rating,
    R,
  });
});

// The player as rostered in the rating's season (falls back to the bare player record).
async function ratingPlayer(rating) {
  return (await roster.seasonPlayer(rating.season_id, rating.player_id)) || db.one('SELECT * FROM players WHERE id = $1', [rating.player_id]);
}

function ratingToValues(r) {
  const v = { ...r };
  for (const s of r.scores) {
    if (s.grade) v[`score_${s.category_id}`] = s.grade; // older 0–11 ratings have no grade to pre-select
  }
  return v;
}

router.post('/ratings/:id', async (req, res) => {
  const { ratings, categories } = await R.loadRatings({ ratingId: id(req) });
  const rating = ratings[0];
  if (!rating) return res.redirect('/players');
  const { errors, data, scores } = R.parseRatingForm(req.body, categories);
  const reason = String(req.body.admin_reason || '').trim().slice(0, 1000);
  if (!reason) errors.push('Enter a reason for changing this rating.');
  if (errors.length) {
    const player = await ratingPlayer(rating);
    return res.status(422).render('ratings/form', {
      title: `Edit rating – ${player.first_name} ${player.last_name}`, player, categories, values: req.body, errors, mode: 'edit', rating, R,
    });
  }
  const before = { overall: rating.overall, scores: rating.scores.map((s) => [s.category_id, s.score]) };
  await db.tx(async (c) => {
    await R.updateRating(c, rating.id, req.user.id, data, scores);
    await audit(req.user.id, 'rating_updated', 'rating', rating.id, {
      player_id: rating.player_id,
      rater_id: rating.rater_id,
      before,
      after: { scores: scores.map((s) => [s.category_id, s.score]) },
      reason,
    }, c);
  });
  req.flash('success', 'Rating updated.');
  res.redirect(`/players/${rating.player_id}#rating-${rating.id}`);
});

// Disqualify a rating that's unrealistic for the player: kept on record, left out of every average.
router.post('/ratings/:id/disqualify', async (req, res) => {
  const rating = await db.one('SELECT * FROM ratings WHERE id = $1', [id(req)]);
  if (!rating) return res.redirect('/players');
  const reason = String(req.body.reason || '').trim().slice(0, 1000);
  if (!reason) {
    req.flash('error', 'Enter a reason for disqualifying this rating.');
  } else if (rating.disqualified_at) {
    req.flash('error', 'That rating is already disqualified.');
  } else {
    await db.tx(async (c) => {
      await c.query('UPDATE ratings SET disqualified_at = now(), disqualified_by = $1, disqualified_reason = $2 WHERE id = $3', [req.user.id, reason, rating.id]);
      await audit(req.user.id, 'rating_disqualified', 'rating', rating.id, { player_id: rating.player_id, rater_id: rating.rater_id, reason }, c);
    });
    req.flash('success', "Rating disqualified. It no longer counts toward the player's averages.");
  }
  res.redirect(`/players/${rating.player_id}#rating-${rating.id}`);
});

router.post('/ratings/:id/reinstate', async (req, res) => {
  const rating = await db.one('SELECT * FROM ratings WHERE id = $1', [id(req)]);
  if (!rating) return res.redirect('/players');
  const reason = String(req.body.reason || '').trim().slice(0, 1000);
  if (!reason) {
    req.flash('error', 'Enter a reason for reinstating this rating.');
  } else if (rating.disqualified_at) {
    await db.tx(async (c) => {
      await c.query('UPDATE ratings SET disqualified_at = NULL, disqualified_by = NULL, disqualified_reason = NULL WHERE id = $1', [rating.id]);
      await audit(req.user.id, 'rating_reinstated', 'rating', rating.id, {
        player_id: rating.player_id, rater_id: rating.rater_id, reason, was_disqualified_for: rating.disqualified_reason,
      }, c);
    });
    req.flash('success', 'Rating reinstated. It counts toward averages again.');
  }
  res.redirect(`/players/${rating.player_id}#rating-${rating.id}`);
});

router.post('/ratings/:id/delete', async (req, res) => {
  const rating = await db.one('SELECT * FROM ratings WHERE id = $1', [id(req)]);
  if (!rating) return res.redirect('/players');
  await db.query('DELETE FROM ratings WHERE id = $1', [rating.id]);
  await audit(req.user.id, 'rating_deleted', 'rating', rating.id, { player_id: rating.player_id, rater_id: rating.rater_id });
  req.flash('success', 'Rating deleted. That rater can now submit a new rating for this player.');
  res.redirect(`/players/${rating.player_id}`);
});

// ---------- Categories ----------

router.get('/categories', async (req, res) => {
  const categories = await R.getCategories({ includeInactive: true });
  const total = categories.filter((c) => c.active).reduce((a, c) => a + Number(c.weight), 0);
  res.render('admin/categories', { title: 'Rating categories', categories, total });
});

function categoryFromBody(body) {
  const lines = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const guide = lines(body.guide).map((line) => {
    // Format: "0–3 | D Level | description"
    const [range, label, ...rest] = line.split('|').map((x) => x.trim());
    return { range: range || '', label: label || '', text: rest.join(' | ') };
  });
  return {
    name: String(body.name || '').trim().slice(0, 100),
    weight: Math.max(0, Math.min(100, Number(body.weight) || 0)),
    min_score: Number.isInteger(Number(body.min_score)) ? Number(body.min_score) : 0,
    max_score: Number.isInteger(Number(body.max_score)) ? Number(body.max_score) : 11,
    considerations: lines(body.considerations),
    key_question: String(body.key_question || '').trim() || null,
    note: String(body.note || '').trim() || null,
    guide: JSON.stringify(guide),
    sort_order: Number(body.sort_order) || 0,
    active: body.active === 'on',
  };
}

router.post('/categories', async (req, res) => {
  const c = categoryFromBody({ ...req.body, active: 'on' });
  if (!c.name || c.max_score <= c.min_score) {
    req.flash('error', 'Category needs a name and a valid score range.');
    return res.redirect('/admin/categories');
  }
  const key = `${c.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}_${Date.now().toString(36)}`;
  const row = await db.one(
    `INSERT INTO categories (key, name, weight, min_score, max_score, considerations, key_question, note, guide, sort_order, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) RETURNING id`,
    [key, c.name, c.weight, c.min_score, c.max_score, c.considerations, c.key_question, c.note, c.guide, c.sort_order]
  );
  await audit(req.user.id, 'category_created', 'category', row.id, { name: c.name, weight: c.weight });
  req.flash('success', `Category "${c.name}" added. Existing ratings won't have a score for it until edited.`);
  res.redirect('/admin/categories');
});

router.post('/categories/:id', async (req, res) => {
  const existing = await db.one('SELECT * FROM categories WHERE id = $1', [id(req)]);
  if (!existing) return res.redirect('/admin/categories');
  const c = categoryFromBody(req.body);
  if (!c.name || c.max_score <= c.min_score) {
    req.flash('error', 'Category needs a name and a valid score range.');
    return res.redirect('/admin/categories');
  }
  await db.query(
    `UPDATE categories SET name=$1, weight=$2, min_score=$3, max_score=$4, considerations=$5, key_question=$6, note=$7,
            guide=$8, sort_order=$9, active=$10, updated_at=now() WHERE id=$11`,
    [c.name, c.weight, c.min_score, c.max_score, c.considerations, c.key_question, c.note, c.guide, c.sort_order, c.active, existing.id]
  );
  await audit(req.user.id, 'category_updated', 'category', existing.id, {
    before: { name: existing.name, weight: Number(existing.weight), active: existing.active },
    after: { name: c.name, weight: c.weight, active: c.active },
  });
  req.flash('success', `Category "${c.name}" saved.`);
  res.redirect('/admin/categories');
});

// ---------- Export ----------

const { csvCell } = require('../lib/csv');

router.get('/export.csv', async (req, res) => {
  if (!needSeason(req, res)) return;
  const players = await roster.searchRoster(req.season.id, { includeInactive: true });
  players.sort((a, b) => (a.team || '').localeCompare(b.team || '') || a.last_name.localeCompare(b.last_name));
  const categories = await R.getCategories();
  const summaries = await R.summariesForPlayers(players, req.season.id);
  const header = ['season', 'player_id', 'first_name', 'last_name', 'jersey_number', 'team', 'division', 'all_teams', 'position', 'active', 'ratings_count',
    ...(categories.length > 1 ? categories.map((c) => `avg_${c.key}`) : []), 'avg_overall', 'calculated_level', 'level_override', 'final_level', 'needs_third_review'];
  const lines = [header.join(',')];
  for (const p of players) {
    const s = summaries.get(p.id);
    lines.push([
      req.season.name, p.id, p.first_name, p.last_name, p.jersey_number, p.team, p.division,
      p.memberships.map((m) => `${m.team || 'No team'}${m.jersey_number ? ` #${m.jersey_number}` : ''}${m.is_sub ? ' (sub)' : ''}`).join('; '),
      p.position, p.active, s.count,
      ...(categories.length > 1 ? categories.map((c) => s.categoryAverages[c.id]) : []), s.avgOverall, s.calculatedLevel, p.level_override, s.level,
      s.needsReview,
    ].map(csvCell).join(','));
  }
  const slug = req.season.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  res.type('text/csv').attachment(`gurha-ratings-${slug}-${new Date().toISOString().slice(0, 10)}.csv`);
  res.send(lines.join('\n') + '\n');
});

// ---------- Audit log ----------

router.get('/audit', async (req, res) => {
  const entries = await db.many(
    `SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.created_at DESC LIMIT 300`
  );
  res.render('admin/audit', { title: 'Audit log', entries });
});

module.exports = router;
