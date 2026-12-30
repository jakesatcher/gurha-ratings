'use strict';

// Importing this season's SportsEngine export over a season that already has rosters (ported from the
// last one): ratings follow each player, players who changed teams are moved, unrostered players are
// put on their team, new people are created, and renumbered teams are matched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers');
const { nameKey } = require('../src/lib/identity');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'se-roster-export.xls'));
let app;
test.before(async () => {
  await h.resetDb();
  app = h.createApp();
});
test.after(async () => {
  await h.db.pool.end();
});

test('re-importing rosters keeps ratings, moves players, rosters the unrostered and adds new people', async () => {
  const admin0 = await h.createUser({ email: 'mv-admin@test.com', name: 'Mv Admin', role: 'admin' });
  const rater = await h.createUser({ email: 'mv-rater@test.com', name: 'Mv Rater', role: 'rater' });
  const admin = await h.login(app, admin0.email);
  // The current season is "Fall" (the file says "FALL SEASON 2026"), already holding a ported roster
  await h.db.query(`UPDATE seasons SET name = 'Fall', is_current = true`);
  const season = await h.db.one('SELECT * FROM seasons WHERE is_current');
  const earlier = await h.db.one(`INSERT INTO seasons (name, start_date) VALUES ('Summer', '2000-06-01') RETURNING *`);
  const oldPens = await h.db.one(`INSERT INTO teams (season_id, name, division, external_id) VALUES ($1, '3 TEST PENGUINS', 'C1B2', 'se:old1') RETURNING *`, [season.id]);
  const mk = (f, l) => h.db.one('INSERT INTO players (first_name, last_name, name_key) VALUES ($1, $2, $3) RETURNING *', [f, l, nameKey(f, l)]);
  const put = async (sid, pid, tid) => {
    const sp = await h.db.one('INSERT INTO season_players (season_id, player_id) VALUES ($1, $2) ON CONFLICT (season_id, player_id) DO UPDATE SET updated_at = now() RETURNING id', [sid, pid]);
    await h.db.query('INSERT INTO team_rosters (season_player_id, team_id) VALUES ($1, $2)', [sp.id, tid]);
  };
  const bea = await mk('Bea', 'Defender'); // on the Penguins, but the file has her on the Bears
  const stay = await mk('Stan', 'Stays'); // not in the file
  const fran = await mk('Fran', 'Forward'); // rated last season, unrostered this season
  await put(season.id, bea.id, oldPens.id);
  await put(season.id, stay.id, oldPens.id);
  await put(season.id, fran.id, null);
  for (const [pid, sid] of [[bea.id, season.id], [fran.id, earlier.id]]) {
    await h.db.query('INSERT INTO ratings (season_id, player_id, rater_id, scale) VALUES ($1, $2, $3, 7)', [sid, pid, rater.id]);
  }
  const ratingsBefore = (await h.db.one('SELECT count(*)::int AS n FROM ratings')).n;

  const page = await admin.get('/admin/import');
  await admin.post('/admin/import/sportsengine').field('_csrf', h.csrfFrom(page.text)).attach('file', FIXTURE, 'roster.xls');
  const review = await admin.get('/admin/import/sportsengine');
  assert.match(review.text, new RegExp(`value="${season.id}" checked`), 'the current season "Fall" is preselected for FALL SEASON 2026');
  assert.match(review.text, /name="move" checked/);
  const done = await admin.post('/admin/import/sportsengine/confirm').type('form')
    .send({ _csrf: h.csrfFrom(review.text), sheets: ['0', '1'], target: String(season.id), move: 'on' });
  assert.strictEqual(done.status, 200);

  // Ratings untouched
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings')).n, ratingsBefore);
  // The renumbered team is the same team
  const pens = await h.db.many('SELECT * FROM teams WHERE season_id = $1 AND name ILIKE $2', [season.id, '%penguins']);
  assert.deepStrictEqual(pens.map((t) => [t.id, t.name]), [[oldPens.id, '1 TEST PENGUINS']]);
  const spots = async (pid) => (await h.db.many(`${h.SPOTS} WHERE p.id = $1 AND sp.season_id = $2 ORDER BY t.name`, [pid, season.id])).map((r) => r.team);
  assert.deepStrictEqual(await spots(bea.id), ['2 TEST BEARS'], 'moved, not on both teams');
  assert.deepStrictEqual(await spots(stay.id), ['1 TEST PENGUINS'], 'people not in the file stay');
  assert.deepStrictEqual(await spots(fran.id), ['1 TEST PENGUINS'], 'unrostered player put on their team');
  assert.match(done.text, /1<\/strong> player moved to a new team \(ratings kept\)/);
  assert.match(done.text, /Bea Defender<\/a>: 1 TEST PENGUINS → 2 TEST BEARS/);
  // New people were created; existing ones matched by name
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM players WHERE last_name IN ('Defender', 'Forward')`)).n, 2);
  assert.ok(await h.db.one(`SELECT 1 FROM players WHERE last_name = 'Núñez'`));
  // Their ratings follow them: Fran's earlier-season rating counts on the team page
  const fpage = (await admin.get(`/players/${fran.id}`)).text;
  assert.match(fpage, /1 rating incl\. earlier seasons|carried over|earlier seasons/);
});
