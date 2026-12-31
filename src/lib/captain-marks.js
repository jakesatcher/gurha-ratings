'use strict';

// Captain marks on rosters (C = captain, A = assistant captain), and the captain *account* that goes
// with a C: the player's own sign-in, found by name, gets captain access to the team (add players, edit
// names and numbers). No email lookup needed. If the player has no account yet, they get access when
// their player account is approved. Assistant captains (A) get the same access as the captain.
const db = require('../db');
const { buildMatcher } = require('./user-match');
const { audit } = require('./audit');

// Approved player/captain accounts whose name is this player's name.
async function accountsFor(client, player) {
  const match = buildMatcher([player]);
  const users = (await client.query(
    `SELECT id, name, email, role, captain_team_id FROM users
      WHERE status = 'approved' AND can_login AND role IN ('player', 'captain')`
  )).rows;
  return users.filter((u) => match(u.name).status === 'match');
}

async function grant(client, user, team, actorId, assignedBy = 'an admin') {
  if (user.role === 'captain' && user.captain_team_id === team.id) return null;
  const previous = user.role === 'captain' && user.captain_team_id
    ? (await client.query('SELECT name FROM teams WHERE id = $1', [user.captain_team_id])).rows[0]
    : null;
  await client.query(`UPDATE users SET role = 'captain', captain_team_id = $1, updated_at = now() WHERE id = $2`, [team.id, user.id]);
  await audit(actorId, 'captain_assigned', 'user', user.id, { team: team.name, team_id: team.id, previous_team: previous && previous.name, via: 'roster' }, client);
  if (user.email) {
    const mailer = require('./mailer');
    mailer.sendQuietly({ to: user.email, userId: user.id, ...require('./emails').captainAssigned({ name: user.name, team: team.name, assignedBy }) });
  }
  return { user, previous };
}

async function revoke(client, player, team, actorId) {
  for (const u of await accountsFor(client, player)) {
    if (u.role === 'captain' && u.captain_team_id === team.id) {
      await client.query(`UPDATE users SET role = 'player', captain_team_id = NULL, updated_at = now() WHERE id = $1`, [u.id]);
      await audit(actorId, 'captain_removed', 'user', u.id, { team: team.name, team_id: team.id, via: 'roster' }, client);
    }
  }
}

// Sets a player's mark on a team ('C', 'A' or null). A new captain replaces the old one (who loses
// captain access). Returns { message } for the flash.
async function setMark(team, playerId, mark, actor) {
  return db.tx(async (c) => {
    const spot = (await c.query(
      `SELECT tr.id, tr.captain_role, p.id AS player_id, p.first_name, p.last_name, p.name_key
         FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
        WHERE tr.team_id = $1 AND p.id = $2`,
      [team.id, playerId]
    )).rows[0];
    if (!spot) return { error: `That player isn't on ${team.name}.` };
    const who = `${spot.first_name} ${spot.last_name}`;
    if (spot.captain_role === mark) return { message: `${who} is already ${mark === 'C' ? 'captain' : mark === 'A' ? 'an assistant captain' : 'unmarked'}.` };
    const notes = [];
    if (mark === 'C') {
      const old = (await c.query(
        `SELECT tr.id, p.id AS player_id, p.first_name, p.last_name, p.name_key FROM team_rosters tr
           JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
          WHERE tr.team_id = $1 AND tr.captain_role = 'C' AND tr.id <> $2`,
        [team.id, spot.id]
      )).rows[0];
      if (old) {
        await c.query('UPDATE team_rosters SET captain_role = NULL, updated_at = now() WHERE id = $1', [old.id]);
        await revoke(c, old, team, actor.id);
        notes.push(`${old.first_name} ${old.last_name} is no longer captain.`);
      }
    }
    // Losing the mark (not switching C ↔ A) ends the account's captain access.
    if (spot.captain_role && !mark) await revoke(c, spot, team, actor.id);
    await c.query('UPDATE team_rosters SET captain_role = $1, updated_at = now() WHERE id = $2', [mark, spot.id]);
    await audit(actor.id, 'captain_mark_set', 'team', team.id, { player_id: spot.player_id, mark, previous: spot.captain_role }, c);
    let message = mark === 'C' ? `${who} is now captain of ${team.name}.` : mark === 'A' ? `${who} is now an assistant captain of ${team.name}.` : `${who} is no longer ${spot.captain_role === 'C' ? 'captain' : 'an assistant captain'} of ${team.name}.`;
    if (mark) {
      const accounts = await accountsFor(c, spot);
      if (accounts.length === 1) {
        const g = await grant(c, accounts[0], team, actor.id, actor.name);
        if (g) notes.push(`Their account (${accounts[0].name}) can now manage the roster${g.previous ? ` (no longer captain of ${g.previous.name})` : ''}.`);
      } else if (accounts.length > 1) {
        notes.push(`Several accounts use the name ${who}, so captain access wasn't given automatically: use "Give captain access by email" below.`);
      } else {
        notes.push(`${who} doesn't have a player account yet. They'll get captain access when they create one with the same name.`);
      }
    }
    return { message: [message, ...notes].join(' ') };
  });
}

