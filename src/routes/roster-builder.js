'use strict';

// Roster builder: a modeling tool. Pick a team, then add or remove players (season players, or a
// hypothetical player at a chosen level) to see how the team's Score and average per player would
// change. Nothing here changes a roster. Print the page or download the model as CSV at any time.
//   GET  /roster-builder[?team=<id>]       the page (a captain starts on their own team)
//   POST /roster-builder/export.csv        the model as CSV (form field `model`: JSON, see below)
const express = require('express');
const roster = require('../lib/roster');
const R = require('../lib/ratings');
const TS = require('../lib/teamscore');
const levels = require('../lib/levels');
const { toCsv } = require('../lib/csv');
const { jsonForScript } = require('../lib/json-script');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
const MAX_ENTRIES = 80;

// Everything the page needs for the selected season: teams (with caps) and every active player's
// final rating and team spots.
async function seasonModel(season) {
  const [players, teams, caps, rules, exceptions] = await Promise.all([
    roster.searchRoster(season.id),
    roster.seasonTeams(season.id),
    TS.capsFor(season.id),
    TS.rulesFor(season.id),
    TS.exceptionsFor(season.id),
  ]);
  const summaries = await R.summariesForPlayers(players, season.id);
  return {
    players,
    summaries,
    teams: teams.map((t) => {
      const c = caps(t.division);
      const r = rules(t.division);
      return {
        id: t.id, name: t.name, division: t.division || null, cap: c ? c.cap : null,
        size: c ? c.rosterSize : TS.ROSTER_SIZE, per: c ? c.perPlayer : null,
        rules: r ? { mx: r.maxRating, tr: r.topRating, mt: r.maxTop } : null,
        ex: [...exceptions(t.id).keys()],
      };
    }),
  };
}

const playerName = (p) => `${p.last_name}, ${p.first_name}`;

router.get('/roster-builder', requireAuth, async (req, res) => {
  if (!req.season) return res.render('error', { title: 'No season', message: 'There is no season yet.' });
  const { players, summaries, teams } = await seasonModel(req.season);
  const asked = Number(req.query.team) || null;
  const own = req.user.captain_team_id || null;
  const start = teams.find((t) => t.id === asked) || teams.find((t) => t.id === own) || null;
  const data = {
    season: req.season.name,
    seasonId: req.season.id,
    rosterSize: TS.ROSTER_SIZE,
    maxPoints: levels.MAX_POINTS,
    bounds: levels.BOUNDS.map((b) => [b.level, b.upper === Infinity ? null : b.upper, b.tier]),
    grades: levels.GRADES.map((g) => ({ key: g.key, label: g.label, points: g.points, level: g.level, step: g.step })),
    teams,
    players: players.map((p) => {
      const s = summaries.get(p.id);
      return {
        id: p.id,
        n: playerName(p),
        r: s.avgOverall,
        lv: s.level,
        t: p.memberships.filter((m) => m.team_id).map((m) => [m.team_id, m.jersey_number || '', m.is_sub ? 1 : 0, TS.isGoaliePosition(m.position) ? 1 : 0]),
        g: TS.isGoaliePosition(p.position) ? 1 : 0,
      };
    }),
    start: start ? start.id : null,
  };
  res.render('roster-builder/index', {
    title: 'Roster builder',
    teams,
    start,
    dataJson: jsonForScript(data),
    scripts: ['js/roster-import.js', 'js/roster-builder.js'],
  });
});

// Plain text from the client: printable characters only, collapsed spaces, bounded length.
const clean = (v, max) =>
  Array.from(String(v === undefined || v === null ? '' : v))
    .filter((ch) => { const c = ch.codePointAt(0); return c >= 0x20 && c !== 0x7f && !(c >= 0x2028 && c <= 0x2029); })
    .join('').replace(/\s+/g, ' ').trim().slice(0, max);

