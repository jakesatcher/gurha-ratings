'use strict';

// Season-scoped player queries. A "roster row" is a person merged with their season entry:
// p.* plus season_player_id, season_id, level_override(_note), the primary team spot
// (team_id, team, division, jersey_number, is_sub), position, and `memberships`: every team
// spot that season (a player can be on several teams, e.g. as a sub).
const db = require('../db');
const { currentDivisionName } = require('./levels');

const ROSTER_SELECT = `
  SELECT p.*, sp.id AS season_player_id, sp.season_id, sp.level_override, sp.level_override_note,
         sp.points_override, sp.points_override_note, sp.points_override_by, sp.points_override_at,
         sp.carried_points, sp.carried_from_season_id, cf.name AS carried_from_name,
         sp.review_closed_at, sp.review_closed_by, sp.review_note, sp.review_signature,
         pr.team_id, pr.team, pr.division, pr.jersey_number, pr.is_sub,
         (SELECT tr.position FROM team_rosters tr WHERE tr.season_player_id = sp.id AND tr.position IS NOT NULL
           ORDER BY tr.is_sub, tr.id LIMIT 1) AS position,
         coalesce(ms.memberships, '[]'::json) AS memberships
    FROM season_players sp
    JOIN players p ON p.id = sp.player_id
    LEFT JOIN seasons cf ON cf.id = sp.carried_from_season_id
    LEFT JOIN LATERAL (
      SELECT tr.team_id, t.name AS team, t.division, tr.jersey_number, tr.is_sub
        FROM team_rosters tr LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.season_player_id = sp.id
       ORDER BY tr.is_sub, (tr.team_id IS NULL), tr.id
       LIMIT 1
    ) pr ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object('id', tr.id, 'team_id', tr.team_id, 'team', t.name, 'division', t.division,
                                        'jersey_number', tr.jersey_number, 'position', tr.position, 'is_sub', tr.is_sub,
                                        'registration_id', tr.registration_id)
                      ORDER BY tr.is_sub, t.name) AS memberships
        FROM team_rosters tr LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.season_player_id = sp.id
    ) ms ON true`;

async function listSeasons() {
  return db.many('SELECT * FROM seasons ORDER BY coalesce(start_date, created_at::date) DESC, id DESC');
}

// Middleware: picks the season the signed-in user is viewing (session choice → current → newest).
// Archived seasons are for admins only: everyone else always sees the current (or newest live) season,
// and a remembered choice of an archived season is dropped.
async function loadSeason(req, res, next) {
  req.season = null;
  res.locals.season = null;
  res.locals.seasons = [];
  if (!req.user) return next();
  const admin = req.user.role === 'admin';
  const seasons = await listSeasons();
  const live = seasons.filter((s) => !s.archived_at);
  let chosen = seasons.find((s) => s.id === req.session.seasonId) || null;
  if (chosen && chosen.archived_at && !admin) {
    delete req.session.seasonId;
    chosen = null;
  }
  const season = chosen || live.find((s) => s.is_current) || live[0] || (admin ? seasons[0] : null) || null;
  req.season = season;
  res.locals.season = season;
  // Admins can pick archived seasons too (marked "archived"); everyone else only live ones.
  res.locals.seasons = admin ? seasons : live;
  next();
}

// The same team (by name) in the current season, for links to a team in an archived season.
async function currentTwin(team) {
  return db.one(
    `SELECT t.* FROM teams t JOIN seasons s ON s.id = t.season_id
      WHERE s.is_current AND s.archived_at IS NULL AND lower(t.name) = lower($1) LIMIT 1`,
    [team.name]
  );
}

async function seasonPlayer(seasonId, playerId, client = db) {
  const { rows } = await client.query(`${ROSTER_SELECT} WHERE sp.season_id = $1 AND sp.player_id = $2`, [seasonId, playerId]);
  return rows[0] || null;
}

async function seasonTeams(seasonId) {
  return db.many(
    `SELECT t.*, (SELECT count(*) FROM team_rosters tr WHERE tr.team_id = t.id)::int AS player_count
       FROM teams t WHERE t.season_id = $1 ORDER BY lower(t.name)`,
    [seasonId]
  );
}

const ON_TEAM = (cond) =>
  `EXISTS (SELECT 1 FROM team_rosters tr LEFT JOIN teams t ON t.id = tr.team_id WHERE tr.season_player_id = sp.id AND ${cond})`;

