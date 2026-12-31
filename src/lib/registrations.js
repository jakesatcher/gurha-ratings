'use strict';

// SportsEngine registration report (CSV): one row per registration with the athlete's name and date of
// birth, then per division a "<Division> Teams" column (the team picked, or a free-agent answer) followed
// by "… Player or Goalie" columns for that division's teams. Columns are found by what they mean, not by
// exact header text, so later reports with slightly different headers still read.
//
// compare() matches the report against a season's rosters; apply() makes the changes an admin ticks.
const { parse } = require('csv-parse/sync');
const db = require('../db');
const roster = require('./roster');
const { nameKey, normalizeName, matchPlayer } = require('./identity');
const { parseBirthDate } = require('./seExport');
const { currentDivisionName, usesOldDivisionNames } = require('./levels');
const { editDistance } = require('./user-match');
const { audit } = require('./audit');

const flat = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// "TEAM 2 KING KITCHENS FM" → "KING KITCHENS FM"; "1 ACE LANDSCAPING" → "ACE LANDSCAPING"
const bareLabel = (s) => clean(s).replace(/^team\s*#?\s*\d+\s*[-:.]?\s*/i, '').replace(/^\d+\s+/, '').toUpperCase();
const words = (s) => bareLabel(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && w !== 'the');

// "HARLEY DAVIDSON C2 Player or Goalie? " → "HARLEY DAVIDSON"; "D2 Player or Goalie SLOTHS" → "SLOTHS".
function teamFromHeader(h, division) {
  let t = String(h || '').replace(/player\s*or\s*goalie\??/i, ' ').replace(/_cp\d+/gi, ' ').replace(/[?]/g, ' ');
  if (division) t = t.replace(new RegExp(`\\b${division.replace(/[^A-Z0-9]/gi, '')}\\b`, 'ig'), ' ');
  t = clean(t);
  return t && !/free\s*agent/i.test(t) ? t.toUpperCase() : '';
}

function parseRegistrations(buffer) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  let rows;
  try {
    rows = parse(text, { skip_empty_lines: true, relax_column_count: true, relax_quotes: true });
  } catch (err) {
    throw new Error(`This doesn't look like a CSV file (${err.message}).`);
  }
  if (rows.length < 2) throw new Error('The file has no registrations.');
  const header = rows[0].map(clean);
  const find = (re) => header.findIndex((h) => re.test(h));
  const col = { first: find(/first[\s_]*name/i), last: find(/last[\s_]*name/i), dob: find(/(^|[^a-z])dob([^a-z]|$)|birth/i) };
  if (col.first < 0 || col.last < 0) throw new Error('No first and last name columns found (e.g. athlete_1_first_name, athlete_1_last_name).');

  // Division groups: a "… Teams" column, then that division's "Player or Goalie" columns.
  const teamCols = header.map((h, i) => (/\bteams?\s*$/i.test(h) ? i : -1)).filter((i) => i >= 0);
  if (!teamCols.length) throw new Error('No "<Division> Teams" columns found (e.g. "D2 Teams").');
  const groups = teamCols.map((i, g) => ({
    col: i,
    division: flat(header[i].replace(/\bteams?\s*$/i, '')) || null,
    posCols: header.map((h, j) => j).filter((j) => j > i && j < (teamCols[g + 1] ?? header.length) && /player\s*or\s*goalie/i.test(header[j])),
  }));

  const problems = [];
  const people = new Map(); // nameKey|dob → person
  let registrations = 0;
  rows.slice(1).forEach((r, idx) => {
    const rowNo = idx + 2;
    const name = normalizeName(clean(r[col.first]), clean(r[col.last]));
    if (!name.first_name || !name.last_name) {
      if (r.some((v) => clean(v))) problems.push(`Row ${rowNo}: missing first or last name`);
      return;
    }
    const dobRaw = col.dob >= 0 ? clean(r[col.dob]) : '';
    const birth = dobRaw ? parseBirthDate(dobRaw) : null;
    if (dobRaw && !birth) problems.push(`Row ${rowNo} (${name.first_name} ${name.last_name}): unrecognised date of birth "${dobRaw}"`);
    const key = `${nameKey(name.first_name, name.last_name)}|${birth || ''}`;
    if (!people.has(key)) people.set(key, { first_name: name.first_name, last_name: name.last_name, birth_date: birth, regs: [] });
    const person = people.get(key);
    for (const g of groups) {
      let team = clean(r[g.col]);
      const answers = g.posCols.filter((j) => clean(r[j])).map((j) => ({ header: header[j], value: clean(r[j]) }));
      if (!team && answers.length) {
        // No team picked, but a team's "Player or Goalie" question answered: that column names the team.
        const named = [...new Set(answers.map((a) => teamFromHeader(a.header, g.division)).filter(Boolean))];
        const fromHeader = named.length === 1 ? named[0] : '';
        if (!fromHeader) {
          problems.push(`Row ${rowNo} (${name.first_name} ${name.last_name}): answered Player or Goalie in ${g.division}${named.length ? ` for ${named.join(', ')}` : ''} without picking a team; not counted there`);
          continue;
        }
        team = fromHeader;
        problems.push(`Row ${rowNo} (${name.first_name} ${name.last_name}): no ${g.division} team picked; using ${fromHeader} from the Player or Goalie answer`);
      }
      if (!team) continue;
      const freeAgent = /free\s*agent/i.test(team);
      const label = freeAgent ? 'FREE AGENT' : bareLabel(team);
      // The answer for this team: the column naming it, else the only one answered.
      const mine = answers.find((a) => words(label).every((w) => flat(a.header).includes(flat(w)))) || answers[0];
      const role = !mine ? null : /goal/i.test(mine.value) ? 'G' : /player|skater/i.test(mine.value) ? 'P' : null;
      if (person.regs.some((x) => x.division === g.division && x.label === label)) continue; // same registration twice
      person.regs.push({ division: g.division, label, freeAgent, role, row: rowNo });
      registrations++;
    }
  });
  const list = [...people.values()].filter((p) => p.regs.length);
  const labels = new Map();
  for (const p of list) for (const x of p.regs) {
    const k = `${x.division}|${x.label}`;
    if (!labels.has(k)) labels.set(k, { division: x.division, label: x.label, freeAgent: x.freeAgent, count: 0, goalies: 0 });
    labels.get(k).count++;
    if (x.role === 'G') labels.get(k).goalies++;
  }
  return {
    rowCount: rows.length - 1,
    registrations,
    divisions: groups.map((g) => g.division),
    people: list,
    labels: [...labels.values()].sort((a, b) => groups.findIndex((g) => g.division === a.division) - groups.findIndex((g) => g.division === b.division) || a.freeAgent - b.freeAgent || a.label.localeCompare(b.label)),
    problems,
  };
}

