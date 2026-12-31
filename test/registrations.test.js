'use strict';

// SportsEngine registration report (CSV) → compare with rosters → apply. Made-up names only.
const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
const { parseRegistrations } = require('../src/lib/registrations');
const { nameKey } = require('../src/lib/identity');

const HEAD = ['\uFEFFathlete_1_first_name', 'athlete_1_last_name', 'athlete_1_dob',
  'D2 Teams', 'D2 Player or Goalie OTTERS', 'D2 Player or Goalie MATTRESS MEN', 'D2 Player or Goalie FREE AGENT',
  'D1 Teams', 'RAVENS Player or Goalie', 'WARRIORS Player or Goalie', 'BEARS D1 Player or Goalie? ',
  'Registration Date', 'Account Email'];
const row = (f, l, dob, d2 = ['', ''], d1 = ['', '']) => {
  const r = Array(HEAD.length).fill('');
  Object.assign(r, { 0: f, 1: l, 2: dob, 11: '12/08/2026, 07:18pm EST', 12: 'someone@example.com' });
  if (d2[0]) { r[3] = d2[0]; r[{ 'TEAM 1 OTTERS': 4, 'TEAM 2 MATTRESS MEN': 5 }[d2[0]] || 6] = d2[1]; }
  if (d1[0]) { r[7] = d1[0]; r[{ 'Team 1 RAVENS': 8, 'TEAM 2 WARRIORS': 9 }[d1[0]]] = d1[1]; }
  return r;
};
const csv = (rows) => Buffer.from([HEAD, ...rows].map((r) => r.map((v) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\r\n'));
const REPORT = [
  row('Olive', 'Otter', '01/02/1990', ['TEAM 1 OTTERS', 'Player ']), // on the roster
  row('Gary', 'Goalie', '03/04/1985', ['TEAM 1 OTTERS', 'Goalie'], ['Team 1 RAVENS', 'Player ']), // two teams; goalie on one
  row('Nina', 'Newbie', '05/06/2000', ['TEAM 2 MATTRESS MEN', 'Goalie']), // new player
  row('Rex', 'Returner', '07/08/1979', ['TEAM 2 MATTRESS MEN', 'Player']), // in the database, not on the team
  row('Fay', 'Free', '09/10/1995', ['IM A FREE AGENT!', 'Player ']),
  row('Wes', 'Warrior', '11/12/1988', [], ['TEAM 2 WARRIORS', 'Player ']), // renamed team: Warriors → Goons
  row('Will', 'Warrior', '11/12/1989', [], ['TEAM 2 WARRIORS', 'Player ']),
  row('Walt', 'Warrior', '11/12/1987', [], ['TEAM 2 WARRIORS', 'Player ']),
  row('Gary', 'Goalie', '03/04/1985', ['TEAM 1 OTTERS', 'Goalie']), // same registration twice
];
const noTeam = row('Bob', 'Bear', '01/01/1991');
noTeam[10] = 'Player'; // answered for BEARS (D1) without picking a D1 team

test('parses a registration report by column meaning', () => {
  const p = parseRegistrations(csv([...REPORT, noTeam]));
  assert.deepStrictEqual(p.divisions, ['D2', 'D1']);
  assert.strictEqual(p.people.length, 9);
  const gary = p.people.find((x) => x.last_name === 'Goalie');
  assert.deepStrictEqual(gary.regs.map((r) => [r.division, r.label, r.role]), [['D2', 'OTTERS', 'G'], ['D1', 'RAVENS', 'P']]);
  assert.strictEqual(gary.birth_date, '1985-03-04');
  assert.ok(p.people.find((x) => x.last_name === 'Free').regs[0].freeAgent);
  const bob = p.people.find((x) => x.last_name === 'Bear');
  assert.deepStrictEqual(bob.regs.map((r) => [r.division, r.label]), [['D1', 'BEARS']], 'team read from the answered column');
  assert.match(p.problems.join('\n'), /no D1 team picked; using BEARS/);
  assert.ok(!JSON.stringify(p).includes('example.com'), 'emails are not kept');
  assert.throws(() => parseRegistrations(Buffer.from('a,b\n1,2\n')), /first and last name/);
});

let app;
test.before(async () => {
  await h.resetDb();
  app = h.createApp();
});
test.after(async () => {
  await h.db.pool.end();
});

test('compare with rosters, match teams (by name, typo, roster), apply, and repeat', async () => {
  await h.createUser({ email: 'rg-admin@test.com', name: 'Rg Admin', role: 'admin' });
  const admin = await h.login(app, 'rg-admin@test.com');
  await h.db.query(`UPDATE seasons SET name = 'Winter', is_current = true, division_names = 'current'`);
  const s = await h.db.one('SELECT * FROM seasons WHERE is_current');
  const team = (n, d) => h.db.one('INSERT INTO teams (season_id, name, division) VALUES ($1, $2, $3) RETURNING *', [s.id, n, d]);
  const otters = await team('1 OTTERS', 'D2');
  const mattress = await team('2 MATTRESS MAN STORES', 'D2');
  const ravens = await team('Ravens', 'D1');
  const goons = await team('Goons', 'D1');
  const mk = (f, l, dob) => h.db.one('INSERT INTO players (first_name, last_name, name_key, birth_date) VALUES ($1, $2, $3, $4) RETURNING id', [f, l, nameKey(f, l), dob]);
  const put = async (pid, tid, source = 'sportsengine', position = null) => {
    const sp = await h.db.one(`INSERT INTO season_players (season_id, player_id) VALUES ($1, $2) ON CONFLICT (season_id, player_id) DO UPDATE SET updated_at = now() RETURNING id`, [s.id, pid]);
    return h.db.one('INSERT INTO team_rosters (season_player_id, team_id, source, position) VALUES ($1, $2, $3, $4) RETURNING id', [sp.id, tid, source, position]);
  };
  const olive = await mk('Olive', 'Otter', '1990-01-02');
  const gary = await mk('Gary', 'Goalie', '1985-03-04');
  const rex = await mk('Rex', 'Returner', '1979-07-08');
  const stu = await mk('Stu', 'Stale', '1970-01-01');
  await put(olive.id, otters.id, 'copy', 'G'); // carried over; marked goalie but registered as a player
  await put(gary.id, otters.id);
  await put(gary.id, ravens.id);
  await put(stu.id, otters.id); // not registered
  for (const [f, d] of [['Wes', '1988-11-12'], ['Will', '1989-11-12'], ['Walt', '1987-11-12']]) await put((await mk(f, 'Warrior', d)).id, goons.id);
  await h.db.query('INSERT INTO ratings (season_id, player_id, rater_id, scale) VALUES ($1, $2, (SELECT id FROM users LIMIT 1), 7)', [s.id, rex.id]);

  const upload = async () => {
    const page = await admin.get('/admin/import');
    assert.match(page.text, /SportsEngine registration report/);
    const r = await admin.post('/admin/import/registrations').field('_csrf', h.csrfFrom(page.text)).attach('file', csv(REPORT), 'report.csv');
    assert.strictEqual(r.headers.location, '/admin/import/registrations');
    return (await admin.get('/admin/import/registrations')).text;
  };
  let page = await upload();
  // Teams: OTTERS by name, MATTRESS MEN ≈ MATTRESS MAN STORES, WARRIORS → Goons by roster
  const status = (label) => page.match(new RegExp(`<td>${label}</td>[\\s\\S]*?<td class="small">([\\s\\S]*?)</td>`))[1];
  assert.match(status('OTTERS'), /Auto/);
  assert.match(status('MATTRESS MEN'), /Auto/);
  assert.match(status('WARRIORS'), /By roster \(3 of 3\)/);
  assert.match(page, new RegExp(`<option value="${goons.id}" selected>Goons`));
  // What it found
  assert.match(page, /New players \(1\)/);
  assert.match(page, /Nina Newbie<\/strong> → <a href="\/teams\/\d+">2 MATTRESS MAN STORES<\/a> <span class="tag tag-goalie">Goalie/);
  assert.match(page, /Registered, not on the roster \(1\)/);
  assert.match(page, new RegExp(`value="add\\|\\d+\\|${mattress.id}" checked> <a href="/players/${rex.id}">Rex Returner`));
  assert.match(page, /Goalies \(1\)[\s\S]*?Gary Goalie<\/a> · <a href="\/teams\/\d+">1 OTTERS/);
  assert.match(page, /Marked goalie, registered as a player \(1\)[\s\S]*?value="skater\|\d+" > /);
  assert.match(page, /On a roster, not registered \(1\)[\s\S]*?value="remove\|\d+" > <a href="\/players\/\d+">Stu Stale/);
  assert.match(page, /Free agents \(1\)/);
  assert.match(page, /1 registered on more than one team/);

  // Save a pick (remembered), then apply the defaults (create, add, goalie; not skater, not remove)
  const hex = (k) => Buffer.from(k).toString('hex');
  await admin.post('/admin/import/registrations/teams').type('form').send({ _csrf: h.csrfFrom(page), [`team_${hex('D1|WARRIORS')}`]: String(goons.id) });
  const saved = await h.db.one('SELECT team_id FROM registration_team_map WHERE season_id = $1 AND label = $2', [s.id, 'WARRIORS']);
  assert.strictEqual(saved.team_id, goons.id);
  page = (await admin.get('/admin/import/registrations')).text;
  assert.match(status('WARRIORS'), /Saved/);
  const checked = [...page.matchAll(/name="change" value="([^"]+)" checked/g)].map((m) => m[1]);
  const ratingsBefore = (await h.db.one('SELECT count(*)::int AS n FROM ratings')).n;
  const ap = await admin.post('/admin/import/registrations/apply').type('form').send({ _csrf: h.csrfFrom(page), change: checked });
  page = (await admin.get(ap.headers.location)).text;
  assert.match(page, /Winter: 1 new player created, 2 roster spots added, 1 goalie marked, 1 carried-over player confirmed on their roster\. Ratings are unchanged\./);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings')).n, ratingsBefore);
  const pos = async (pid, tid) => (await h.db.one(`SELECT tr.position FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND tr.team_id = $2`, [pid, tid])).position;
  assert.strictEqual(await pos(gary.id, otters.id), 'G');
  assert.strictEqual(await pos(gary.id, ravens.id), null, 'a goalie on one team, a skater on the other');
  const nina = await h.db.one(`SELECT id FROM players WHERE last_name = 'Newbie'`);
  assert.strictEqual(await pos(nina.id, mattress.id), 'G');
  assert.ok(await h.db.one('SELECT 1 FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND tr.team_id = $2', [rex.id, mattress.id]));
  assert.strictEqual((await h.db.one(`SELECT tr.source FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1`, [olive.id])).source, 'sportsengine', 'carried-over spot confirmed');
  assert.strictEqual(await pos(olive.id, otters.id), 'G', 'unticked: left alone');
  assert.ok(await h.db.one('SELECT 1 FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1', [stu.id]), 'unticked: still on the team');

  // Uploading the same report again: only the optional items are left
  page = await upload();
  assert.doesNotMatch(page, /New players \(|Registered, not on the roster \(|Goalies \(/);
  assert.match(page, /Marked goalie, registered as a player \(1\)/);
  assert.match(page, /On a roster, not registered \(1\)/);
  // Tick them: Olive's G cleared, Stu off the team (kept in the season, unrostered)
  const rest = [...page.matchAll(/name="change" value="([^"]+)"/g)].map((m) => m[1]);
  await admin.post('/admin/import/registrations/apply').type('form').send({ _csrf: h.csrfFrom(page), change: rest });
  assert.strictEqual(await pos(olive.id, otters.id), null);
  assert.deepStrictEqual((await h.db.many('SELECT tr.team_id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1', [stu.id])).map((r) => r.team_id), [null]);
  page = (await admin.get('/admin/import/registrations')).text;
  assert.match(page, /Rosters match the report/);
  // A team renamed on the site remembers its old name for later reports
  const t2 = await team('TEAM 9 PIKES', 'D2');
  await h.post(admin, `/admin/teams/${t2.id}`, { name: 'Northern Pikes', division: 'D2' }, `/admin/seasons/${s.id}`);
  assert.strictEqual((await h.db.one('SELECT team_id FROM registration_team_map WHERE season_id = $1 AND label = $2', [s.id, 'PIKES'])).team_id, t2.id);
  // Close; players can't reach it
  await admin.post('/admin/import/registrations/cancel').type('form').send({ _csrf: h.csrfFrom(page) });
  assert.strictEqual((await admin.get('/admin/import/registrations')).headers.location, '/admin/import');
  await h.createUser({ email: 'rg-p@test.com', name: 'Rg P', role: 'player' });
  assert.strictEqual((await (await h.login(app, 'rg-p@test.com')).get('/admin/import/registrations')).status, 403);
});