// Season roster search used by the players page. Each person appears once.
async function searchRoster(seasonId, { q, teamId, position, includeInactive } = {}) {
  const where = ['sp.season_id = $1'];
  const params = [seasonId];
  if (!includeInactive) where.push('p.active');
  if (q) {
    params.push(`%${q.toLowerCase()}%`);
    const i = params.length;
    let clause = `lower(p.first_name || ' ' || p.last_name) LIKE $${i} OR lower(p.last_name || ', ' || p.first_name) LIKE $${i}
                  OR ${ON_TEAM(`(lower(coalesce(t.name, '')) LIKE $${i} OR lower(coalesce(t.division, '')) LIKE $${i})`)}`;
    if (/^#?\d{1,3}$/.test(q)) {
      params.push(q.replace('#', ''));
      clause += ` OR ${ON_TEAM(`tr.jersey_number = $${params.length}`)}`;
    }
    where.push(`(${clause})`);
  }
  if (teamId) {
    params.push(Number(teamId) || 0);
    where.push(ON_TEAM(`tr.team_id = $${params.length}`));
  }
  if (['F', 'D', 'G'].includes(position)) {
    params.push(position);
    where.push(ON_TEAM(`tr.position = $${params.length}`));
  }
  return db.many(`${ROSTER_SELECT} WHERE ${where.join(' AND ')} ORDER BY lower(p.last_name), lower(p.first_name) LIMIT 2000`, params);
}

// "Carried over but not on the current roster": a spot copied from the previous season (source 'copy')
// that no roster import has listed since, once this season has had a roster import. An import that
// lists the player confirms the spot; an admin can also keep it ('kept') or take it off the team.
const ROSTER_IMPORTED = (seasonExpr) =>
  `EXISTS (SELECT 1 FROM team_rosters ix JOIN season_players isp ON isp.id = ix.season_player_id
            WHERE isp.season_id = ${seasonExpr} AND ix.source IN ('sportsengine', 'import'))`;

async function rosterImported(seasonId, client = db) {
  return (await client.query(`SELECT ${ROSTER_IMPORTED('$1')} AS yes`, [seasonId])).rows[0].yes;
}

// Every flagged spot in a season, for the season page and the import result.
async function notOnRoster(seasonId, client = db) {
  const { rows } = await client.query(
    `SELECT tr.id, tr.team_id, t.name AS team, t.division, p.id AS player_id, p.first_name, p.last_name,
            cf.name AS carried_from_name
       FROM team_rosters tr
       JOIN season_players sp ON sp.id = tr.season_player_id
       JOIN players p ON p.id = sp.player_id
       LEFT JOIN teams t ON t.id = tr.team_id
       LEFT JOIN seasons cf ON cf.id = sp.carried_from_season_id
      WHERE sp.season_id = $1 AND tr.source = 'copy' AND p.active AND ${ROSTER_IMPORTED('$1')}
      ORDER BY t.division NULLS LAST, lower(t.name) NULLS LAST, lower(p.last_name), lower(p.first_name)`,
    [seasonId]
  );
  return rows;
}

// Players on one team, with that team's jersey number and sub flag (regulars first).
async function teamRoster(teamId) {
  return db.many(
    `SELECT r.*, tr.jersey_number AS team_jersey, tr.is_sub AS team_is_sub, tr.position AS team_position, tr.captain_role AS team_captain,
            (tr.source = 'copy' AND ${ROSTER_IMPORTED('r.season_id')}) AS not_on_roster
       FROM (${ROSTER_SELECT}) r
       JOIN team_rosters tr ON tr.season_player_id = r.season_player_id AND tr.team_id = $1
      WHERE r.active
      ORDER BY tr.is_sub, NULLIF(regexp_replace(coalesce(tr.jersey_number, ''), '\\D', '', 'g'), '')::int NULLS LAST, lower(r.last_name)`,
    [teamId]
  );
}

