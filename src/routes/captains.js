'use strict';

// Team captains: raters and admins assign a registered player as captain of a team; a captain can add
// players to their own team and edit those players' names and numbers (never ratings).
const express = require('express');
const db = require('../db');
const roster = require('../lib/roster');
const mailer = require('../lib/mailer');
const emails = require('../lib/emails');
const { audit } = require('../lib/audit');
const { nameKey } = require('../lib/identity');
const { requireAuth, requireRater } = require('../middleware/auth');
const { safeBack } = require('../lib/back');

const router = express.Router();
const teamId = (req) => Number(req.params.id) || 0;
const playerId = (req) => Number(req.params.pid) || 0;

// Admins can manage any roster; a captain only their own team.
const canManage = (user, team) => Boolean(user) && (user.role === 'admin' || (user.isCaptain && user.captain_team_id === team.id));
// Positions on a roster: admins, raters, and the team's captain.
const canSetPositions = (user, team) => Boolean(user) && (user.canRate || canManage(user, team));
const POSITIONS = { F: 'Forward', D: 'Defense', G: 'Goalie' };

async function loadTeam(req, res) {
  const team = await db.one('SELECT * FROM teams WHERE id = $1', [teamId(req)]);
  if (!team) {
    res.status(404).render('error', { title: 'Not found', message: 'Team not found.' });
    return null;
  }
  return team;
}

async function managedTeam(req, res) {
  const team = await loadTeam(req, res);
  if (!team) return null;
  if (!canManage(req.user, team)) {
    res.status(403).render('error', { title: 'Not allowed', message: `Only ${team.name}'s captain or an admin can change this roster.` });
    return null;
  }
  return team;
}

const cleanName = (v) => String(v || '').replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
const cleanNumber = (v) => String(v || '').trim().replace(/^#/, '').slice(0, 10);

function rosterInput(body) {
  const v = { first_name: cleanName(body.first_name), last_name: cleanName(body.last_name), jersey_number: cleanNumber(body.jersey_number) };
  const errors = [];
  if (!v.first_name || !v.last_name) errors.push('Enter a first and last name.');
  if (v.jersey_number && !/^[0-9A-Za-z]{1,5}$/.test(v.jersey_number)) errors.push('The number can only contain letters and digits (e.g. 12 or 00).');
  return { v, errors };
}

// ---------- Assigning captains (raters and admins) ----------

router.post('/teams/:id/captain', requireRater, async (req, res) => {
  const team = await loadTeam(req, res);
  if (!team) return;
  const back = `/teams/${team.id}#captain`;
  if (req.body.action === 'remove') {
    const user = await db.one(`SELECT * FROM users WHERE id = $1 AND role = 'captain' AND captain_team_id = $2`, [Number(req.body.user_id) || 0, team.id]);
    if (user) {
      await db.query(`UPDATE users SET role = 'player', captain_team_id = NULL, updated_at = now() WHERE id = $1`, [user.id]);
      await audit(req.user.id, 'captain_removed', 'user', user.id, { team: team.name, team_id: team.id });
      req.flash('success', `${user.name} is no longer captain of ${team.name}.`);
    }
    return res.redirect(back);
  }
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 200);
  const user = email ? await db.one(`SELECT * FROM users WHERE lower(email) = $1 AND can_login`, [email]) : null;
  if (!user || user.status !== 'approved') {
    req.flash('error', `No active player account uses ${email || 'that email'}. The player needs to create an account first (Create an account → Player).`);
    return res.redirect(back);
  }
  if (user.role === 'admin' || user.role === 'rater') {
    req.flash('error', `${user.name} is ${user.role === 'admin' ? 'an admin' : 'a rater'} and can already manage rosters; captains are player accounts.`);
    return res.redirect(back);
  }
  const previous = user.role === 'captain' && user.captain_team_id && user.captain_team_id !== team.id ? await db.one('SELECT name FROM teams WHERE id = $1', [user.captain_team_id]) : null;
  await db.query(`UPDATE users SET role = 'captain', captain_team_id = $1, updated_at = now() WHERE id = $2`, [team.id, user.id]);
  await audit(req.user.id, 'captain_assigned', 'user', user.id, { team: team.name, team_id: team.id, previous_team: previous && previous.name });
  mailer.sendQuietly({ to: user.email, userId: user.id, ...emails.captainAssigned({ name: user.name, team: team.name, assignedBy: req.user.name }) });
  req.flash('success', `${user.name} is now captain of ${team.name}${previous ? ` (no longer captain of ${previous.name})` : ''}.`);
  res.redirect(back);
});