// A newly approved player account: if a team in the current season has this person marked captain or
// assistant captain, give the account captain access to that team.
async function grantPendingCaptain(userId) {
  const user = await db.one(`SELECT id, name, email, role, captain_team_id, status FROM users WHERE id = $1`, [userId]);
  if (!user || user.status !== 'approved' || user.role !== 'player') return null;
  const spots = await db.many(
    `SELECT t.id, t.name, p.id AS player_id, p.first_name, p.last_name, p.name_key
       FROM team_rosters tr JOIN teams t ON t.id = tr.team_id JOIN seasons s ON s.id = t.season_id AND s.is_current
       JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE tr.captain_role IN ('C', 'A')`
  );
  const mine = spots.filter((s) => buildMatcher([s])(user.name).status === 'match');
  if (mine.length !== 1) return null;
  return db.tx((c) => grant(c, user, mine[0], user.id, 'GURHA'));
}

// Captain accounts given by email (before roster marks existed, or for a name that differs): mark the
// team's matching player (C if the team has no captain marked yet, else A). Safe to run on every start.
async function backfillMarks() {
  const caps = await db.many(`SELECT id, name, captain_team_id FROM users WHERE role = 'captain' AND captain_team_id IS NOT NULL`);
  for (const u of caps) await markFromAccount(db, u, u.captain_team_id);
}

async function markFromAccount(client, user, teamId) {
  const has = (await client.query(`SELECT 1 FROM team_rosters WHERE team_id = $1 AND captain_role = 'C'`, [teamId])).rows[0];
  const players = (await client.query(
    `SELECT tr.id, p.id AS pid, p.first_name, p.last_name, p.name_key FROM team_rosters tr
       JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id WHERE tr.team_id = $1`,
    [teamId]
  )).rows.map((r) => ({ ...r, id: r.id }));
  const m = buildMatcher(players)(user.name);
  // Marked C when the team has no captain yet, else A; a player who already has a mark keeps it.
  if (m.status === 'match' && m.players.length === 1) {
    await client.query(`UPDATE team_rosters SET captain_role = $2, updated_at = now() WHERE id = $1 AND captain_role IS NULL`, [m.players[0].id, has ? 'A' : 'C']);
  }
}

// An account's captain access was removed by email: clear the matching player's C or A on that team.
async function clearMarkForAccount(client, user, teamId) {
  const rows = (await client.query(
    `SELECT tr.id, p.first_name, p.last_name, p.name_key FROM team_rosters tr
       JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE tr.team_id = $1 AND tr.captain_role IS NOT NULL`,
    [teamId]
  )).rows;
  const m = buildMatcher(rows)(user.name);
  if (m.status === 'match') await client.query('UPDATE team_rosters SET captain_role = NULL, updated_at = now() WHERE id = ANY($1::int[])', [m.players.map((p) => p.id)]);
}

module.exports = { setMark, grantPendingCaptain, backfillMarks, markFromAccount, clearMarkForAccount };
