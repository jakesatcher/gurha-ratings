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

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

router.use(requireAdmin);
router.use(require('./admin-seasons'));
router.use(require('./admin-people'));
router.use(require('./admin-email'));
router.use(require('./admin-paper'));
router.use(require('./admin-raters'));

const id = (req) => Number(req.params.id) || 0;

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

router.get('/users', async (req, res) => {
  const users = await db.many(
    `SELECT u.*, a.name AS approved_by_name, (SELECT count(*) FROM ratings r WHERE r.rater_id = u.id)::int AS rating_count
       FROM users u LEFT JOIN users a ON a.id = u.approved_by
      WHERE u.can_login -- paper raters (no login) are listed under Admin → Paper forms
      ORDER BY CASE u.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, lower(u.name)`
  );
  res.render('admin/users', { title: 'Users', users });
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
    case 'approve-viewer': {
      // Approving an admin keeps them an admin; otherwise use the chosen (or requested) role.
      const role = target.role === 'admin' ? 'admin' : action === 'approve-viewer' ? 'viewer' : action === 'approve-rater' ? 'rater' : target.role;
      await db.query(`UPDATE users SET status = 'approved', role = $1, approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $3`, [
        role,
        req.user.id,
        target.id,
      ]);
      mailer.sendQuietly({ to: target.email, userId: target.id, ...emails.accessApproved({ name: target.name, role }) });
      req.flash('success', `${target.name} approved as ${{ admin: 'an admin', rater: 'a rater', viewer: 'a viewer' }[role]}.`);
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
      await db.query(`UPDATE users SET role = 'admin', updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now an admin.`);
      break;
    case 'make-rater':
      if (self || isLastAdmin) {
        req.flash('error', 'You cannot remove your own admin role or the last admin.');
        break;
      }
      await db.query(`UPDATE users SET role = 'rater', updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now a rater.`);
      break;
    case 'make-viewer':
      if (self || isLastAdmin) {
        req.flash('error', 'You cannot remove your own admin role or the last admin.');
        break;
      }
      await db.query(`UPDATE users SET role = 'viewer', updated_at = now() WHERE id = $1`, [target.id]);
      req.flash('success', `${target.name} is now a viewer (view only).`);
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
  res.redirect('/admin/users');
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
      `SELECT p.*, r.season_player_id, r.jersey_number, r.position, r.level_override, r.team, r.division, r.memberships,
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
  res.redirect(`/players/${existing.id}`);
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

// ---------- Rating appeals (and reevaluation requests) from the public ----------

router.get('/contests', (req, res) => res.redirect(301, '/admin/appeals'));

router.get('/appeals', async (req, res) => {
  const show = ['all', 'reevaluations'].includes(req.query.show) ? req.query.show : 'open';
  const contests = await db.many(
    `SELECT c.*, p.first_name, p.last_name, s.name AS season_name, u.name AS resolved_by_name
       FROM rating_contests c
       JOIN players p ON p.id = c.player_id
       LEFT JOIN seasons s ON s.id = c.season_id
       LEFT JOIN users u ON u.id = c.resolved_by
      ${show === 'open' ? "WHERE c.status = 'open'" : show === 'reevaluations' ? "WHERE c.status = 'open' AND c.reevaluation" : ''}
      ORDER BY (c.status = 'open') DESC, ${show === 'reevaluations' ? 'c.next_game_at ASC NULLS LAST,' : ''} c.created_at DESC
      LIMIT 200`
  );
  const counts = await db.one(
    `SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'open' AND reevaluation)::int AS reevaluations FROM rating_contests`
  );
  const replies = contests.length
    ? await db.many(
        `SELECT r.*, u.name AS sent_by_name FROM appeal_replies r LEFT JOIN users u ON u.id = r.sent_by
          WHERE r.appeal_id = ANY($1::int[]) ORDER BY r.created_at`,
        [contests.map((c) => c.id)]
      )
    : [];
  for (const c of contests) c.replies = replies.filter((r) => r.appeal_id === c.id);
  res.render('admin/appeals', { title: 'Rating appeals', contests, show, counts, formatDateTime: require('../lib/when').formatDateTime });
});

// Email the person who appealed, from the site. The reply is kept on the appeal; replies from the
// person come back to the admin who sent it (Reply-To), or to MAIL_REPLY_TO.
router.post('/appeals/:id/reply', async (req, res) => {
  const appeal = await db.one(
    `SELECT c.*, p.first_name, p.last_name FROM rating_contests c JOIN players p ON p.id = c.player_id WHERE c.id = $1`,
    [id(req)]
  );
  const back = String(req.body.return_show || '') === 'reevaluations' ? '/admin/appeals?show=reevaluations' : String(req.body.return_show || '') === 'all' ? '/admin/appeals?show=all' : '/admin/appeals';
  if (!appeal) return res.redirect('/admin/appeals');
  const playerName = `${appeal.first_name} ${appeal.last_name}`;
  const subject = String(req.body.subject || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 150) || `About your rating appeal for ${playerName}`;
  const body = String(req.body.body || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 5000);
  if (body.length < 2) {
    req.flash('error', 'Write a message before sending.');
    return res.redirect(`${back}#appeal-${appeal.id}`);
  }
  if (!mailer.SAFE_ADDRESS.test(appeal.email)) {
    req.flash('error', `Can't email ${appeal.email}: it isn't a valid address.`);
    return res.redirect(`${back}#appeal-${appeal.id}`);
  }
  const email = emails.appealReply({
    name: appeal.name,
    playerName,
    body,
    appealMessage: appeal.message,
    appealDate: res.locals.fmtDate(appeal.created_at),
    adminName: req.body.sign === 'on' ? req.user.name : null,
  });
  let status = 'sent';
  let error = null;
  try {
    await mailer.send({ to: appeal.email, ...email, subject, replyTo: req.user.email, idempotencyKey: `appeal-reply-${appeal.id}-${Date.now()}` });
  } catch (err) {
    status = 'failed';
    error = String(err.message || err).slice(0, 500);
  }
  await db.query(
    'INSERT INTO appeal_replies (appeal_id, sent_by, to_address, subject, body, status, error) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [appeal.id, req.user.id, appeal.email, subject, body, status, error]
  );
  await audit(req.user.id, 'appeal_reply_sent', 'player', appeal.player_id, { appeal_id: appeal.id, to: appeal.email, status });
  if (status === 'sent' && req.body.resolve === 'on' && appeal.status === 'open') {
    await db.query(`UPDATE rating_contests SET status = 'resolved', resolved_by = $1, resolved_at = now(), admin_note = coalesce(admin_note, 'Replied by email.') WHERE id = $2`, [req.user.id, appeal.id]);
    await audit(req.user.id, 'rating_appeal_resolved', 'player', appeal.player_id, { appeal_id: appeal.id, note: 'Replied by email.' });
  }
  if (status === 'sent') req.flash('success', `Email sent to ${appeal.name} (${appeal.email}).`);
  else req.flash('error', `The email to ${appeal.email} couldn't be sent: ${error}. Your message was saved on the appeal; try again later.`);
  res.redirect(`${back}#appeal-${appeal.id}`);
});