// ---------- Captains: add players, edit names and numbers ----------

router.get('/teams/:id/roster/new', requireAuth, async (req, res) => {
  const team = await managedTeam(req, res);
  if (!team) return;
  res.render('players/roster-player', { title: `Add a player to ${team.name}`, team, player: null, values: {}, errors: [] });
});

router.post('/teams/:id/roster', requireAuth, async (req, res) => {
  const team = await managedTeam(req, res);
  if (!team) return;
  const { v, errors } = rosterInput(req.body);
  if (!errors.length) {
    const clash = await db.one(
      `SELECT p.id FROM players p JOIN season_players sp ON sp.player_id = p.id JOIN team_rosters tr ON tr.season_player_id = sp.id
        WHERE tr.team_id = $1 AND p.name_key = $2 LIMIT 1`,
      [team.id, nameKey(v.first_name, v.last_name)]
    );
    if (clash) errors.push(`${v.first_name} ${v.last_name} is already on ${team.name}. Edit them instead.`);
  }
  if (errors.length) return res.status(422).render('players/roster-player', { title: `Add a player to ${team.name}`, team, player: null, values: v, errors });
  const p = await db.tx(async (c) => {
    const { rows } = await c.query(`INSERT INTO players (first_name, last_name, name_key, source) VALUES ($1, $2, $3, 'manual') RETURNING id`, [v.first_name, v.last_name, nameKey(v.first_name, v.last_name)]);
    const spId = await roster.ensureSeasonPlayer(c, team.season_id, rows[0].id, 'captain');
    await roster.upsertMembership(c, spId, { team_id: team.id, jersey_number: v.jersey_number || null, source: 'captain' });
    await audit(req.user.id, 'player_added_by_captain', 'player', rows[0].id, { team: team.name, team_id: team.id, name: `${v.first_name} ${v.last_name}`, number: v.jersey_number || null }, c);
    return rows[0];
  });
  req.flash('success', `${v.first_name} ${v.last_name} added to ${team.name}.`);
  res.redirect(`/teams/${team.id}#player-${p.id}`);
});

async function teamSpot(team, pid) {
  return db.one(
    `SELECT p.*, tr.id AS spot_id, tr.jersey_number AS team_jersey
       FROM players p JOIN season_players sp ON sp.player_id = p.id AND sp.season_id = $2
       JOIN team_rosters tr ON tr.season_player_id = sp.id AND tr.team_id = $3
      WHERE p.id = $1 LIMIT 1`,
    [pid, team.season_id, team.id]
  );
}

router.get('/teams/:id/roster/:pid/edit', requireAuth, async (req, res) => {
  const team = await managedTeam(req, res);
  if (!team) return;
  const player = await teamSpot(team, playerId(req));
  if (!player) return res.status(404).render('error', { title: 'Not found', message: `That player isn't on ${team.name}.` });
  res.render('players/roster-player', {
    title: `Edit ${player.first_name} ${player.last_name}`, team, player, errors: [], back: safeBack(req.query.back),
    values: { first_name: player.first_name, last_name: player.last_name, jersey_number: player.team_jersey || '' },
  });
});