// Finds or creates a team in a season, matching by external id then name. oldNames: the division
// comes from SportsEngine (old level names); a season that uses today's names gets it converted.
async function findOrCreateTeam(client, seasonId, { name, division, external_id, oldNames = false, anyLeague = true }) {
  if (!name) return null;
  if (oldNames && division) {
    const { rows } = await client.query('SELECT division_names FROM seasons WHERE id = $1', [seasonId]);
    if (rows[0] && rows[0].division_names === 'current') division = currentDivisionName(division);
  }
  let team = null;
  if (external_id) {
    team = (await client.query('SELECT * FROM teams WHERE season_id = $1 AND external_id = $2', [seasonId, external_id])).rows[0];
  }
  if (!team) {
    team = (await client.query('SELECT * FROM teams WHERE season_id = $1 AND lower(name) = lower($2)', [seasonId, name])).rows[0];
  }
  if (!team) {
    // SportsEngine puts a schedule number in front of team names that can change between exports
    // ("3 ACE LANDSCAPING" → "1 ACE LANDSCAPING"), and admins may type the name without it ("Smoke Show").
    // Same name without the number = same team: in the same league first, else (anyLeague) the only one
    // in the season. Callers turn anyLeague off for names that are on more than one team in their file.
    const { rows } = await client.query(
      `SELECT * FROM teams WHERE season_id = $1
          AND regexp_replace(lower(trim(name)), '^[0-9]+\\s+', '') = regexp_replace(lower(trim($2)), '^[0-9]+\\s+', '')`,
      [seasonId, name]
    );
    const same = rows.filter((t) => division && t.division === division);
    team = same.length === 1 ? same[0] : anyLeague && rows.length === 1 ? rows[0] : null;
  }
  if (!team) {
    return (
      await client.query('INSERT INTO teams (season_id, name, division, external_id) VALUES ($1, $2, $3, $4) RETURNING *', [
        seasonId,
        name,
        division || null,
        external_id || null,
      ])
    ).rows[0];
  }
  // Keep a name an admin typed ("Goons", "Smoke Show") when the file only differs by its number or capitals;
  // take the file's name for SportsEngine-style names (all capitals) and for a real rename.
  const bare = (n) => String(n || '').trim().toLowerCase().replace(/^[0-9]+\s+/, '');
  const newName = bare(name) !== bare(team.name) || team.name === team.name.toUpperCase() ? name : team.name;
  // SportsEngine team IDs change every season: store the file's, so later lookups find this team by it.
  if ((division && division !== team.division) || (external_id && external_id !== team.external_id) || newName !== team.name) {
    team = (
      await client.query(
        `UPDATE teams SET name = $1, division = coalesce($2, division), external_id = coalesce($3, external_id), updated_at = now()
          WHERE id = $4 RETURNING *`,
        [newName, division || null, external_id || null, team.id]
      )
    ).rows[0];
  }
  return team;
}

// Puts a person in a season (idempotent). Returns the season_players id.
async function ensureSeasonPlayer(client, seasonId, playerId, source = 'manual') {
  const { rows } = await client.query(
    `INSERT INTO season_players (season_id, player_id, source) VALUES ($1, $2, $3)
     ON CONFLICT (season_id, player_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [seasonId, playerId, source]
  );
  return rows[0].id;
}

// Adds or updates one team spot. Imported blanks never erase existing values, and a regular spot
// wins over a sub spot on the same team. Without a team, a team-less spot is kept only while the
// player has no team at all that season.
async function upsertMembership(client, seasonPlayerId, { team_id, jersey_number, position, is_sub = false, registration_id, source = 'manual' }) {
  if (!team_id) {
    await client.query(
      `INSERT INTO team_rosters (season_player_id, team_id, jersey_number, position, is_sub, registration_id, source)
       SELECT $1, NULL, $2, $3, $4, $5, $6 WHERE NOT EXISTS (SELECT 1 FROM team_rosters WHERE season_player_id = $1)`,
      [seasonPlayerId, jersey_number || null, position || null, Boolean(is_sub), registration_id || null, source]
    );
    return;
  }
  await client.query('DELETE FROM team_rosters WHERE season_player_id = $1 AND team_id IS NULL', [seasonPlayerId]);
  await client.query(
    `INSERT INTO team_rosters (season_player_id, team_id, jersey_number, position, is_sub, registration_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (season_player_id, (coalesce(team_id, 0))) DO UPDATE SET
       jersey_number = coalesce(EXCLUDED.jersey_number, team_rosters.jersey_number),
       position = coalesce(EXCLUDED.position, team_rosters.position),
       is_sub = team_rosters.is_sub AND EXCLUDED.is_sub,
       registration_id = coalesce(EXCLUDED.registration_id, team_rosters.registration_id),
       source = CASE WHEN team_rosters.source = 'copy' THEN EXCLUDED.source ELSE team_rosters.source END,
       updated_at = now()`,
    [seasonPlayerId, team_id, jersey_number || null, position || null, Boolean(is_sub), registration_id || null, source]
  );
}

module.exports = {
  currentTwin,
  rosterImported,
  notOnRoster,
  ROSTER_SELECT,
  listSeasons,
  loadSeason,
  seasonPlayer,
  seasonTeams,
  searchRoster,
  teamRoster,
  findOrCreateTeam,
  ensureSeasonPlayer,
  upsertMembership,
};