router.post(['/appeals/:id', '/contests/:id'], async (req, res) => {
  const contest = await db.one('SELECT * FROM rating_contests WHERE id = $1', [id(req)]);
  if (!contest) return res.redirect('/admin/appeals');
  const resolve = req.body.action !== 'reopen';
  const note = String(req.body.admin_note || '').trim().slice(0, 2000) || null;
  if (resolve) {
    await db.query(`UPDATE rating_contests SET status = 'resolved', admin_note = $1, resolved_by = $2, resolved_at = now() WHERE id = $3`, [note, req.user.id, contest.id]);
  } else {
    await db.query(`UPDATE rating_contests SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = $1`, [contest.id]);
  }
  await audit(req.user.id, resolve ? 'rating_appeal_resolved' : 'rating_appeal_reopened', 'player', contest.player_id, { appeal_id: contest.id, note });
  req.flash('success', resolve ? 'Appeal marked resolved.' : 'Appeal reopened.');
  res.redirect(String(req.body.return_show || '') === 'reevaluations' ? '/admin/appeals?show=reevaluations' : '/admin/appeals');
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
    req.flash('success', `Allowed points cleared for ${division || 'No league'}.`);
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
  req.flash('success', `${division || 'No league'} allowance set to ${max} (cap ${TS.capFor(max).toFixed(2)} points per team) for ${req.season.name}.`);
  res.redirect(leagueUrl);
});