router.post('/teams/:id/roster/:pid', requireAuth, async (req, res) => {
  const team = await managedTeam(req, res);
  if (!team) return;
  const player = await teamSpot(team, playerId(req));
  if (!player) return res.status(404).render('error', { title: 'Not found', message: `That player isn't on ${team.name}.` });
  const { v, errors } = rosterInput(req.body);
  if (errors.length) return res.status(422).render('players/roster-player', { title: `Edit ${player.first_name} ${player.last_name}`, team, player, values: v, errors, back: safeBack(req.body.back) });
  const changes = [];
  if (player.first_name !== v.first_name || player.last_name !== v.last_name) changes.push(`name ${player.first_name} ${player.last_name} → ${v.first_name} ${v.last_name}`);
  if ((player.team_jersey || '') !== v.jersey_number) changes.push(`number ${player.team_jersey ? `#${player.team_jersey}` : 'none'} → ${v.jersey_number ? `#${v.jersey_number}` : 'none'}`);
  if (changes.length) {
    await db.tx(async (c) => {
      await c.query('UPDATE players SET first_name = $1, last_name = $2, name_key = $3, updated_at = now() WHERE id = $4', [v.first_name, v.last_name, nameKey(v.first_name, v.last_name), player.id]);
      await c.query('UPDATE team_rosters SET jersey_number = $1, updated_at = now() WHERE id = $2', [v.jersey_number || null, player.spot_id]);
      await audit(req.user.id, 'player_edited_by_captain', 'player', player.id, { team: team.name, team_id: team.id, changes }, c);
    });
  }
  req.flash(changes.length ? 'success' : 'info', changes.length ? `Saved: ${changes.join('; ')}.` : 'No changes to save.');
  res.redirect(safeBack(req.body.back) || `/teams/${team.id}#player-${player.id}`);
});

// ---------- Positions (admins, raters, the team's captain) ----------

// A player's position on this team (F, D, G or blank). A goalie doesn't count toward the team's
// points, average or rules, so every change is audited.
router.post('/teams/:id/roster/:pid/position', requireAuth, async (req, res) => {
  const team = await loadTeam(req, res);
  if (!team) return;
  if (!canSetPositions(req.user, team)) {
    return res.status(403).render('error', { title: 'Not allowed', message: `Only admins, raters and ${team.name}'s captain can change positions.` });
  }
  const back = safeBack(req.body.back) || `/teams/${team.id}#player-${playerId(req)}`;
  const raw = String(req.body.position || '').trim().toUpperCase();
  if (raw && !POSITIONS[raw]) {
    req.flash('error', 'Choose F (Forward), D (Defense) or G (Goalie).');
    return res.redirect(back);
  }
  const spot = await db.one(
    `SELECT tr.id, tr.position, p.id AS player_id, p.first_name, p.last_name
       FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE tr.team_id = $1 AND p.id = $2
      ORDER BY tr.is_sub, tr.id LIMIT 1`,
    [team.id, playerId(req)]
  );
  if (!spot) {
    req.flash('error', `That player isn't on ${team.name}.`);
    return res.redirect(back);
  }
  const position = raw || null;
  const who = `${spot.first_name} ${spot.last_name}`;
  if ((spot.position || null) === position) {
    req.flash('info', `${who} is already ${position ? POSITIONS[position] : 'without a position'}.`);
    return res.redirect(back);
  }
  await db.query('UPDATE team_rosters SET position = $1, updated_at = now() WHERE id = $2', [position, spot.id]);
  await audit(req.user.id, 'position_changed', 'player', spot.player_id, { team: team.name, team_id: team.id, from: spot.position || null, to: position });
  req.flash('success', `${who}: position set to ${position ? POSITIONS[position] : 'none'} on ${team.name}.${position === 'G' ? " Goalies don't count toward the team's points." : ''}`);
  res.redirect(back);
});

module.exports = router;
module.exports.canManage = canManage;
module.exports.canSetPositions = canSetPositions;