// model = { team: <id>, entries: [{ id?: <player id>, name?, grade?: <grade key>, pts?: <0–20>, jersey?, sub?: bool, goalie?: bool }],
//           removed: [<player id>] }. Ratings always come from the database (or the chosen grade for a
// hypothetical player), never from the client.
router.post('/roster-builder/export.csv', requireAuth, async (req, res) => {
  if (!req.season) return res.status(400).send('No season.');
  let model;
  try { model = JSON.parse(String(req.body.model || '{}')); } catch { model = null; }
  if (!model || typeof model !== 'object' || !Array.isArray(model.entries)) return res.status(400).send('Bad roster model.');
  const { players, summaries, teams } = await seasonModel(req.season);
  const team = teams.find((t) => t.id === Number(model.team)) || null;
  const byId = new Map(players.map((p) => [p.id, p]));
  const onTeam = (p) => Boolean(team) && p.memberships.some((m) => m.team_id === team.id);

  const rows = [];
  const seen = new Set();
  for (const e of model.entries.slice(0, MAX_ENTRIES)) {
    if (!e || typeof e !== 'object') continue;
    const sub = Boolean(e.sub);
    const jersey = clean(e.jersey, 6);
    if (e.id !== undefined && e.id !== null) {
      const p = byId.get(Number(e.id));
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      const s = summaries.get(p.id);
      const spot = team ? p.memberships.find((m) => m.team_id === team.id) : null;
      const goalie = e.goalie === true || TS.isGoaliePosition(spot ? spot.position : p.position);
      rows.push({ p, name: playerName(p), jersey, sub, goalie, change: onTeam(p) ? 'On roster' : 'Added', rating: s.avgOverall, level: s.level });
    } else {
      // A hypothetical player has a grade, or points (0–20, e.g. from an imported CSV).
      const pts = e.pts === undefined || e.pts === null || e.pts === '' ? NaN : Number(e.pts);
      const g = levels.gradeByKey(String(e.grade || ''));
      let rating;
      if (Number.isFinite(pts) && pts >= 0 && pts <= levels.MAX_POINTS) rating = levels.roundHalfUp(pts, 2);
      else if (g) rating = g.points;
      else continue;
      const name = clean(e.name, 60) || 'New player';
      rows.push({ p: { id: `h${rows.length}`, first_name: name, last_name: '(hypothetical)' }, name, jersey, sub, goalie: e.goalie === true, change: 'Hypothetical', rating, level: levels.levelForScore(rating) });
    }
  }
  const removed = (Array.isArray(model.removed) ? model.removed : []).slice(0, MAX_ENTRIES)
    .map((id) => byId.get(Number(id))).filter((p) => p && !seen.has(p.id));

  const skaters = rows.filter((r) => !r.goalie);
  const rated = skaters.filter((r) => r.rating !== null);
  const total = rated.reduce((sum, r) => sum + r.rating, 0);
  const score = levels.roundHalfUp(total, 2);
  const avg = rated.length ? levels.roundHalfUp(total / rated.length, 2) : null;
  const cap = team ? team.cap : null;
  const { over } = TS.capStatus(score, cap);
  const ruleSet = team && team.rules ? { maxRating: team.rules.mx, topRating: team.rules.tr, maxTop: team.rules.mt } : null;
  const check = TS.compliance({
    players: rows.map((r) => r.p),
    summaries: new Map(rows.map((r) => [r.p.id, { avgOverall: r.rating }])),
    isSub: (p) => rows.find((r) => r.p === p).sub,
    isGoalie: (p) => rows.find((r) => r.p === p).goalie,
    exceptions: new Map((team ? team.ex : []).map((pid) => [pid, true])),
    rules: ruleSet,
    score,
    cap,
  });
  const f2 = (n) => (n === null || n === undefined ? '' : Number(n).toFixed(2));
  const teamName = team ? team.name : 'Custom roster';
  const league = team ? team.division || '' : '';

  const csv = toCsv([
    ['Roster model (not an official roster)', `${req.season.name}`, teamName, league],
    [],
    ['Team', 'Player', 'Number', 'Role', 'Change', 'Rating', 'Level'],
    ...rows.map((r) => {
      const flag = check.flags.get(r.p.id);
      const note = flag === 'over-max' ? ' (over max rating)' : flag === 'exempt' ? ' (exception)' : '';
      return [teamName, r.name + note, r.jersey, r.sub ? 'Sub' : r.goalie ? 'Goalie' : 'Regular', r.change, f2(r.rating), r.level || ''];
    }),
    ...removed.map((p) => {
      const s = summaries.get(p.id);
      return [teamName, playerName(p), '', 'Not counted', 'Removed', f2(s.avgOverall), s.level || ''];
    }),
    [],
    [teamName, 'Team points total', '', `${skaters.length} players (${skaters.filter((r) => r.sub).length} sub${skaters.filter((r) => r.sub).length === 1 ? '' : 's'})`, cap !== null ? `Cap ${f2(cap)}${over > 0 ? ` (${f2(over)} over)` : ` (${f2(-over)} under)`}` : 'No cap', f2(score), ''],
    [teamName, 'Average per player', '', `${rated.length} rated`, cap !== null ? `Cap share ${f2(team.per)}` : '', f2(avg), avg !== null ? levels.levelForScore(avg) : ''],
    [teamName, 'Compliance', '', '', !check.hasRules ? 'No rules set' : check.ok ? 'OK' : `Out of compliance: ${check.issues.join(' ')}`, '', ''],
  ]);
  const fileName = `gurha-roster-model-${teamName}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${fileName}.csv"`);
  res.send(csv);
});

module.exports = router;