// Third review: an admin looked at a flagged player and no changes are needed, so close the flag for
// this season. It reopens by itself if the counted ratings change.
router.post('/players/:id/review', async (req, res) => {
  if (!needSeason(req, res)) return;
  const entry = await roster.seasonPlayer(req.season.id, id(req));
  if (!entry) return res.redirect(`/players/${id(req)}`);
  if (req.body.action === 'reopen') {
    await db.query('UPDATE season_players SET review_closed_at = NULL, review_closed_by = NULL, review_note = NULL, review_signature = NULL WHERE id = $1', [entry.season_player_id]);
    await audit(req.user.id, 'third_review_reopened', 'player', entry.id, { season_id: req.season.id });
    req.flash('success', 'Third review reopened.');
    return res.redirect(`/players/${entry.id}`);
  }
  const { ratings, categories } = await R.loadRatings({ playerIds: [entry.id], seasonId: req.season.id });
  const summary = R.summarize(ratings, categories, { ...entry, review_signature: null });
  if (!summary.needsReview) {
    req.flash('info', `${entry.first_name} ${entry.last_name} isn't flagged for a third review.`);
    return res.redirect(`/players/${entry.id}`);
  }
  const note = String(req.body.note || '').trim().slice(0, 1000) || null;
  await db.query(
    'UPDATE season_players SET review_closed_at = now(), review_closed_by = $1, review_note = $2, review_signature = $3 WHERE id = $4',
    [req.user.id, note, summary.reviewSignature, entry.season_player_id]
  );
  await audit(req.user.id, 'third_review_closed', 'player', entry.id, { season_id: req.season.id, spread: summary.levelSpread, note });
  req.flash('success', `Third review closed for ${entry.first_name} ${entry.last_name}. It will reopen if the ratings change.`);
  res.redirect(`/players/${entry.id}`);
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
  const match = localSeasons.find((s) => suggested && s.name.toLowerCase() === suggested.toLowerCase()) || null;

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
    const total = { created: 0, updated: 0, skipped: 0, errors: [], matches: [], ambiguous: [] };
    const seen = new Set(); // people already handled in this import (someone on two sheets counts once)
    for (const t of teams) {
      await roster.findOrCreateTeam(c, season.id, { name: t.team, division: t.division, external_id: t.team_external_id });
      const rows = t.players.map((p) => ({ ...p, team: t.team, division: t.division, team_external_id: t.team_external_id }));
      const r = await upsertPlayers(rows, 'sportsengine', season.id, c, { seen });
      total.created += r.created;
      total.updated += r.updated;
      total.skipped += r.skipped;
      total.errors.push(...r.errors.map((e) => `${t.team}: ${e}`));
      total.matches.push(...r.matches.map((m) => ({ ...m, team: t.team })));
      total.ambiguous.push(...r.ambiguous.map((m) => ({ ...m, team: t.team })));
    }
    await audit(req.user.id, 'sportsengine_export_import', 'season', season.id, {
      file: pending.filename,
      teams: teams.map((t) => t.team),
      created: total.created,
      updated: total.updated,
      skipped: total.skipped,
    }, c);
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