// Which season team each report label means: a saved choice, else the only team in that league whose
// name fits (same name without numbers, or every word of one in the other, allowing one typo per word),
// else (byRoster) the team in that league already holding most of the label's registered players.
async function resolveTeams(season, parsed, client = db, byRoster = null) {
  const teams = (await client.query('SELECT id, name, division FROM teams WHERE season_id = $1 ORDER BY lower(name)', [season.id])).rows;
  const convert = season.division_names === 'current' && usesOldDivisionNames(parsed.divisions);
  const fileDiv = (d) => flat(convert ? currentDivisionName(d) : d);
  const saved = new Map((await client.query('SELECT division, label, team_id FROM registration_team_map WHERE season_id = $1', [season.id])).rows.map((m) => [`${m.division}|${m.label}`, m.team_id]));
  const near = (a, b) => a === b || (a.length >= 3 && b.length >= 3 && editDistance(a, b) <= 1);
  const within = (xs, ys) => xs.length > 0 && xs.every((x) => ys.some((y) => near(x, y)));
  const out = new Map();
  for (const l of parsed.labels) {
    if (l.freeAgent) continue;
    const k = `${l.division}|${l.label}`;
    const savedTeam = saved.has(k) && teams.find((t) => t.id === saved.get(k));
    if (savedTeam) {
      out.set(k, { team: savedTeam, how: 'saved' });
      continue;
    }
    const inLeague = teams.filter((t) => flat(t.division) === fileDiv(l.division));
    const lw = words(l.label);
    const pick = (pool) => {
      const exact = pool.filter((t) => flat(bareLabel(t.name)) === flat(l.label));
      if (exact.length === 1) return exact[0];
      const fits = pool.filter((t) => within(lw, words(t.name)) || within(words(t.name), lw));
      return fits.length === 1 ? fits[0] : null;
    };
    const team = pick(inLeague) || (inLeague.length ? null : pick(teams));
    if (team) {
      out.set(k, { team, how: 'auto' });
      continue;
    }
    // A renamed team ("WARRIORS" is now Goons): the team that already has most of these registered players.
    const r = byRoster && byRoster(l, inLeague.length ? inLeague : teams);
    out.set(k, r ? { team: r.team, how: 'roster', share: r.share } : { team: null, how: null });
  }
  return { teams, map: out };
}

async function saveTeamChoices(season, choices, userId) {
  await db.tx(async (c) => {
    for (const [k, teamId] of Object.entries(choices)) {
      const [division, ...rest] = k.split('|');
      const label = rest.join('|');
      if (!teamId) {
        await c.query('DELETE FROM registration_team_map WHERE season_id = $1 AND division = $2 AND label = $3', [season.id, division, label]);
        continue;
      }
      const t = (await c.query('SELECT id FROM teams WHERE id = $1 AND season_id = $2', [teamId, season.id])).rows[0];
      if (!t) continue;
      await c.query(
        `INSERT INTO registration_team_map (season_id, division, label, team_id, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (season_id, division, label) DO UPDATE SET team_id = EXCLUDED.team_id, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [season.id, division, label, t.id, userId]
      );
    }
    await audit(userId, 'registration_teams_matched', 'season', season.id, { choices }, c);
  });
}

// Compares the report with the season's rosters. Every suggested change has a stable id, so the review
// page can list them with checkboxes and apply() can redo the comparison and make just those.
async function compare(season, parsed, client = db) {
  const matches = [];
  for (const person of parsed.people) matches.push(await matchPlayer(client, { ...person, seasonId: season.id }));
  const spots = (await client.query(
    `SELECT tr.id, tr.team_id, tr.position, tr.source, sp.player_id, p.first_name, p.last_name, p.added_by
       FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id JOIN players p ON p.id = sp.player_id
      WHERE sp.season_id = $1 AND tr.team_id IS NOT NULL AND p.active`,
    [season.id]
  )).rows;
  const spotOf = new Map(spots.map((s) => [`${s.player_id}|${s.team_id}`, s]));
  // At least half of the label's matched registrants (and 3+) on one team, well ahead of any other.
  const byRoster = (l, pool) => {
    const ids = parsed.people.map((p, i) => (p.regs.some((x) => x.division === l.division && x.label === l.label) && matches[i].player ? matches[i].player.id : null)).filter(Boolean);
    if (ids.length < 3) return null;
    const counts = pool.map((t) => ({ team: t, n: ids.filter((pid) => spotOf.has(`${pid}|${t.id}`)).length })).sort((a, b) => b.n - a.n);
    const [best, next] = counts;
    if (!best || best.n < 3 || best.n * 2 < ids.length || (next && next.n * 2 > best.n)) return null;
    return { team: best.team, share: `${best.n} of ${ids.length}` };
  };
  const { teams, map } = await resolveTeams(season, parsed, client, byRoster);
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const changes = { create: [], add: [], goalie: [], skater: [], unregistered: [] };
  const ok = [];
  const freeAgents = [];
  const unmapped = [];
  const registeredOn = new Set(); // player_id|team_id
  const perTeam = new Map(teams.map((t) => [t.id, { team: t, registered: 0, onRoster: 0, goalies: 0 }]));
  const ambiguous = [];
  for (let pi = 0; pi < parsed.people.length; pi++) {
    const person = parsed.people[pi];
    const m = matches[pi];
    const player = m.player;
    if (!player && m.ambiguous.length) ambiguous.push({ pi, name: `${person.first_name} ${person.last_name}` });
    const who = { pi, name: `${person.first_name} ${person.last_name}`, player_id: player ? player.id : null, how: m.how };
    for (const reg of person.regs) {
      if (reg.freeAgent) {
        const teamsNow = player ? spots.filter((s) => s.player_id === player.id).map((s) => teamById.get(s.team_id)).filter(Boolean).map((t) => t.name) : [];
        freeAgents.push({ ...who, division: reg.division, role: reg.role, teamsNow });
        continue;
      }
      const resolved = map.get(`${reg.division}|${reg.label}`);
      if (!resolved || !resolved.team) {
        unmapped.push({ ...who, division: reg.division, label: reg.label });
        continue;
      }
      const team = resolved.team;
      const pt = perTeam.get(team.id);
      pt.registered++;
      if (reg.role === 'G') pt.goalies++;
      const item = { ...who, team_id: team.id, team: team.name, role: reg.role };
      if (!player) {
        changes.create.push({ ...item, id: `create|${pi}|${team.id}` });
        continue;
      }
      registeredOn.add(`${player.id}|${team.id}`);
      const spot = spotOf.get(`${player.id}|${team.id}`);
      if (!spot) {
        changes.add.push({ ...item, id: `add|${pi}|${team.id}` });
        continue;
      }
      ok.push({ ...item, spot_id: spot.id, copied: spot.source === 'copy' });
      if (reg.role === 'G' && spot.position !== 'G') changes.goalie.push({ ...item, spot_id: spot.id, id: `goalie|${spot.id}` });
      if (reg.role === 'P' && spot.position === 'G') changes.skater.push({ ...item, spot_id: spot.id, id: `skater|${spot.id}` });
    }
  }
  const mappedTeams = new Set([...map.values()].filter((v) => v.team).map((v) => v.team.id));
  for (const s of spots) {
    if (!mappedTeams.has(s.team_id) || s.added_by) continue;
    perTeam.get(s.team_id).onRoster++;
    if (!registeredOn.has(`${s.player_id}|${s.team_id}`)) {
      changes.unregistered.push({ id: `remove|${s.id}`, spot_id: s.id, player_id: s.player_id, name: `${s.first_name} ${s.last_name}`, team_id: s.team_id, team: teamById.get(s.team_id).name, goalie: s.position === 'G' });
    }
  }
  const byTeam = (a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name);
  for (const k of Object.keys(changes)) changes[k].sort(byTeam);
  const multiTeam = parsed.people.filter((p) => p.regs.filter((r) => !r.freeAgent).length > 1).length;
  return {
    teams,
    map,
    changes,
    ok,
    freeAgents: freeAgents.sort((a, b) => String(a.division).localeCompare(String(b.division)) || a.name.localeCompare(b.name)),
    unmapped,
    ambiguous,
    multiTeam,
    perTeam: [...perTeam.values()].filter((t) => mappedTeams.has(t.team.id)).sort((a, b) => String(a.team.division).localeCompare(String(b.team.division)) || a.team.name.localeCompare(b.team.name)),
  };
}

// Makes the ticked changes (ids from compare()). Registered players already on their team have their
// carried-over spot confirmed (clears "Not on current roster"). Ratings are never touched.
async function apply(season, parsed, selected, userId) {
  const pick = new Set(selected);
  return db.tx(async (c) => {
    const cmp = await compare(season, parsed, c);
    const done = { created: 0, added: 0, goalies: 0, skaters: 0, removed: 0, confirmed: 0 };
    const createdFor = new Map(); // person index → player id
    const place = async (playerId, it) => {
      const spId = await roster.ensureSeasonPlayer(c, season.id, playerId, 'sportsengine');
      await roster.upsertMembership(c, spId, { team_id: it.team_id, position: it.role === 'G' ? 'G' : null, source: 'sportsengine' });
    };
    for (const it of cmp.changes.create) {
      if (!pick.has(it.id)) continue;
      const person = parsed.people[it.pi];
      let pid = createdFor.get(it.pi);
      if (!pid) {
        pid = (await c.query(
          `INSERT INTO players (first_name, last_name, name_key, birth_date, source) VALUES ($1, $2, $3, $4, 'sportsengine') RETURNING id`,
          [person.first_name, person.last_name, nameKey(person.first_name, person.last_name), person.birth_date]
        )).rows[0].id;
        createdFor.set(it.pi, pid);
        done.created++;
      }
      await place(pid, it);
      done.added++;
    }
    for (const it of cmp.changes.add) {
      if (!pick.has(it.id)) continue;
      await c.query('UPDATE players SET birth_date = coalesce(birth_date, $1), updated_at = now() WHERE id = $2', [parsed.people[it.pi].birth_date, it.player_id]);
      await place(it.player_id, it);
      done.added++;
    }
    for (const it of cmp.changes.goalie) {
      if (!pick.has(it.id)) continue;
      await c.query(`UPDATE team_rosters SET position = 'G', updated_at = now() WHERE id = $1`, [it.spot_id]);
      done.goalies++;
    }
    for (const it of cmp.changes.skater) {
      if (!pick.has(it.id)) continue;
      await c.query(`UPDATE team_rosters SET position = NULL, updated_at = now() WHERE id = $1 AND position = 'G'`, [it.spot_id]);
      done.skaters++;
    }
    const removed = cmp.changes.unregistered.filter((it) => pick.has(it.id));
    if (removed.length) {
      const { rows } = await c.query('DELETE FROM team_rosters WHERE id = ANY($1::int[]) RETURNING season_player_id', [removed.map((r) => r.spot_id)]);
      for (const spId of new Set(rows.map((r) => r.season_player_id))) await roster.upsertMembership(c, spId, { team_id: null, source: 'manual' });
      done.removed = rows.length;
    }
    const copied = cmp.ok.filter((o) => o.copied).map((o) => o.spot_id);
    if (copied.length) done.confirmed = (await c.query(`UPDATE team_rosters SET source = 'sportsengine', updated_at = now() WHERE id = ANY($1::int[]) AND source = 'copy'`, [copied])).rowCount;
    await audit(userId, 'registrations_applied', 'season', season.id, done, c);
    return done;
  });
}

// A team renamed on the site: registration reports may keep the old name, so remember it as a match.
async function rememberRename(client, team, newName, userId) {
  const old = bareLabel(team.name);
  if (!team.division || !old || old === bareLabel(newName)) return;
  await client.query(
    `INSERT INTO registration_team_map (season_id, division, label, team_id, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (season_id, division, label) DO NOTHING`,
    [team.season_id, flat(team.division), old, team.id, userId]
  );
}

module.exports = { rememberRename, parseRegistrations, resolveTeams, saveTeamChoices, compare, apply, bareLabel };
