'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const ALREADY = 'You already rated this player. If you feel this is an error, or would like to change your rating, please contact an Admin';

function fullRating(overrides = {}) {
  return {
    // One overall rating: C2 Medium = 8 points
    [S]: 'C2:M',
    evidence: 'Good skater',
    ...overrides,
  };
}

let app;
// The single "Overall rating" category (the six old categories are inactive).
let OVERALL;
let S;

test.before(async () => {
  await h.resetDb();
  app = h.createApp();
  OVERALL = (await h.db.one(`SELECT id FROM categories WHERE key = 'overall'`)).id;
  S = `score_${OVERALL}`;
});

test.after(async () => {
  await h.db.pool.end();
});

test('access request → admin approval → MFA → rating once → duplicate error', async (t) => {
  const admin = await h.createUser({ email: 'admin@test.com', name: 'Ada Admin', role: 'admin' });
  assert.ok(admin);

  // Rater requests access
  const anon = h.request.agent(app);
  const reg = await anon.get('/register');
  const r = await anon.post('/register').type('form').send({
    _csrf: h.csrfFrom(reg.text), name: 'Riley Rater', email: 'Riley@Test.com', password: 'Slapshot!Goal47', password_confirm: 'Slapshot!Goal47', account_type: 'rater',
  });
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Request submitted/);
  assert.ok(h.mailer.outbox.some((m) => m.to === 'admin@test.com' && /Access request/.test(m.subject)));

  // Pending users can't sign in
  const loginPage = await anon.get('/login');
  const pending = await anon.post('/login').type('form').send({ _csrf: h.csrfFrom(loginPage.text), email: 'riley@test.com', password: 'Slapshot!Goal47' });
  assert.strictEqual(pending.status, 401);
  assert.match(pending.text, /awaiting admin approval/);

  // Admin signs in (email MFA) and approves
  const adminAgent = await h.login(app, 'admin@test.com');
  const rater = await h.db.one(`SELECT id FROM users WHERE email = 'riley@test.com'`);
  const approve = await h.post(adminAgent, `/admin/users/${rater.id}/approve`, {}, '/admin/users');
  assert.strictEqual(approve.status, 302);
  assert.strictEqual((await h.db.one('SELECT status FROM users WHERE id = $1', [rater.id])).status, 'approved');

  // Rater signs in and enrols an authenticator app
  const raterAgent = h.request.agent(app);
  const lp = await raterAgent.get('/login');
  const lr = await raterAgent.post('/login').type('form').send({ _csrf: h.csrfFrom(lp.text), email: 'riley@test.com', password: 'Slapshot!Goal47' });
  assert.strictEqual(lr.headers.location, '/mfa/setup');
  // Can't reach the app before finishing MFA
  assert.strictEqual((await raterAgent.get('/players')).headers.location, '/login');
  const totpPage = await raterAgent.get('/mfa/setup/totp');
  const secret = /<code class="secret">([^<]+)<\/code>/.exec(totpPage.text)[1].replace(/\s/g, '');
  const bad = await raterAgent.post('/mfa/setup/totp').type('form').send({ _csrf: h.csrfFrom(totpPage.text), code: '000000' });
  assert.strictEqual(bad.status, 422);
  const good = await raterAgent.post('/mfa/setup/totp').type('form').send({ _csrf: h.csrfFrom(totpPage.text), code: h.totp.generate(secret) });
  assert.strictEqual(good.status, 302);
  assert.strictEqual((await h.db.one('SELECT mfa_method FROM users WHERE id = $1', [rater.id])).mfa_method, 'totp');

  // Admin adds a player manually
  const add = await h.post(adminAgent, '/admin/players', { first_name: 'Wayne', last_name: 'Example', jersey_number: '99', team: 'Blue Liners', position: 'F' }, '/admin/players/new');
  assert.strictEqual(add.status, 302);
  const player = await h.db.one(`SELECT * FROM players WHERE last_name = 'Example'`);
  const season1 = await h.db.one('SELECT * FROM seasons WHERE is_current');
  const entry = await h.db.one(`${h.SPOTS} WHERE p.id = $1`, [player.id]);
  assert.strictEqual(entry.season_id, season1.id);
  assert.strictEqual(entry.team, 'Blue Liners');
  assert.strictEqual(entry.jersey_number, '99');

  // Rater searches
  const search = await raterAgent.get('/players?q=wayne');
  assert.match(search.text, /Example, Wayne/);
  const byJersey = await raterAgent.get('/players?q=%2399');
  assert.match(byJersey.text, /Example, Wayne/);

  // Rater can't access admin
  assert.strictEqual((await raterAgent.get('/admin')).status, 403);

  // Incomplete rating is rejected
  const incomplete = await h.post(raterAgent, `/players/${player.id}/rate`, { score_1: '5' });
  assert.strictEqual(incomplete.status, 422);

  // Score out of range is rejected
  const outOfRange = await h.post(raterAgent, `/players/${player.id}/rate`, fullRating({ [S]: 'C2:X' }));
  assert.strictEqual(outOfRange.status, 422);

  // Rate
  const rate = await h.post(raterAgent, `/players/${player.id}/rate`, fullRating());
  assert.strictEqual(rate.status, 302);

  // Duplicate submission → exact error message
  const dup = await h.post(raterAgent, `/players/${player.id}/rate`, fullRating({ [S]: 'A' }));
  assert.strictEqual(dup.status, 409);
  assert.ok(dup.text.includes(ALREADY), 'duplicate POST shows required message');
  const dupGet = await raterAgent.get(`/players/${player.id}/rate`);
  assert.strictEqual(dupGet.status, 409);
  assert.ok(dupGet.text.includes(ALREADY), 'revisiting the form shows required message');
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings')).n, 1);

  // Player page shows the average (8.00 → C2), the chosen grade, and no separate categories
  const show = await raterAgent.get(`/players/${player.id}`);
  assert.match(show.text, /8\.00/);
  assert.match(show.text, /level-dc[^>]*>C2</);
  assert.match(show.text, /C2<\/span>\s*Medium/);
  assert.doesNotMatch(show.text, /Skating|Puck Skills/);
  assert.match(show.text, /Comments/);
  assert.match(show.text, /Good skater/);
  assert.doesNotMatch(show.text, /Rater recommendation|Observation notes/);
  assert.doesNotMatch(show.text, /Game performance|Independent level/);

  // Rater cannot edit ratings
  const rating = await h.db.one('SELECT id FROM ratings');
  assert.strictEqual((await h.post(raterAgent, `/admin/ratings/${rating.id}`, fullRating({ [S]: 'C1/B2:H' }))).status, 403);

  // Admin can edit; audit is recorded
  const edit = await h.post(adminAgent, `/admin/ratings/${rating.id}`, fullRating({ [S]: 'C1/B2:M', admin_reason: 'Rater asked' }), `/admin/ratings/${rating.id}/edit`);
  assert.strictEqual(edit.status, 302);
  const edited = await h.db.one('SELECT score, grade FROM rating_scores WHERE rating_id = $1 AND category_id = $2', [rating.id, OVERALL]);
  assert.deepStrictEqual([Number(edited.score), edited.grade], [11, 'C1/B2:M']);
  const log = await h.db.one(`SELECT details FROM audit_log WHERE action = 'rating_updated'`);
  assert.strictEqual(log.details.reason, 'Rater asked');

  // Second rater differs by 2+ levels → flagged for third review
  await h.createUser({ email: 'second@test.com', name: 'Second' });
  const second = await h.login(app, 'second@test.com');
  const r2 = await h.post(second, `/players/${player.id}/rate`, fullRating({ [S]: 'D2:M' }));
  assert.strictEqual(r2.status, 302);
  const review = await second.get('/players?status=review');
  assert.match(review.text, /Example, Wayne/);
  // Raters see anonymized rater names by default
  const show2 = await second.get(`/players/${player.id}`);
  assert.match(show2.text, /Rater 1/);
  assert.ok(!show2.text.includes('Riley Rater'));
  const adminShow = await adminAgent.get(`/players/${player.id}`);
  assert.match(adminShow.text, /Riley Rater/);

  // Admin deletes a rating → rater may rate again
  await h.post(adminAgent, `/admin/ratings/${rating.id}/delete`, {});
  assert.strictEqual((await raterAgent.get(`/players/${player.id}/rate`)).status, 200);

  // Team report
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Blue Liners'`);
  const report = await raterAgent.get(`/reports/teams?team=${team.id}`);
  assert.match(report.text, /Example/);

  // CSV export is admin only
  assert.strictEqual((await raterAgent.get('/admin/export.csv')).status, 403);
  const csv = await adminAgent.get('/admin/export.csv');
  assert.match(csv.text, /avg_overall/);

  // Disabling a user signs them out
  await h.post(adminAgent, `/admin/users/${rater.id}/disable`, {}, '/admin/users');
  assert.strictEqual((await raterAgent.get('/players')).status, 302);
});

test('CSRF token is required for POSTs', async () => {
  const agent = h.request.agent(app);
  await agent.get('/login');
  const res = await agent.post('/login').type('form').send({ email: 'x@y.z', password: 'nope' });
  assert.strictEqual(res.status, 403);
});

test('CSV and JSON import create and update players', async () => {
  await h.createUser({ email: 'imp@test.com', name: 'Importer', role: 'admin' });
  const agent = await h.login(app, 'imp@test.com');
  const page = await agent.get('/admin/import');
  const csrf = h.csrfFrom(page.text);
  const csv = 'first_name,last_name,jersey_number,team,position\nJane,Doe,7,Ice Dogs,Defense\nJohn,Roe,8,Ice Dogs,G\n,NoFirst,1,X,F\n';
  const seasonId = String((await h.db.one('SELECT id FROM seasons WHERE is_current')).id);
  const res = await agent.post('/admin/import').field('_csrf', csrf).field('season_id', seasonId).attach('file', Buffer.from(csv), 'roster.csv');
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /<strong>2<\/strong> created/);
  assert.match(res.text, /<strong>1<\/strong> skipped/);

  // Re-import JSON updates rather than duplicates
  const json = JSON.stringify([{ first_name: 'Jane', last_name: 'Doe', team: 'Ice Dogs', jersey_number: '17' }]);
  const res2 = await agent.post('/admin/import').field('_csrf', csrf).field('season_id', seasonId).attach('file', Buffer.from(json), 'roster.json');
  assert.match(res2.text, /<strong>1<\/strong> updated/);
  const jane = await h.db.one(`${h.SPOTS} WHERE p.last_name = 'Doe' AND sp.season_id = $1`, [seasonId]);
  assert.strictEqual(jane.jersey_number, '17');
  assert.strictEqual(jane.position, 'D');

  // SportsEngine diagnostics page renders and reports missing configuration
  assert.strictEqual((await agent.get('/admin/sportsengine')).status, 200);
  const diag = await h.post(agent, '/admin/sportsengine/diagnostics', {}, '/admin/sportsengine/diagnostics');
  assert.strictEqual(diag.status, 200);
  assert.match(diag.text, /not configured/);

  // Multipart without CSRF is rejected, on the upload route and elsewhere
  const noCsrf = await agent.post('/admin/import').attach('file', Buffer.from(csv), 'roster.csv');
  assert.strictEqual(noCsrf.status, 403);
  const other = await h.db.one(`SELECT id FROM users WHERE email = 'imp@test.com'`);
  const forged = await agent.post(`/admin/users/${other.id}/reset-mfa`).field('x', '1');
  assert.strictEqual(forged.status, 403);
});

test('wrong email code is rejected and attempts are limited', async () => {
  await h.createUser({ email: 'otp@test.com', name: 'Otp' });
  await h.db.query(`UPDATE users SET mfa_method = 'email' WHERE email = 'otp@test.com'`);
  const agent = h.request.agent(app);
  const lp = await agent.get('/login');
  await agent.post('/login').type('form').send({ _csrf: h.csrfFrom(lp.text), email: 'otp@test.com', password: 'Slapshot!Goal47' });
  const code = h.lastCodeFor('otp@test.com');
  const page = await agent.get('/mfa');
  const csrf = h.csrfFrom(page.text);
  for (let i = 0; i < 5; i++) {
    const r = await agent.post('/mfa').type('form').send({ _csrf: csrf, code: code === '000000' ? '111111' : '000000' });
    assert.strictEqual(r.status, 401);
  }
  // Even the right code fails after too many attempts
  const r = await agent.post('/mfa').type('form').send({ _csrf: csrf, code });
  assert.strictEqual(r.status, 401);
});

test('seasons: re-rate each season, closed seasons, roster copy and history', async () => {
  await h.createUser({ email: 'sadmin@test.com', name: 'Season Admin', role: 'admin' });
  await h.createUser({ email: 'srater@test.com', name: 'Season Rater' });
  const admin = await h.login(app, 'sadmin@test.com');
  const rater = await h.login(app, 'srater@test.com');
  const s1 = await h.db.one('SELECT * FROM seasons WHERE is_current');

  await h.post(admin, '/admin/players', { first_name: 'Sid', last_name: 'Season', jersey_number: '87', team: 'Penguins', position: 'F' }, '/admin/players/new');
  const sid = await h.db.one(`SELECT id FROM players WHERE last_name = 'Season'`);
  assert.strictEqual((await h.post(rater, `/players/${sid.id}/rate`, fullRating({ [S]: 'D1:H' }))).status, 302);

  // New season copying the roster, made current
  const create = await h.post(admin, '/admin/seasons', { name: 'Next Season', copy_from: String(s1.id), ratings_open: 'on', make_current: 'on' }, '/admin/seasons');
  assert.strictEqual(create.status, 302);
  const s2 = await h.db.one(`SELECT * FROM seasons WHERE name = 'Next Season'`);
  assert.ok(s2.is_current);
  assert.ok(!(await h.db.one('SELECT is_current FROM seasons WHERE id = $1', [s1.id])).is_current);
  const copied = await h.db.one(
    `${h.SPOTS} WHERE sp.season_id = $1 AND p.id = $2`, [s2.id, sid.id]);
  assert.deepStrictEqual([copied.jersey_number, copied.name], ['87', 'Penguins']);

  // The rater (whose session still points at season 1) switches to season 2 and can rate again
  await h.post(rater, '/season', { season_id: String(s2.id), return_to: '/players' });
  const rerate = await h.post(rater, `/players/${sid.id}/rate`, fullRating({ season_id: String(s2.id), [S]: 'C2:H' }));
  assert.strictEqual(rerate.status, 302);
  // …but only once per season
  const dup = await h.post(rater, `/players/${sid.id}/rate`, fullRating({ season_id: String(s2.id) }));
  assert.strictEqual(dup.status, 409);
  assert.ok(dup.text.includes(ALREADY));

  // History shows both seasons and the improvement
  const page = await rater.get(`/players/${sid.id}`);
  assert.match(page.text, /Season history/);
  assert.match(page.text, /Next Season/);
  assert.match(page.text, /▲ 3\.00/);

  // Season list filters ratings by season
  await h.post(rater, '/season', { season_id: String(s1.id), return_to: '/players' });
  const s1page = await rater.get(`/players/${sid.id}`);
  assert.match(s1page.text, /6\.00/);

  // Closing ratings blocks new ratings for that season
  await h.post(admin, `/admin/seasons/${s1.id}`, { name: s1.name }, `/admin/seasons/${s1.id}`);
  assert.strictEqual((await h.db.one('SELECT ratings_open FROM seasons WHERE id = $1', [s1.id])).ratings_open, false);
  await h.post(admin, '/admin/players', { first_name: 'Late', last_name: 'Addition', team: 'Penguins' }, '/admin/players/new');
  const late = await h.db.one(`SELECT id FROM players WHERE last_name = 'Addition'`);
  await h.post(admin, '/season', { season_id: String(s1.id) });
  await h.post(admin, `/admin/players/${late.id}`, { first_name: 'Late', last_name: 'Addition', active: 'on', on_roster: 'on', team: 'Penguins' }, `/admin/players/${late.id}/edit`);
  assert.strictEqual((await rater.get(`/players/${late.id}/rate`)).status, 403);

  // Seasons with ratings can't be deleted
  await h.post(admin, `/admin/seasons/${s2.id}/delete`, {}, '/admin/seasons');
  assert.ok(await h.db.one('SELECT id FROM seasons WHERE id = $1', [s2.id]));
});

test('duplicates: merge combines rosters and IDs, keeps one rating per rater per season', async () => {
  await h.createUser({ email: 'm-admin@test.com', name: 'Merge Admin', role: 'admin' });
  const r1 = await h.createUser({ email: 'm-r1@test.com', name: 'Rater One' });
  const r2 = await h.createUser({ email: 'm-r2@test.com', name: 'Rater Two' });
  const admin = await h.login(app, 'm-admin@test.com');
  const season = await h.db.one('SELECT * FROM seasons WHERE is_current');
  const { upsertPlayers } = require('../src/lib/players');
  await h.db.tx((c) => upsertPlayers([
    { first_name: 'Robert', last_name: 'Merge', team: 'Hawks', jersey_number: '4', birth_date: '1980-02-02', external_id: 'se:1001' },
    { first_name: 'Bobby', last_name: 'Merge', team: 'Owls', jersey_number: '44', is_sub: 'yes', birth_date: '1980-02-02', external_id: 'se:2002' },
    { first_name: 'Dana', last_name: 'Twin', birth_date: '1990-01-01', team: 'Hawks' },
    { first_name: 'Dana', last_name: 'Twin', birth_date: '2001-01-01', team: 'Owls' }, // different person
    { first_name: 'Dana', last_name: 'Twin' }, // which one? ambiguous → new record, flagged
  ], 'import', season.id, c));
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM players WHERE last_name = 'Twin'`)).n, 3);
  const robert = await h.db.one(`SELECT ${h.byExt('se:1001')} AS id`);
  const bobby = await h.db.one(`SELECT ${h.byExt('se:2002')} AS id`);
  assert.notStrictEqual(robert.id, bobby.id, 'different first names are not auto-merged');

  // Both records rated by Rater One; only Bobby by Rater Two
  const R = require('../src/lib/ratings');
  const cats = await R.getCategories();
  const scores = (n) => cats.map((c) => ({ category_id: c.id, score: n, comment: null }));
  const data = { final_level: 'D2', age_areas: [], injury_affects: [] };
  await h.db.tx((c) => R.createRating(c, season.id, robert.id, r1.id, data, scores(5)));
  await h.db.query(`UPDATE ratings SET created_at = now() - interval '1 day'`); // Robert's is older
  await h.db.tx((c) => R.createRating(c, season.id, bobby.id, r1.id, data, scores(9)));
  await h.db.tx((c) => R.createRating(c, season.id, bobby.id, r2.id, data, scores(7)));

  // Duplicates page suggests the pair (same last name + DOB) and the Dana Twin pair (missing DOB)
  const dups = await admin.get('/admin/duplicates');
  assert.match(dups.text, /First name: Robert ≈ Bobby \(nickname\)/);
  assert.match(dups.text, /Same date of birth/);
  assert.match(dups.text, /Only one record has a date of birth/);
  assert.match(dups.text, /<span class="nm nm-similar">Bobby<\/span> <span class="nm nm-same">Merge<\/span>/, 'name parts are highlighted');

  const merged = await h.post(admin, '/admin/players/merge', { keep_id: String(robert.id), drop_id: String(bobby.id) }, '/admin/duplicates');
  assert.strictEqual(merged.status, 302);
  assert.strictEqual(await h.db.one('SELECT id FROM players WHERE id = $1', [bobby.id]), null);
  const ratings = await h.db.many('SELECT rater_id, (SELECT min(score) FROM rating_scores rs WHERE rs.rating_id = r.id) AS score FROM ratings r WHERE player_id = $1 ORDER BY rater_id', [robert.id]);
  assert.deepStrictEqual(ratings.map((r) => [r.rater_id, Number(r.score)]), [[r1.id, 5], [r2.id, 7]], 'earlier rating kept for the clash, other rater moved over');
  const spots = await h.db.many(`${h.SPOTS} WHERE p.id = $1 ORDER BY t.name`, [robert.id]);
  assert.deepStrictEqual(spots.map((s) => `${s.team} #${s.jersey_number}${s.is_sub ? ' sub' : ''}`), ['Hawks #4', 'Owls #44 sub']);
  assert.deepStrictEqual(spots[0].external_ids, ['se:1001', 'se:2002']);
  const log = await h.db.one(`SELECT details FROM audit_log WHERE action = 'players_merged'`);
  assert.strictEqual(log.details.ratingsDropped.length, 1);

  // A later import with Bobby's registration ID lands on Robert
  const again = await h.db.tx((c) => upsertPlayers([{ first_name: 'Bobby', last_name: 'Merge', external_id: 'se:2002', team: 'Owls' }], 'import', season.id, c));
  assert.strictEqual(again.updated, 1);

  // "Different people" hides a pair
  const pairsWithTwin = async () => ((await admin.get('/admin/duplicates')).text.match(/class="card dup-pair"[\s\S]*?>Twin<\/span>/g) || []).length;
  assert.strictEqual(await pairsWithTwin(), 2);
  const twins = await h.db.many(`SELECT id FROM players WHERE last_name = 'Twin' ORDER BY id`);
  await h.post(admin, '/admin/duplicates/distinct', { a: String(twins[0].id), b: String(twins[2].id) }, '/admin/duplicates');
  assert.strictEqual(await pairsWithTwin(), 1);
});

test('bulk merge of exact matches cleans up records created before identity matching', async () => {
  await h.createUser({ email: 'b-admin@test.com', name: 'Bulk Admin', role: 'admin' });
  const admin = await h.login(app, 'b-admin@test.com');
  // Simulate the old import: two records for one person, one with "(Sub)" in the stored name.
  const a = await h.db.one(`INSERT INTO players (first_name, last_name, birth_date, source) VALUES ('Raza', 'Hassan', '1960-10-12', 'sportsengine') RETURNING id`);
  const b = await h.db.one(`INSERT INTO players (first_name, last_name, birth_date, source) VALUES ('Raza', 'Hassan (Sub)', '1960-10-12', 'sportsengine') RETURNING id`);
  await h.db.query(`INSERT INTO player_external_ids (player_id, external_id) VALUES ($1, 'se:79249232'), ($2, 'se:79380718')`, [a.id, b.id]);
  await require('../src/lib/identity').backfillNameKeys();

  const page = await admin.get('/admin/duplicates');
  assert.match(page.text, /Merge all exact matches/);
  await h.post(admin, '/admin/duplicates/merge-exact', {}, '/admin/duplicates');
  const left = await h.db.many(`SELECT p.id, p.last_name, array_agg(x.external_id ORDER BY x.external_id) AS ids
                                   FROM players p JOIN player_external_ids x ON x.player_id = p.id
                                  WHERE p.first_name = 'Raza' GROUP BY p.id`);
  assert.strictEqual(left.length, 1);
  assert.strictEqual(left[0].id, a.id, 'keeps the record without the (Sub) tag');
  assert.strictEqual(left[0].last_name, 'Hassan');
  assert.deepStrictEqual(left[0].ids, ['se:79249232', 'se:79380718']);
});

test('player accounts: sign up, confirm email, no 2FA, browse everything read-only', async () => {
  await h.createUser({ email: 'v-admin@test.com', name: 'View Admin', role: 'admin' });
  const admin = await h.login(app, 'v-admin@test.com');

  // A season with a rated player, so there is something to view
  await h.post(admin, '/admin/players', { first_name: 'Vic', last_name: 'Viewable', team: 'Owls', division: 'D2', jersey_number: '8' }, '/admin/players/new');
  const vic = await h.db.one(`SELECT id FROM players WHERE last_name = 'Viewable'`);
  await h.post(admin, `/players/${vic.id}/rate`, fullRating());

  // Sign up as a player: no approval, just confirm the email
  const anon = h.request.agent(app);
  const reg = await anon.get('/register');
  assert.match(reg.text, /name="account_type" value="player"/);
  assert.match(reg.text, /name="account_type" value="rater"/);
  const before = h.mailer.outbox.length;
  const signup = await anon.post('/register').type('form').send({
    _csrf: h.csrfFrom(reg.text), name: 'Val Player', email: 'val@test.com', password: 'Slapshot!Goal47', password_confirm: 'Slapshot!Goal47', account_type: 'player',
  });
  assert.match(signup.text, /Check your email/);
  const val = await h.db.one(`SELECT * FROM users WHERE email = 'val@test.com'`);
  assert.deepStrictEqual([val.role, val.status], ['player', 'unverified']);
  assert.ok(!h.mailer.outbox.slice(before).some((m) => /Access request/.test(m.subject)), 'no admin approval needed');
  // Can't sign in until the email is confirmed
  const lp = await anon.get('/login');
  const early = await anon.post('/login').type('form').send({ _csrf: h.csrfFrom(lp.text), email: 'val@test.com', password: 'Slapshot!Goal47' });
  assert.match(early.text, /Confirm your email first/);
  // A bad or reused link does nothing
  assert.strictEqual((await anon.get('/verify-email?token=nope')).status, 400);
  const mail = h.mailer.outbox.slice(before).find((m) => m.to === 'val@test.com' && /Confirm your GURHA Ratings account/.test(m.subject));
  const link = /(\/verify-email\?token=[A-Za-z0-9_-]+)/.exec(mail.text)[1];
  const verified = await anon.get(link);
  assert.strictEqual(verified.headers.location, '/players', 'signed straight in');
  assert.strictEqual((await h.db.one(`SELECT status FROM users WHERE id = $1`, [val.id])).status, 'approved');
  assert.strictEqual((await anon.get(link)).status, 400, 'links are single-use');

  // Signing in later: password only, no second factor
  const player = h.request.agent(app);
  const lp2 = await player.get('/login');
  const login = await player.post('/login').type('form').send({ _csrf: h.csrfFrom(lp2.text), email: 'val@test.com', password: 'Slapshot!Goal47' });
  assert.strictEqual(login.headers.location, '/players');

  // Read-only: can browse leagues, teams, players and ratings
  const leagues = await player.get('/players');
  assert.strictEqual(leagues.status, 200);
  assert.match(leagues.text, /league-crest">D2</);
  assert.doesNotMatch(leagues.text, /By you|You've rated|haven't rated/);
  const owls = await h.db.one(`SELECT id FROM teams WHERE name = 'Owls'`);
  const team = await player.get(`/teams/${owls.id}`);
  assert.match(team.text, /Viewable, Vic/);
  assert.doesNotMatch(team.text, /\/rate"/, 'no Rate buttons');
  assert.doesNotMatch(team.text, /roster\/new|Make captain/, 'no roster or captain tools');
  const playerPage = await player.get(`/players/${vic.id}`);
  assert.match(playerPage.text, /Submitted ratings/);
  assert.match(playerPage.text, /8\.00/, 'sees the average');
  assert.doesNotMatch(playerPage.text, /Rate this player|Edit player|Edit rating/);
  assert.strictEqual((await player.get(`/reports/teams?team=${owls.id}`)).status, 200);

  // …but can't rate, edit rosters or reach admin
  const rateForm = await player.get(`/players/${vic.id}/rate`);
  assert.strictEqual(rateForm.status, 403);
  assert.match(rateForm.text, /Player accounts can see ratings/);
  assert.strictEqual((await h.post(player, `/players/${vic.id}/rate`, fullRating())).status, 403);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [vic.id])).n, 1);
  assert.strictEqual((await player.get('/admin')).status, 403);
  assert.strictEqual((await player.get(`/teams/${owls.id}/roster/new`)).status, 403);
  const account = await player.get('/account');
  assert.match(account.text, /Player \(read only\)/);
  assert.doesNotMatch(account.text, /Two-step/);

  // Admin can switch roles both ways
  await h.post(admin, `/admin/users/${val.id}/make-rater`, {}, '/admin/users');
  assert.strictEqual((await player.get(`/players/${vic.id}/rate`)).status, 200, 'takes effect on the next request');
  await h.post(admin, `/admin/users/${val.id}/make-player`, {}, '/admin/users');
  assert.strictEqual((await player.get(`/players/${vic.id}/rate`)).status, 403);
});

test('captains: assigned by a rater, add and edit names and numbers on their own team only', async () => {
  await h.createUser({ email: 'cp-admin@test.com', name: 'CP Admin', role: 'admin' });
  const admin = await h.login(app, 'cp-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Rick', last_name: 'Roster', team: 'Cap Team', division: 'C2', jersey_number: '7' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Ollie', last_name: 'Other', team: 'Other Team', division: 'C2', jersey_number: '9' }, '/admin/players/new');
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Cap Team'`);
  const other = await h.db.one(`SELECT id FROM teams WHERE name = 'Other Team'`);
  const rick = await h.db.one(`SELECT id FROM players WHERE last_name = 'Roster'`);
  const ollie = await h.db.one(`SELECT id FROM players WHERE last_name = 'Other'`);
  await h.post(admin, `/players/${rick.id}/rate`, fullRating());
  await h.createUser({ email: 'cp-rater@test.com', name: 'CP Rater' });
  const rater = await h.login(app, 'cp-rater@test.com');
  const cap = await h.createUser({ email: 'cap@test.com', name: 'Cathy Captain', role: 'player' });

  // A rater makes a registered player the captain
  assert.match((await rater.get(`/teams/${team.id}`)).text, /Make captain/);
  await h.post(rater, `/teams/${team.id}/captain`, { action: 'add', email: 'nobody@test.com' }, `/teams/${team.id}`);
  assert.strictEqual((await h.db.one('SELECT role FROM users WHERE id = $1', [cap.id])).role, 'player');
  await h.post(rater, `/teams/${team.id}/captain`, { action: 'add', email: 'CAP@test.com' }, `/teams/${team.id}`);
  const after = await h.db.one('SELECT role, captain_team_id FROM users WHERE id = $1', [cap.id]);
  assert.deepStrictEqual([after.role, after.captain_team_id], ['captain', team.id]);
  assert.ok(h.mailer.outbox.some((m) => m.to === 'cap@test.com' && /captain of Cap Team/.test(m.subject)));
  // Players can't assign captains; raters/admins can't be made captain
  const pl = await h.createUser({ email: 'cp-player@test.com', name: 'CP Player', role: 'player' });
  const plAgent = await h.login(app, 'cp-player@test.com');
  assert.strictEqual((await h.post(plAgent, `/teams/${team.id}/captain`, { action: 'add', email: 'cp-player@test.com' })).status, 403);
  await h.post(rater, `/teams/${team.id}/captain`, { action: 'add', email: 'cp-rater@test.com' }, `/teams/${team.id}`);
  assert.strictEqual((await h.db.one(`SELECT role FROM users WHERE email = 'cp-rater@test.com'`)).role, 'rater');

  // The captain (who uses 2FA) can add a player and edit names and numbers on their team
  const captain = await h.login(app, 'cap@test.com');
  const teamPage = (await captain.get(`/teams/${team.id}`)).text;
  assert.match(teamPage, new RegExp(`href="/teams/${team.id}/roster/new"`));
  assert.match(teamPage, new RegExp(`href="/teams/${team.id}/roster/${rick.id}/edit\\?back=[^"]*">Edit`));
  assert.doesNotMatch(teamPage, /\/rate"/, 'captains still cannot rate');
  const add = await h.post(captain, `/teams/${team.id}/roster`, { first_name: 'Nina', last_name: 'Newbie', jersey_number: '#23' }, `/teams/${team.id}/roster/new`);
  assert.strictEqual(add.status, 302);
  const nina = await h.db.one(`SELECT p.id, tr.jersey_number, tr.is_sub FROM players p JOIN season_players sp ON sp.player_id = p.id JOIN team_rosters tr ON tr.season_player_id = sp.id WHERE p.last_name = 'Newbie'`);
  assert.deepStrictEqual([nina.jersey_number, nina.is_sub], ['23', false]);
  const dup = await h.post(captain, `/teams/${team.id}/roster`, { first_name: 'Nina', last_name: 'Newbie' }, `/teams/${team.id}/roster/new`);
  assert.match(dup.text, /already on Cap Team/);

  const edit = await h.post(captain, `/teams/${team.id}/roster/${rick.id}`, { first_name: 'Richard', last_name: 'Roster', jersey_number: '17' }, `/teams/${team.id}/roster/${rick.id}/edit`);
  assert.match((await captain.get(edit.headers.location.split('#')[0])).text, /Saved: name Rick Roster → Richard Roster; number #7 → #17/);
  const rickNow = await h.db.one(`SELECT p.first_name, tr.jersey_number FROM players p JOIN season_players sp ON sp.player_id = p.id JOIN team_rosters tr ON tr.season_player_id = sp.id WHERE p.id = $1`, [rick.id]);
  assert.deepStrictEqual([rickNow.first_name, rickNow.jersey_number], ['Richard', '17']);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [rick.id])).n, 1, 'ratings untouched');
  // Bad input is refused
  assert.strictEqual((await h.post(captain, `/teams/${team.id}/roster/${rick.id}`, { first_name: '', last_name: 'X', jersey_number: '1' }, `/teams/${team.id}/roster/${rick.id}/edit`)).status, 422);

  // Not another team, not another team's player, not ratings
  assert.strictEqual((await captain.get(`/teams/${other.id}/roster/new`)).status, 403);
  assert.strictEqual((await h.post(captain, `/teams/${other.id}/roster/${ollie.id}`, { first_name: 'Hacked', last_name: 'Name' })).status, 403);
  assert.strictEqual((await h.post(captain, `/teams/${team.id}/roster/${ollie.id}`, { first_name: 'Hacked', last_name: 'Name' })).status, 404);
  assert.strictEqual((await h.db.one('SELECT first_name FROM players WHERE id = $1', [ollie.id])).first_name, 'Ollie');
  assert.strictEqual((await captain.get(`/players/${rick.id}/rate`)).status, 403);
  const r = await h.db.one('SELECT id FROM ratings WHERE player_id = $1', [rick.id]);
  assert.strictEqual((await h.post(captain, `/admin/ratings/${r.id}`, fullRating({ admin_reason: 'x' }))).status, 403);

  // Removing the captain makes them a player again
  await h.post(rater, `/teams/${team.id}/captain`, { action: 'remove', user_id: String(cap.id) }, `/teams/${team.id}`);
  assert.deepStrictEqual(Object.values(await h.db.one('SELECT role, captain_team_id FROM users WHERE id = $1', [cap.id])), ['player', null]);
  assert.strictEqual((await captain.get(`/teams/${team.id}/roster/new`)).status, 403);
  assert.ok(pl);
});

test('paper forms: admin prints a multi-player sheet and enters it; paper raters cannot sign in', async () => {
  await h.createUser({ email: 'pf-admin@test.com', name: 'Paper Admin', role: 'admin' });
  const admin = await h.login(app, 'pf-admin@test.com');
  for (const [first, last, jersey] of [['Pat', 'Paperson', '4'], ['Quinn', 'Quill', '9'], ['Rae', 'Ream', '12']]) {
    await h.post(admin, '/admin/players', { first_name: first, last_name: last, team: 'Pens', division: 'C1', jersey_number: jersey }, '/admin/players/new');
  }
  await h.post(admin, '/admin/players', { first_name: 'Sam', last_name: 'Subber', team: 'Other', division: 'C1' }, '/admin/players/new');
  const pens = await h.db.one(`SELECT id FROM teams WHERE name = 'Pens'`);
  const ids = Object.fromEntries((await h.db.many(`SELECT id, last_name FROM players WHERE last_name IN ('Paperson', 'Quill', 'Ream', 'Subber')`)).map((p) => [p.last_name, p.id]));

  // Raters and viewers can't reach paper forms
  await h.createUser({ email: 'pf-rater@test.com', name: 'Online Rater' });
  const rater = await h.login(app, 'pf-rater@test.com');
  assert.strictEqual((await rater.get('/admin/paper')).status, 403);
  assert.strictEqual((await h.post(rater, '/admin/paper/forms', { team_ids: String(pens.id) })).status, 403);

  // Team page offers admins a print button; creating a form for one team goes straight to the print view
  assert.match((await admin.get(`/teams/${pens.id}`)).text, /Print paper form/);
  const created = await h.post(admin, '/admin/paper/forms', { team_ids: String(pens.id), blank_rows: '2', guide: '1' }, '/admin/paper');
  assert.strictEqual(created.status, 302);
  const form = await h.db.one('SELECT * FROM paper_forms ORDER BY id DESC LIMIT 1');
  assert.strictEqual(created.headers.location, `/admin/paper/forms/${form.id}/print?guide=1`);
  assert.match(form.code, /^PF-\d{4}$/);
  const print = await admin.get(created.headers.location);
  assert.strictEqual(print.status, 200);
  for (const name of ['Paperson, Pat', 'Quill, Quinn', 'Ream, Rae']) assert.ok(print.text.includes(name), name);
  assert.strictEqual((print.text.match(/write in name/g) || []).length, 2);
  assert.match(print.text, new RegExp(`${form.code}<small>Page 1 of 2`));
  assert.match(print.text, /Rating guide/);
  assert.match((await admin.get('/admin/paper')).text, new RegExp(form.code));

  // Online rating already exists for Ream by the online rater (paper copy for them is skipped)
  await h.post(rater, `/players/${ids.Ream}/rate`, fullRating());

  const enterUrl = `/admin/paper/forms/${form.id}/enter`;
  const enterPage = await admin.get(enterUrl);
  assert.strictEqual(enterPage.status, 200);
  assert.match(enterPage.text, /New paper rater/);
  const row = (i, o = {}) => {
    const out = { [`r${i}_s${OVERALL}`]: '7', [`r${i}_notes`]: 'Solid' };
    for (const [k, v] of Object.entries(o)) out[k === 's' ? `r${i}_s${OVERALL}` : `r${i}_${k}`] = v;
    return out;
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const send = (agent, fields, file) => {
    let req = agent.post(enterUrl);
    for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
    if (file) req = req.attach('scan', file.buf, { filename: file.name, contentType: file.type });
    return req;
  };

  // Errors: no rater, a partial row, and a number that isn't on the scale; nothing is saved
  const bad = await send(admin, { _csrf: h.csrfFrom(enterPage.text), rater_id: 'new', new_rater_name: '', ...row(0, { s: '' }), ...row(1, { s: '2.5' }) });
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /Enter the new paper rater&#39;s name/);
  assert.match(bad.text, /Row 1 \(Pat Paperson\): Overall rating: choose a level/);
  assert.match(bad.text, /Row 2 \(Quinn Quill\): Overall rating: .*2\.5.* isn&#39;t a scale value/);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM paper_submissions')).n, 0);

  // Missing CSRF on the multipart form is rejected
  assert.strictEqual((await send(admin, { rater_id: 'new', new_rater_name: 'X', ...row(0) })).status, 403);

  // A bad scan type is rejected
  const badScan = await send(admin, { _csrf: h.csrfFrom(enterPage.text), rater_id: 'new', new_rater_name: 'Paula Pen', ...row(0) }, { buf: Buffer.from('<script>alert(1)</script>'), name: 'x.png', type: 'image/png' });
  assert.strictEqual(badScan.status, 422);
  assert.match(badScan.text, /PDF or a photo/);

  // Good entry for a new paper rater: rows 1, 2 and a write-in (row 4); row 3 left blank
  const ok = await send(admin, {
    _csrf: h.csrfFrom(enterPage.text), rater_id: 'new', new_rater_name: 'Paula Pen', new_rater_email: 'paula@test.com',
    ...row(0), ...row(1, { notes: 'Fades late' }), ...row(3, { player: String(ids.Subber), s: '2' }),
  }, { buf: png, name: 'sheet.png', type: 'image/png' });
  assert.strictEqual(ok.status, 302, ok.text);
  const paula = await h.db.one(`SELECT * FROM users WHERE email = 'paula@test.com'`);
  assert.deepStrictEqual([paula.role, paula.status, paula.can_login], ['rater', 'approved', false]);
  const saved = await h.db.many(`SELECT id, player_id, source, evidence, final_level FROM ratings WHERE rater_id = $1 ORDER BY player_id`, [paula.id]);
  assert.deepStrictEqual(saved.map((r) => r.player_id).sort(), [ids.Paperson, ids.Quill, ids.Subber].sort());
  assert.ok(saved.every((r) => r.source === 'paper'));
  const quill = saved.find((r) => r.player_id === ids.Quill);
  assert.deepStrictEqual([quill.evidence, quill.final_level], ['Fades late', null]);
  const subGrade = await h.db.one('SELECT grade, score FROM rating_scores WHERE rating_id = $1 AND category_id = $2', [saved.find((r) => r.player_id === ids.Subber).id, OVERALL]);
  assert.deepStrictEqual([subGrade.grade, Number(subGrade.score)], ['D2:M', 2]);
  const sub = await h.db.one('SELECT * FROM paper_submissions WHERE rater_id = $1', [paula.id]);
  assert.strictEqual(sub.scan_type, 'image/png');

  // Detail page lists the entry; scan is served to admins only
  const detail = await admin.get(`/admin/paper/forms/${form.id}`);
  assert.match(detail.text, /Paula Pen/);
  const scan = await admin.get(`/admin/paper/submissions/${sub.id}/scan`);
  assert.strictEqual(scan.status, 200);
  assert.strictEqual(scan.headers['content-type'], 'image/png');
  assert.strictEqual((await rater.get(`/admin/paper/submissions/${sub.id}/scan`)).status, 403);

  // Player page shows it came from paper
  const pat = await admin.get(`/players/${ids.Paperson}`);
  assert.match(pat.text, new RegExp(`paper · <a href="/admin/paper/forms/${form.id}">${form.code}`));

  // Entering the online rater's sheet: Ream is skipped (already rated), Paperson saved
  const page2 = await admin.get(enterUrl);
  const second = await send(admin, { _csrf: h.csrfFrom(page2.text), rater_id: String((await h.db.one(`SELECT id FROM users WHERE email = 'pf-rater@test.com'`)).id), ...row(0), ...row(2) });
  assert.strictEqual(second.status, 302);
  const flashPage = await admin.get(second.headers.location);
  assert.match(flashPage.text, /Saved 1 rating/);
  assert.match(flashPage.text, /Skipped 1 row.*Rae Ream \(row 3\)/);

  // Paper raters can't sign in or reset a password, and don't appear in Users
  const anon = h.request.agent(app);
  const lp = await anon.get('/login');
  const login = await anon.post('/login').type('form').send({ _csrf: h.csrfFrom(lp.text), email: 'paula@test.com', password: '!' });
  assert.notStrictEqual(login.headers.location, '/mfa');
  assert.doesNotMatch((await admin.get('/admin/users')).text, /Paula Pen/);
  assert.match((await admin.get('/admin/paper')).text, /Paula Pen/);

  // A form with entries can't be deleted
  await h.post(admin, `/admin/paper/forms/${form.id}/delete`, {}, '/admin/paper');
  assert.ok(await h.db.one('SELECT id FROM paper_forms WHERE id = $1', [form.id]));

  // The paper rater later requests an account with the same email: same record, ratings kept
  const reg = await anon.get('/register');
  const r = await anon.post('/register').type('form').send({
    _csrf: h.csrfFrom(reg.text), name: 'Paula Pen', email: 'paula@test.com', password: 'Slapshot!Goal47', password_confirm: 'Slapshot!Goal47', account_type: 'rater',
  });
  assert.strictEqual(r.status, 200);
  const after = await h.db.one(`SELECT id, can_login, status FROM users WHERE email = 'paula@test.com'`);
  assert.deepStrictEqual([after.id, after.can_login, after.status], [paula.id, true, 'pending']);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE rater_id = $1', [paula.id])).n, 3);
});

test('admins change or disqualify ratings only with a reason; disqualified ratings are not counted', async () => {
  await h.createUser({ email: 'dq-admin@test.com', name: 'DQ Admin', role: 'admin' });
  const admin = await h.login(app, 'dq-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Dee', last_name: 'Queue', team: 'Gulls', division: 'D2' }, '/admin/players/new');
  const dee = await h.db.one(`SELECT id FROM players WHERE last_name = 'Queue'`);
  await h.createUser({ email: 'dq-rater@test.com', name: 'Over Rater' });
  const rater = await h.login(app, 'dq-rater@test.com');

  const form = await rater.get(`/players/${dee.id}/rate`);
  assert.match(form.text, /<strong>Ratings should reflect where you think the player is in relation to the league/);
  // One combined rating: a single level scale, no Skating / Puck Skills / … sections
  assert.strictEqual((form.text.match(/class="grade-scale"/g) || []).length, 1);
  assert.match(form.text, /Overall rating/);
  assert.doesNotMatch(form.text, /category-title">[^<]*(Skating|Puck Skills|Shooting)/);
  await h.post(rater, `/players/${dee.id}/rate`, fullRating());
  const rating = await h.db.one('SELECT id FROM ratings WHERE player_id = $1', [dee.id]);

  // Changing a rating needs a reason
  const editUrl = `/admin/ratings/${rating.id}`;
  const noReason = await h.post(admin, editUrl, fullRating({ [S]: 'A' }), `${editUrl}/edit`);
  assert.strictEqual(noReason.status, 422);
  assert.match(noReason.text, /Enter a reason for changing this rating/);
  assert.strictEqual((await h.db.one('SELECT grade FROM rating_scores WHERE rating_id = $1 AND category_id = $2', [rating.id, OVERALL])).grade, 'C2:M');

  // Raters can't disqualify
  assert.strictEqual((await h.post(rater, `${editUrl}/disqualify`, { reason: 'x' })).status, 403);

  // Disqualifying needs a reason
  await h.post(admin, `${editUrl}/disqualify`, { reason: '  ' }, `/players/${dee.id}`);
  assert.strictEqual((await h.db.one('SELECT disqualified_at FROM ratings WHERE id = $1', [rating.id])).disqualified_at, null);

  await h.post(admin, `${editUrl}/disqualify`, { reason: 'Rated a beginner as an A player' }, `/players/${dee.id}`);
  const dq = await h.db.one('SELECT disqualified_at, disqualified_reason FROM ratings WHERE id = $1', [rating.id]);
  assert.ok(dq.disqualified_at);
  assert.strictEqual(dq.disqualified_reason, 'Rated a beginner as an A player');
  const adminView = await admin.get(`/players/${dee.id}`);
  assert.match(adminView.text, /No ratings yet/);
  assert.match(adminView.text, /1 rating was disqualified/);
  assert.match(adminView.text, /Rated a beginner as an A player/);
  assert.match(adminView.text, /Reinstate/);
  const raterView = await rater.get(`/players/${dee.id}`);
  assert.match(raterView.text, /disqualified/);
  assert.doesNotMatch(raterView.text, /Rated a beginner as an A player/, 'reason is admin-only');
  // Still counts as rated, so the rater can't just submit again
  assert.strictEqual((await h.post(rater, `/players/${dee.id}/rate`, fullRating())).status, 409);

  // Reinstating needs a reason too
  await h.post(admin, `${editUrl}/reinstate`, { reason: '' }, `/players/${dee.id}`);
  assert.ok((await h.db.one('SELECT disqualified_at FROM ratings WHERE id = $1', [rating.id])).disqualified_at);
  await h.post(admin, `${editUrl}/reinstate`, { reason: 'Talked to the rater; it was a mix-up' }, `/players/${dee.id}`);
  assert.strictEqual((await h.db.one('SELECT disqualified_at FROM ratings WHERE id = $1', [rating.id])).disqualified_at, null);
  assert.match((await admin.get(`/players/${dee.id}`)).text, /8\.00/);

  const actions = (await h.db.many(`SELECT action, details->>'reason' AS reason FROM audit_log WHERE entity = 'rating' AND entity_id = $1 AND action <> 'rating_created' ORDER BY id`, [rating.id]));
  assert.deepStrictEqual(actions.map((a) => [a.action, a.reason]), [
    ['rating_disqualified', 'Rated a beginner as an A player'],
    ['rating_reinstated', 'Talked to the rater; it was a mix-up'],
  ]);
});

test('migration 011 removes ratings made with separate categories, logging each one', async () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'migrations', '011_remove_category_ratings.sql'), 'utf8');
  const season = await h.db.one(`INSERT INTO seasons (name) VALUES ('Cleanup Season') RETURNING id`);
  const player = await h.db.one(`INSERT INTO players (first_name, last_name) VALUES ('Clean', 'Up') RETURNING id`);
  const raters = [];
  for (const e of ['c1', 'c2', 'c3']) raters.push((await h.createUser({ email: `${e}@cleanup.test`, name: e })).id);
  const skating = (await h.db.one(`SELECT id FROM categories WHERE key = 'skating'`)).id;
  const mk = async (rater, scale, cat, score, grade) => {
    const r = await h.db.one('INSERT INTO ratings (season_id, player_id, rater_id, scale, evidence) VALUES ($1, $2, $3, $4, $5) RETURNING id', [season.id, player.id, rater, scale, 'note']);
    await h.db.query('INSERT INTO rating_scores (rating_id, category_id, score, grade) VALUES ($1, $2, $3, $4)', [r.id, cat, score, grade]);
    return r.id;
  };
  const oldScale = await mk(raters[0], 1, skating, 9, null); // 0–11 scale
  const oldCats = await mk(raters[1], 2, skating, 8, 'C2:H'); // level scale, by category
  await h.db.query('INSERT INTO rating_scores (rating_id, category_id, score) VALUES ($1, $2, 8)', [oldCats, OVERALL]); // carried-over overall
  const current = await mk(raters[2], 2, OVERALL, 7, 'C2:M');

  await h.db.query(sql);
  const left = (await h.db.many('SELECT id FROM ratings WHERE player_id = $1', [player.id])).map((r) => r.id);
  assert.deepStrictEqual(left, [current]);
  const logged = await h.db.many(`SELECT entity_id, details FROM audit_log WHERE action = 'rating_deleted' AND entity_id = ANY($1::int[]) ORDER BY entity_id`, [[oldScale, oldCats]]);
  assert.deepStrictEqual(logged.map((l) => [l.entity_id, l.details.scale, l.details.player_id]), [[oldScale, '0-11', player.id], [oldCats, 'levels', player.id]]);
  assert.strictEqual(logged[0].details.scores[0].category, 'Skating');
  // Running it again changes nothing
  await h.db.query(sql);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [player.id])).n, 1);
});

test('Teams tab: league → team summary with a Score and average per player, coloured against the cap', async () => {
  await h.createUser({ email: 'cap-admin@test.com', name: 'Cap Admin', role: 'admin' });
  const admin = await h.login(app, 'cap-admin@test.com');
  for (const [first, last] of [['Ann', 'One'], ['Bob', 'Two'], ['Cal', 'Three']]) {
    await h.post(admin, '/admin/players', { first_name: first, last_name: last, team: 'Capitals', division: 'Cap League' }, '/admin/players/new');
  }
  const caps = await h.db.one(`SELECT id FROM teams WHERE name = 'Capitals'`);
  const ids = Object.fromEntries((await h.db.many(`SELECT id, last_name FROM players WHERE last_name IN ('One', 'Two', 'Three')`)).map((p) => [p.last_name, p.id]));
  // Ann 14 (B1/A2 Medium), Bob 11 (C1/B2 Medium); Cal unrated → Score 25, average 12.50 over 2 rated
  await h.post(admin, `/players/${ids.One}/rate`, fullRating({ [S]: 'B1/A2:M' }));
  await h.post(admin, `/players/${ids.Two}/rate`, fullRating({ [S]: 'C1/B2:M' }));

  // Teams tab starts with leagues, like the Players tab. "Cap League" isn't a level → no automatic cap.
  const leagues = await admin.get('/reports/teams');
  assert.match(leagues.text, /href="\/reports\/leagues\/Cap%20League"/);
  assert.match(leagues.text, /No cap/);
  const league = await admin.get('/reports/leagues/Cap%20League');
  assert.match(league.text, /href="\/reports\/teams\?team=\d+"/);
  assert.match(league.text, /team-score score-none[\s\S]*?25\.00/);
  assert.match(league.text, /team-figures[\s\S]*?Avg \/ player<\/span> <strong>12\.50<\/strong>/, 'avg sits with the Score');

  const setCap = async (v) => h.post(admin, '/admin/league-caps', { division: 'Cap League', max_points: v }, '/reports/leagues/Cap%20League');
  const statusAt = async () => /team-score score-(\w+) team-score-big/.exec((await admin.get(`/reports/teams?team=${caps.id}`)).text)[1];
  // An admin's cap override is used as entered
  await setCap('25');
  assert.strictEqual(await statusAt(), 'green');
  await setCap('22'); // 3 over
  assert.strictEqual(await statusAt(), 'yellow');
  await setCap('17'); // 8 over
  assert.strictEqual(await statusAt(), 'orange');
  await setCap('12'); // 13 over
  assert.strictEqual(await statusAt(), 'red');
  assert.match((await admin.get('/reports/leagues/Cap%20League')).text, /Points cap:<\/strong> 12\.00 per team[\s\S]*name="cap_per_player"[^>]*value="0.71"/);
  const summary = await admin.get(`/reports/teams?team=${caps.id}`);
  assert.match(summary.text, /<strong>25\.00<\/strong><span class="ts-cap"> \/ 12\.00/);
  assert.match(summary.text, /13\.00 points over the 12\.00 cap/);
  assert.match(summary.text, /Avg \/ player<\/span> <strong>12\.50<\/strong><span class="ts-cap"> \/ 0\.71/, 'mirrors the Score: avg / the cap per player (12 ÷ 17)');
  assert.match(summary.text, /1 unrated count as 0/);
  assert.match(summary.text, /href="\/reports\/leagues\/Cap%20League"/, 'crumbs back to the league');

  // Clearing the override; only admins can set it
  await setCap('');
  assert.strictEqual(await statusAt(), 'none');
  await h.createUser({ email: 'cap-rater@test.com', name: 'Cap Rater' });
  const rater = await h.login(app, 'cap-rater@test.com');
  assert.strictEqual((await h.post(rater, '/admin/league-caps', { division: 'Cap League', max_points: '99' })).status, 403);
  assert.doesNotMatch((await rater.get('/reports/leagues/Cap%20League')).text, /Cap override<\/strong>/);

  // A league named after a level gets the automatic cap: 17 × its middle points (C1/B2: 17 × 11 = 187)
  await h.post(admin, '/admin/players', { first_name: 'Lev', last_name: 'Elled', team: 'Level Team', division: 'C1B2' }, '/admin/players/new');
  const lev = await admin.get('/reports/leagues/C1B2');
  assert.match(lev.text, /cap 187\.00 points per team \(17 × 11, the middle points of C1\/B2\)/);
  const levTeam = await h.db.one(`SELECT id FROM teams WHERE name = 'Level Team'`);
  assert.match((await admin.get(`/reports/teams?team=${levTeam.id}`)).text, /Cap = 17 × 11 \(middle points of C1\/B2\)/);
});

test('export: League, Team, Player, Number, Rating as CSV and a printable page', async () => {
  await h.createUser({ email: 'exp-admin@test.com', name: 'Exp Admin', role: 'admin' });
  const admin = await h.login(app, 'exp-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Zed', last_name: 'Zulu', team: 'Exporters', division: 'Exp League', jersey_number: '10' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Amy', last_name: 'Alpha', team: 'Exporters', division: 'Exp League', jersey_number: '2' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Bad', last_name: '=cmd', team: 'Exporters', division: 'Exp League', jersey_number: '30' }, '/admin/players/new');
  const amy = await h.db.one(`SELECT id FROM players WHERE last_name = 'Alpha'`);
  await h.post(admin, `/players/${amy.id}/rate`, fullRating({ [S]: 'C1/B2:H' }));

  const csv = await admin.get('/reports/export.csv?league=Exp%20League');
  assert.strictEqual(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /attachment; filename="gurha-.*exp-league\.csv"/);
  const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.deepStrictEqual(lines, [
    'League,Team,Player,Number,Rating,Level',
    'Exp League,Exporters,"Alpha, Amy",2,12.00,C1/B2',
    'Exp League,Exporters,"Zulu, Zed",10,,',
    "Exp League,Exporters,\"'=cmd, Bad\",30,,", // formula-looking text is neutralised
    'Exp League,Exporters,Team points total,,12.00,', // no cap: the league name isn't a level
    'Exp League,Exporters,Average per player,,12.00,C1/B2', // over rated regular players
    'Exp League,Exporters,Compliance,,,No rules set',
  ]);

  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Exporters'`);
  const one = await admin.get(`/reports/export.csv?team=${team.id}`);
  assert.strictEqual(one.text.trim().split('\r\n').length, 7);
  assert.match((await admin.get('/reports/export.csv')).text, /Exp League,Exporters,"Alpha, Amy"/);

  const page = await admin.get('/reports/export?league=Exp%20League');
  assert.match(page.text, /Download CSV/);
  assert.match(page.text, /href="\/reports\/export\.csv\?league=Exp\+League"/);
  assert.match(page.text, /Alpha, Amy[\s\S]*Zulu, Zed/);
  assert.match((await admin.get('/reports/teams')).text, /href="\/reports\/export"/);
});

test('raters add unlisted players to a team, rate them, and admins merge them into the real player', async () => {
  await h.createUser({ email: 'ul-admin@test.com', name: 'UL Admin', role: 'admin' });
  const admin = await h.login(app, 'ul-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Real', last_name: 'Rostered', team: 'Unlisted FC', division: 'UL League', jersey_number: '21' }, '/admin/players/new');
  const real = await h.db.one(`SELECT id FROM players WHERE last_name = 'Rostered'`);
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Unlisted FC'`);
  await h.createUser({ email: 'ul-rater@test.com', name: 'UL Rater' });
  const rater = await h.login(app, 'ul-rater@test.com');

  assert.match((await rater.get(`/teams/${team.id}`)).text, /Add unlisted player/);
  const url = `/teams/${team.id}/add-player`;
  const form = await rater.get(url);
  assert.match(form.text, /Brief description/);

  // Validation: needs a name or number, and a description
  const empty = await h.post(rater, url, { name: '', number: '', note: '' }, url);
  assert.strictEqual(empty.status, 422);
  assert.match(empty.text, /Enter a name, a number, or both/);
  assert.match(empty.text, /Add a brief description/);

  // Number only → "Unlisted #12", added as a non-counting spot, straight to the rating form
  const added = await h.post(rater, url, { name: '', number: '#12', note: 'Red helmet, wearing 12 but rostered as 21' }, url);
  assert.strictEqual(added.status, 302);
  const p = await h.db.one(`SELECT * FROM players WHERE added_by IS NOT NULL AND last_name = '#12'`);
  assert.strictEqual(p.first_name, 'Unlisted');
  assert.strictEqual(added.headers.location, `/players/${p.id}/rate?back=${encodeURIComponent(`/teams/${team.id}`)}`);
  const spot = await h.db.one(`SELECT tr.jersey_number, tr.is_sub FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1`, [p.id]);
  assert.deepStrictEqual([spot.jersey_number, spot.is_sub], ['12', true]);
  assert.strictEqual((await h.post(rater, `/players/${p.id}/rate`, fullRating({ [S]: 'A' }))).status, 302);

  // A second rater adding the same person reuses the record
  await h.createUser({ email: 'ul-rater2@test.com', name: 'UL Rater Two' });
  const rater2 = await h.login(app, 'ul-rater2@test.com');
  const again = await h.post(rater2, url, { number: '12', note: 'same guy' }, url);
  assert.strictEqual(again.headers.location, `/players/${p.id}/rate?back=${encodeURIComponent(`/teams/${team.id}`)}`);
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM players WHERE added_by IS NOT NULL AND last_name = '#12'`)).n, 1);

  // Name + number
  await h.post(rater, url, { name: 'Mike Van Dam', number: '7', note: 'Not on the roster' }, url);
  assert.ok(await h.db.one(`SELECT id FROM players WHERE first_name = 'Mike Van' AND last_name = 'Dam' AND added_by IS NOT NULL`));

  // Team page lists them separately with the description; they don't count toward the Score
  const teamPage = await rater.get(`/teams/${team.id}`);
  assert.match(teamPage.text, /Added by raters[\s\S]*#12, Unlisted[\s\S]*Red helmet/);
  assert.match((await admin.get(`/reports/teams?team=${team.id}`)).text, /Sum of 1 player&#39;s final rating \(1 full-time \+ 0 subs\)/);
  assert.match((await admin.get(`/reports/export.csv?team=${team.id}`)).text, /"#12, Unlisted \(Added\)",12,20\.00/);

  // Viewers can't add
  await h.createUser({ email: 'ul-viewer@test.com', name: 'UL Viewer', role: 'player' });
  const viewer = await h.login(app, 'ul-viewer@test.com');
  assert.strictEqual((await viewer.get(url)).status, 403);
  assert.doesNotMatch((await viewer.get(`/teams/${team.id}`)).text, /Add unlisted player/);

  // Admin sees who added them and merges them into the rostered player; the rating moves over
  const page = await admin.get(`/players/${p.id}`);
  assert.match(page.text, /Added by a rater<\/strong> \(UL Rater\)/);
  assert.match(page.text, /this is really/);
  await h.post(admin, '/admin/players/merge', { keep_id: String(real.id), drop_id: String(p.id), return_to: 'player' }, `/players/${p.id}`);
  assert.strictEqual(await h.db.one('SELECT id FROM players WHERE id = $1', [p.id]), null);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [real.id])).n, 1);
  const realSpot = await h.db.one(`SELECT tr.jersey_number, tr.is_sub FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND tr.team_id = $2`, [real.id, team.id]);
  assert.deepStrictEqual([realSpot.jersey_number, realSpot.is_sub], ['21', false], 'keeps the rostered number and regular spot');
});

test('editing a player: name and number changes save, show what changed, and typed numbers are never dropped', async () => {
  await h.createUser({ email: 'ed-admin@test.com', name: 'Ed Admin', role: 'admin' });
  const admin = await h.login(app, 'ed-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Eddie', last_name: 'Edit', team: 'Editors', division: 'Ed League', jersey_number: '9' }, '/admin/players/new');
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Edit'`);
  const editUrl = `/admin/players/${p.id}/edit`;
  const spotId = () => h.db.one(`SELECT tr.id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1`, [p.id]);
  const jersey = async () => (await h.db.one(`SELECT tr.jersey_number FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1`, [p.id])).jersey_number;
  const base = async () => {
    const s = await spotId();
    return { first_name: 'Eddie', last_name: 'Edit', active: 'on', on_roster: 'on', membership_ids: String(s.id), [`m_${s.id}_jersey`]: '9' };
  };

  // Change the name and the number in the team's box
  const s1 = await spotId();
  const r1 = await h.post(admin, `/admin/players/${p.id}`, { ...(await base()), first_name: 'Edward', [`m_${s1.id}_jersey`]: '19' }, editUrl);
  assert.strictEqual(r1.status, 302);
  const shown = await admin.get(`/players/${p.id}`);
  assert.match(shown.text, /Saved: name Eddie Edit → Edward Edit; .*Editors #9 → Editors #19/);
  assert.match(shown.text, /Edward Edit/);
  assert.strictEqual(await jersey(), '19');
  assert.match((await admin.get(`/players/${p.id}`)).headers['cache-control'], /no-store/);

  // A number typed in the "add to a team" box with no team goes to the player's only team
  await h.post(admin, `/admin/players/${p.id}`, { ...(await base()), first_name: 'Edward', [`m_${s1.id}_jersey`]: '19', jersey_number: '27' }, editUrl);
  assert.strictEqual(await jersey(), '27');

  // Saving with nothing different says so
  await h.post(admin, `/admin/players/${p.id}`, { ...(await base()), first_name: 'Edward', [`m_${s1.id}_jersey`]: '27' }, editUrl);
  assert.match((await admin.get(`/players/${p.id}`)).text, /No changes to save/);

  // With two teams, a loose number is an error rather than being dropped
  await h.post(admin, `/admin/players/${p.id}`, { ...(await base()), first_name: 'Edward', [`m_${s1.id}_jersey`]: '27', team: 'Second Team' }, editUrl);
  const spots = await h.db.many(`SELECT tr.id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 ORDER BY tr.id`, [p.id]);
  assert.strictEqual(spots.length, 2);
  const two = { first_name: 'Edward', last_name: 'Edit', active: 'on', on_roster: 'on', membership_ids: spots.map((x) => String(x.id)), [`m_${spots[0].id}_jersey`]: '27', [`m_${spots[1].id}_jersey`]: '', jersey_number: '5' };
  const bad = await h.post(admin, `/admin/players/${p.id}`, two, editUrl);
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /Choose a team for the new jersey number/);
});

test('Players tab: "All unrated players" lists everyone with no ratings yet', async () => {
  await h.createUser({ email: 'unr-admin@test.com', name: 'Unr Admin', role: 'admin' });
  const admin = await h.login(app, 'unr-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Nora', last_name: 'Norated', team: 'Unrated U', division: 'UR' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Rhea', last_name: 'Ratedone', team: 'Unrated U', division: 'UR' }, '/admin/players/new');
  const rated = await h.db.one(`SELECT id FROM players WHERE last_name = 'Ratedone'`);
  await h.post(admin, `/players/${rated.id}/rate`, fullRating());

  await h.createUser({ email: 'unr-viewer@test.com', name: 'Unr Viewer', role: 'player' });
  for (const who of [admin, await h.login(app, 'unr-viewer@test.com')]) {
    assert.match((await who.get('/players')).text, /href="\/players\?status=none">All unrated players/);
    const list = await who.get('/players?status=none');
    assert.match(list.text, /<h1>All unrated players<\/h1>/);
    assert.match(list.text, /Norated, Nora/);
    assert.doesNotMatch(list.text, /Ratedone, Rhea/);
    assert.match(list.text, /players? with no ratings yet in/);
  }
});

test('Admin → Raters lists raters and the players each one rated', async () => {
  await h.createUser({ email: 'rv-admin@test.com', name: 'RV Admin', role: 'admin' });
  const admin = await h.login(app, 'rv-admin@test.com');
  await h.createUser({ email: 'rv-rater@test.com', name: 'Rory Rater' });
  const rater = await h.login(app, 'rv-rater@test.com');
  const roryId = (await h.db.one(`SELECT id FROM users WHERE email = 'rv-rater@test.com'`)).id;
  for (const [f, l, j] of [['Alpha', 'Rv', '3'], ['Bravo', 'Rv', '8'], ['Charlie', 'Rvx', '11']]) {
    await h.post(admin, '/admin/players', { first_name: f, last_name: l, team: 'RV Team', division: 'RV', jersey_number: j }, '/admin/players/new');
  }
  const ids = Object.fromEntries((await h.db.many(`SELECT id, first_name FROM players WHERE last_name IN ('Rv', 'Rvx')`)).map((p) => [p.first_name, p.id]));
  await h.post(rater, `/players/${ids.Alpha}/rate`, fullRating({ [S]: 'D1:H', evidence: 'Quick feet' }));
  await h.post(rater, `/players/${ids.Bravo}/rate`, fullRating({ [S]: 'B1/A2:L' }));
  const bravoRating = await h.db.one('SELECT id FROM ratings WHERE player_id = $1', [ids.Bravo]);
  await h.post(admin, `/admin/ratings/${bravoRating.id}/disqualify`, { reason: 'Way off' }, `/players/${ids.Bravo}`);

  const list = await admin.get('/admin/raters');
  assert.strictEqual(list.status, 200);
  assert.match(list.text, new RegExp(`href="/admin/raters/${roryId}[^"]*"><strong>Rory Rater`));
  assert.match(list.text, /Rory Rater[\s\S]*?<td class="num">2[\s\S]*?<td class="num">1</);

  const detail = await admin.get(`/admin/raters/${roryId}`);
  assert.match(detail.text, /Rory Rater/);
  assert.match(detail.text, /2 players rated/);
  assert.match(detail.text, /Rv, Alpha[\s\S]*RV Team #3[\s\S]*D1<\/span>\s*High[\s\S]*6\.00[\s\S]*Quick feet/);
  assert.match(detail.text, /Rv, Bravo<\/a>\s*<span class="tag tag-rejected"[^>]*>disqualified/);
  assert.doesNotMatch(detail.text, /Rvx, Charlie/);
  assert.match((await admin.get(`/admin/raters/${roryId}?season=all`)).text, /<th>Season<\/th>/);
  assert.match((await admin.get('/admin/users')).text, new RegExp(`href="/admin/raters/${roryId}\\?season=all">2 ratings`));

  // Admins only
  assert.strictEqual((await rater.get('/admin/raters')).status, 403);
  assert.strictEqual((await rater.get(`/admin/raters/${roryId}`)).status, 403);
  assert.strictEqual((await admin.get('/admin/raters/999999')).status, 404);
});

test('after rating, the rater goes back to the roster the player was opened from', async () => {
  await h.createUser({ email: 'bk-admin@test.com', name: 'Bk Admin', role: 'admin' });
  const admin = await h.login(app, 'bk-admin@test.com');
  for (const f of ['Ann', 'Ben', 'Cat']) await h.post(admin, '/admin/players', { first_name: f, last_name: 'Backer', team: 'Back Team', division: 'BK' }, '/admin/players/new');
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Back Team'`);
  const ids = Object.fromEntries((await h.db.many(`SELECT id, first_name FROM players WHERE last_name = 'Backer'`)).map((p) => [p.first_name, p.id]));
  await h.createUser({ email: 'bk-rater@test.com', name: 'Bk Rater' });
  const rater = await h.login(app, 'bk-rater@test.com');
  const rate = async (pid, rateUrl) => {
    const form = await rater.get(rateUrl);
    const back = /name="back" value="([^"]*)"/.exec(form.text);
    return rater.post(`/players/${pid}/rate`).type('form').send({ _csrf: h.csrfFrom(form.text), ...fullRating(), ...(back ? { back: back[1].replace(/&amp;/g, '&') } : {}) });
  };

  // Rate button on the team page → back to the team page
  const teamPage = await rater.get(`/teams/${team.id}`);
  const rateHref = new RegExp(`href="(/players/${ids.Ann}/rate\\?back=[^"]+)"`).exec(teamPage.text)[1].replace(/&amp;/g, '&');
  assert.strictEqual((await rate(ids.Ann, rateHref)).headers.location, `/teams/${team.id}#player-${ids.Ann}`);

  // From the filtered unrated list → back to that list with its filters
  await rater.get('/players?status=none&team=' + team.id);
  assert.strictEqual((await rate(ids.Ben, `/players/${ids.Ben}/rate`)).headers.location, `/players?status=none&team=${team.id}#player-${ids.Ben}`);

  // Team page → player page → "Rate this player" → still back to the team page
  await rater.get(`/teams/${team.id}`);
  await rater.get(`/players/${ids.Cat}`);
  assert.strictEqual((await rate(ids.Cat, `/players/${ids.Cat}/rate`)).headers.location, `/teams/${team.id}#player-${ids.Cat}`);

  // Off-site or non-roster "back" values are ignored (no open redirect)
  await h.post(admin, '/admin/players', { first_name: 'Dee', last_name: 'Backer', team: 'Back Team', division: 'BK' }, '/admin/players/new');
  const dee = await h.db.one(`SELECT id FROM players WHERE first_name = 'Dee' AND last_name = 'Backer'`);
  const fresh = await h.login(app, 'bk-admin@test.com');
  const f2 = await fresh.get(`/players/${dee.id}/rate?back=//evil.example/teams/1`);
  assert.doesNotMatch(f2.text, /name="back" value="[^"]*evil/);
  const out = await fresh.post(`/players/${dee.id}/rate`).type('form').send({ _csrf: h.csrfFrom(f2.text), ...fullRating(), back: 'https://evil.example/' });
  assert.doesNotMatch(out.headers.location, /evil/);
});

test('migration 016 renames stored levels: D3 → D2, D2 → D1, D1/C2 → C2', async () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'migrations', '016_rename_levels.sql'), 'utf8');
  const season = await h.db.one(`INSERT INTO seasons (name) VALUES ('Rename Season') RETURNING id`);
  const player = await h.db.one(`INSERT INTO players (first_name, last_name) VALUES ('Ren', 'Ame') RETURNING id`);
  const grades = ['D3:L', 'D2:H', 'D1/C2:M', 'C1/B2:L', 'BEG', 'A'];
  const ratingIds = [];
  for (const [i, g] of grades.entries()) {
    const u = await h.createUser({ email: `ren${i}@test.com`, name: `Ren ${i}` });
    const r = await h.db.one('INSERT INTO ratings (season_id, player_id, rater_id, scale) VALUES ($1, $2, $3, 2) RETURNING id', [season.id, player.id, u.id]);
    await h.db.query('INSERT INTO rating_scores (rating_id, category_id, score, grade) VALUES ($1, $2, 1, $3)', [r.id, OVERALL, g]);
    ratingIds.push(r.id);
  }
  const sp = await h.db.one(`INSERT INTO season_players (season_id, player_id, level_override) VALUES ($1, $2, 'D2') RETURNING id`, [season.id, player.id]);
  const appeal = await h.db.one(`INSERT INTO rating_contests (player_id, name, email, message, requested_level) VALUES ($1, 'x', 'x@test.com', 'm', 'D1/C2') RETURNING id`, [player.id]);

  await h.db.query(sql);
  const after = await h.db.many('SELECT rs.grade FROM rating_scores rs WHERE rs.rating_id = ANY($1::int[]) ORDER BY rs.rating_id', [ratingIds]);
  assert.deepStrictEqual(after.map((r) => r.grade), ['D2:L', 'D1:H', 'C2:M', 'C1/B2:L', 'BEG', 'A']);
  assert.strictEqual((await h.db.one('SELECT level_override FROM season_players WHERE id = $1', [sp.id])).level_override, 'D1');
  assert.strictEqual((await h.db.one('SELECT requested_level FROM rating_contests WHERE id = $1', [appeal.id])).requested_level, 'C2');
});

test('third review: an admin closes it when no changes are needed; it reopens if the ratings change', async () => {
  await h.createUser({ email: 'tr-admin@test.com', name: 'TR Admin', role: 'admin' });
  const admin = await h.login(app, 'tr-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Trey', last_name: 'Review', team: 'Review Team', division: 'TR' }, '/admin/players/new');
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Review'`);
  const raters = [];
  for (const n of [1, 2, 3]) {
    await h.createUser({ email: `tr${n}@test.com`, name: `TR Rater ${n}` });
    raters.push(await h.login(app, `tr${n}@test.com`));
  }
  await h.post(raters[0], `/players/${p.id}/rate`, fullRating({ [S]: 'D2:M' }));
  await h.post(raters[1], `/players/${p.id}/rate`, fullRating({ [S]: 'C2:M' })); // 2 levels apart → flagged
  const flagged = async () => /third review<\/strong>/.test((await admin.get(`/players/${p.id}`)).text);
  assert.ok(await flagged());
  assert.match((await admin.get('/players?status=review')).text, /Review, Trey/);
  assert.match((await admin.get(`/players/${p.id}`)).text, /Close review: no changes/);
  assert.match((await raters[0].get(`/players/${p.id}`)).text, /Close review: no changes/, 'raters can close it too');
  assert.match((await raters[0].get('/reviews/third')).text, /Review, Trey[\s\S]*Close review: no changes/);
  await h.createUser({ email: 'tr-viewer@test.com', name: 'TR Viewer', role: 'player' });
  const viewer = await h.login(app, 'tr-viewer@test.com');
  assert.doesNotMatch((await viewer.get(`/players/${p.id}`)).text, /Close review/);
  assert.strictEqual((await h.post(viewer, `/reviews/players/${p.id}/third-review`, { action: 'close' })).status, 403);
  assert.strictEqual((await viewer.get('/reviews/third')).status, 403);

  // Close it
  await h.post(admin, `/reviews/players/${p.id}/third-review`, { action: 'close', note: 'Watched film, both fair.' }, `/players/${p.id}`);
  assert.ok(!(await flagged()));
  const closedPage = (await admin.get(`/players/${p.id}`)).text;
  assert.match(closedPage, /Third review closed by TR Admin on [^.]*\. Raters' levels differ by 2 levels[\s\S]*Note: “Watched film, both fair\.”/);
  assert.doesNotMatch((await admin.get('/players?status=review')).text, /Review, Trey/);
  assert.doesNotMatch((await admin.get('/admin')).text, /Trey Review/);
  const raterView = (await raters[0].get(`/players/${p.id}`)).text;
  assert.match(raterView, /Third review closed by TR Admin/);
  assert.match(raterView, /Watched film/, 'raters see the note');
  assert.doesNotMatch((await viewer.get(`/players/${p.id}`)).text, /Watched film/, 'viewers do not');
  assert.match((await raters[0].get('/reviews/third')).text, /Closed \(1\)[\s\S]*Review, Trey[\s\S]*closed by TR Admin/);

  // A new rating changes the picture → the flag comes back
  await h.post(raters[2], `/players/${p.id}/rate`, fullRating({ [S]: 'D1:M' }));
  assert.ok(await flagged(), 'reopens after a new rating');

  // Close again, then an admin edit to a rating also reopens it
  await h.post(raters[0], `/reviews/players/${p.id}/third-review`, { action: 'close', return_to: 'list' }, '/reviews/third');
  assert.ok(!(await flagged()), 'a rater closed it from the list');
  const r = await h.db.one('SELECT r.id FROM ratings r JOIN users u ON u.id = r.rater_id WHERE r.player_id = $1 AND u.email = $2', [p.id, 'tr2@test.com']);
  await h.post(admin, `/admin/ratings/${r.id}`, fullRating({ [S]: 'C2:H', admin_reason: 'typo' }), `/admin/ratings/${r.id}/edit`);
  assert.ok(await flagged(), 'reopens after a rating is changed');

  // Manual reopen
  await h.post(admin, `/reviews/players/${p.id}/third-review`, { action: 'close' }, `/players/${p.id}`);
  await h.post(raters[1], `/reviews/players/${p.id}/third-review`, { action: 'reopen' }, `/players/${p.id}`);
  assert.ok(await flagged());
  const actions = (await h.db.many(`SELECT action FROM audit_log WHERE entity = 'player' AND entity_id = $1 AND action LIKE 'third_review%' ORDER BY id`, [p.id])).map((a) => a.action);
  assert.deepStrictEqual(actions, ['third_review_closed', 'third_review_closed', 'third_review_closed', 'third_review_reopened']);
});

test('Add Player can rate the new player at the same time', async () => {
  await h.createUser({ email: 'ap-admin@test.com', name: 'AP Admin', role: 'admin' });
  const admin = await h.login(app, 'ap-admin@test.com');
  const adminId = (await h.db.one(`SELECT id FROM users WHERE email = 'ap-admin@test.com'`)).id;
  const form = await admin.get('/admin/players/new');
  assert.match(form.text, /Rating <small class="muted">\(optional\)/);
  assert.match(form.text, new RegExp(`name="${S}" value="C2:M"`));

  // With a rating
  const res = await h.post(admin, '/admin/players', { first_name: 'Ada', last_name: 'Addrate', team: 'AP Team', division: 'AP', jersey_number: '4', [S]: 'C2:H', evidence: 'Smooth skater' }, '/admin/players/new');
  assert.strictEqual(res.status, 302);
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Addrate'`);
  const r = await h.db.one('SELECT r.rater_id, r.evidence, rs.grade, rs.score FROM ratings r JOIN rating_scores rs ON rs.rating_id = r.id WHERE r.player_id = $1', [p.id]);
  assert.deepStrictEqual([r.rater_id, r.evidence, r.grade, Number(r.score)], [adminId, 'Smooth skater', 'C2:H', 9]);
  assert.match((await admin.get(res.headers.location)).text, /Ada Addrate added to .*, rated C2 High\./);

  // Without a rating: just the player
  await h.post(admin, '/admin/players', { first_name: 'Nora', last_name: 'Norate', team: 'AP Team', division: 'AP' }, '/admin/players/new');
  const n = await h.db.one(`SELECT id FROM players WHERE last_name = 'Norate'`);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS c FROM ratings WHERE player_id = $1', [n.id])).c, 0);

  // Comments without a level, or a made-up level, are refused and nothing is saved
  const noLevel = await h.post(admin, '/admin/players', { first_name: 'Cee', last_name: 'Commentonly', evidence: 'Fast' }, '/admin/players/new');
  assert.strictEqual(noLevel.status, 422);
  assert.match(noLevel.text, /Rating: .*choose a level[\s\S]*Or clear the comments/);
  assert.match(noLevel.text, /value="Cee"/, 'form keeps what was typed');
  const bad = await h.post(admin, '/admin/players', { first_name: 'Bea', last_name: 'Badlevel', [S]: 'Z9:H' }, '/admin/players/new');
  assert.strictEqual(bad.status, 422);
  assert.strictEqual(await h.db.one(`SELECT id FROM players WHERE last_name IN ('Commentonly', 'Badlevel')`), null);
});

test('migration 020 rescores existing ratings to the new points, logs before/after, and clears old caps', async () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'migrations', '020_rescore_points.sql'), 'utf8');
  const season = await h.db.one(`INSERT INTO seasons (name) VALUES ('Rescore Season') RETURNING id`);
  const mkPlayer = async (n) => (await h.db.one(`INSERT INTO players (first_name, last_name) VALUES ('Re', $1) RETURNING id`, [n])).id;
  const up = await mkPlayer('Climber'); // B1/A2 Medium + A + A: old 13,15,15 → 14.33 (B1/A2); new 14,20,20 → 18 (A)
  const same = await mkPlayer('Steady'); // C2 Medium + C1/B2 Medium: old 7,10 → 8.5 (C1/B2); new 8,11 → 9.5 (C1/B2)
  let n = 0;
  const rate = async (player, grade, oldScore, opts = {}) => {
    const u = await h.createUser({ email: `rescore${n++}@test.com`, name: `Rescore ${n}` });
    const r = await h.db.one('INSERT INTO ratings (season_id, player_id, rater_id, scale, disqualified_at) VALUES ($1, $2, $3, 2, $4) RETURNING id', [season.id, player, u.id, opts.dq ? new Date() : null]);
    await h.db.query('INSERT INTO rating_scores (rating_id, category_id, score, grade) VALUES ($1, $2, $3, $4)', [r.id, OVERALL, oldScore, grade]);
    return r.id;
  };
  await rate(up, 'B1/A2:M', 13);
  await rate(up, 'A', 15);
  await rate(up, 'A', 15);
  await rate(same, 'C2:M', 7);
  await rate(same, 'C1/B2:M', 10);
  const dq = await rate(same, 'D2:M', 1.5, { dq: true }); // disqualified: rescored, but not in the averages
  await h.db.query(`INSERT INTO league_caps (season_id, division, max_points) VALUES ($1, 'C1B2', 40)`, [season.id]);

  await h.db.query('DROP TABLE rescore_2026_12');
  await h.db.query(sql);

  const log = Object.fromEntries((await h.db.many('SELECT * FROM rescore_2026_12 WHERE season_id = $1', [season.id])).map((x) => [x.player_id, x]));
  assert.deepStrictEqual([Number(log[up].old_avg), log[up].old_level, Number(log[up].new_avg), log[up].new_level, log[up].ratings], [14.33, 'B1/A2', 18, 'A', 3]);
  assert.deepStrictEqual([Number(log[same].old_avg), log[same].old_level, Number(log[same].new_avg), log[same].new_level, log[same].ratings], [8.5, 'C1/B2', 9.5, 'C1/B2', 2]);
  assert.strictEqual(Number((await h.db.one('SELECT score FROM rating_scores WHERE rating_id = $1', [dq])).score), 2);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM league_caps WHERE season_id = $1', [season.id])).n, 0);
  assert.ok(await h.db.one(`SELECT id FROM audit_log WHERE action = 'league_cap_cleared' AND entity_id = $1 AND details->>'max_points' = '40.00'`, [season.id]));

  // The app's own calculation agrees with the migration's
  const R = require('../src/lib/ratings');
  const { ratings, categories } = await R.loadRatings({ playerIds: [up], seasonId: season.id });
  const s = R.summarize(ratings, categories, {});
  assert.deepStrictEqual([s.avgOverall, s.calculatedLevel], [18, 'A']);

  // How it works reports the impact; raters/admins also see who changed
  const how = await h.request(app).get('/how-it-works');
  assert.match(how.text, /The new points scale/);
  assert.match(how.text, /moved from B1\/A2 to A/);
  assert.doesNotMatch(how.text, /Climber/, 'no names for the public');
  await h.createUser({ email: 'rescore-admin@test.com', name: 'Rescore Admin', role: 'admin' });
  const admin = await h.login(app, 'rescore-admin@test.com');
  assert.match((await admin.get('/how-it-works')).text, /Climber, Re<\/a><\/td><td>Rescore Season<\/td>\s*<td class="num">14\.33 B1\/A2<\/td>/);
});

test('Analytics: admins refresh league insights from live ratings; signed-in users view them', async () => {
  await h.createUser({ email: 'an-admin@test.com', name: 'An Admin', role: 'admin' });
  const admin = await h.login(app, 'an-admin@test.com');
  await h.db.query(`INSERT INTO seasons (name, is_current) VALUES ('Analytics Season', false)`);
  const season = await h.db.one(`SELECT id FROM seasons WHERE name = 'Analytics Season'`);
  await h.post(admin, '/season', { season_id: String(season.id) });
  const add = (f, l, team, division, extra = {}) => h.post(admin, '/admin/players', { first_name: f, last_name: l, team, division, ...extra }, '/admin/players/new');
  // Old-style league names: "D3" is today's D2, "D1C2" today's C2
  await add('Al', 'Alpha', 'Dee Team', 'D3', { jersey_number: '1' });
  await add('Bo', 'Bravo', 'Dee Team', 'D3');
  await add('Cy', 'Cross', 'Dee Team', 'D3', { jersey_number: '9' });
  await add('Di', 'Delta', 'See Team </script><b>x</b>', 'D1C2');
  const ids = Object.fromEntries((await h.db.many(`SELECT id, last_name FROM players WHERE last_name IN ('Alpha','Bravo','Cross','Delta')`)).map((p) => [p.last_name, p.id]));
  // Cy also plays (as a sub) in the C2 league
  const cyEdit = await admin.get(`/admin/players/${ids.Cross}/edit`);
  const spot = (await h.db.one(`SELECT tr.id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND sp.season_id = $2`, [ids.Cross, season.id])).id;
  await admin.post(`/admin/players/${ids.Cross}`).type('form').send({ _csrf: h.csrfFrom(cyEdit.text), first_name: 'Cy', last_name: 'Cross', active: 'on', on_roster: 'on', membership_ids: String(spot), [`m_${spot}_jersey`]: '9', team: 'See Team </script><b>x</b>', is_sub: 'on' });
  await h.post(admin, `/players/${ids.Alpha}/rate`, fullRating({ [S]: 'D2:M' })); // 2
  await h.post(admin, `/players/${ids.Cross}/rate`, fullRating({ [S]: 'D1:H' })); // 6
  await h.post(admin, `/players/${ids.Delta}/rate`, fullRating({ [S]: 'C2:H' })); // 9

  // Nothing until an admin refreshes
  assert.match((await admin.get('/analytics')).text, /No analytics yet/);
  assert.strictEqual((await admin.get('/api/analytics')).status, 404);
  const player = await h.createUser({ email: 'an-player@test.com', name: 'An Player', role: 'player' });
  const pl = await h.login(app, 'an-player@test.com');
  await h.post(pl, '/season', { season_id: String(season.id) });
  assert.doesNotMatch((await pl.get('/analytics')).text, /Update analytics/, 'only admins see Update');
  assert.strictEqual((await h.post(pl, '/api/analytics/refresh', { season_id: String(season.id) }, '/players')).status, 403);
  assert.strictEqual((await h.request(app).get('/analytics')).headers.location, '/login');

  // Refresh via the API (JSON, CSRF header)
  const page = await admin.get('/players');
  const r = await admin.post('/api/analytics/refresh').set('Accept', 'application/json').set('X-CSRF-Token', h.csrfFrom(page.text)).send({ season_id: String(season.id) });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.summary, { players: 4, rated: 3, ratings: 3, teams: 2 });
  const first = r.body.update;
  assert.ok(Number.isInteger(first));

  const api = await pl.get(`/api/analytics?season=${season.id}`);
  assert.strictEqual(api.status, 200);
  const d = api.body.data;
  assert.deepStrictEqual(d.meta.order.map((k) => d.leagues[k].name), ['D2', 'C2'], 'old league names shown as today\'s levels, lowest first');
  const [dd, cc] = d.meta.order.map((k) => d.leagues[k]);
  assert.deepStrictEqual([dd.players, dd.rated, dd.ratings, dd.wavg, dd.avg, dd.scores], [3, 2, 2, 4, 4, [2, 6]]);
  assert.deepStrictEqual([cc.players, cc.rated, cc.scores], [2, 2, [6, 9]]);
  assert.deepStrictEqual([d.overall.multi, d.overall.bycount['2'], dd.x.players, dd.solo.players], [1, 1, 1, 2]);
  assert.deepStrictEqual(Object.values(d.pairs), [1]);
  assert.deepStrictEqual(d.xplayers.map((x) => [x.n, x.lv, x.a, x.tm.length]), [['Cy Cross', 'D1', 6, 2]]);
  const seeTeam = d.teams.find((t) => t.name.startsWith('See Team'));
  assert.deepStrictEqual([seeTeam.players, seeTeam.subs, seeTeam.x], [2, 1, 1]);
  assert.strictEqual(d.meta.maxPoints, 20);

  // The page embeds the data safely and draws it with the page script
  assert.strictEqual((await pl.get('/analytics')).headers.location, `/analytics?update=${first}`, 'the address names the update');
  assert.strictEqual((await pl.get(`/analytics?season=${season.id}`)).headers.location, `/analytics?update=${first}`);
  const view = await pl.get(`/analytics?update=${first}`);
  assert.strictEqual(view.status, 200);
  assert.match(view.text, /Credit: Andrew Motter/);
  assert.match(view.text, /<script type="application\/json" id="data">\{/);
  assert.doesNotMatch(view.text, /See Team <\/script>/, 'team names cannot break out of the data block');
  assert.match(view.text, /\/static\/js\/analytics\.js\?v=/);
  assert.match(view.text, /Updated .* by An Admin/);
  assert.match((await pl.get('/players')).text, /href="\/analytics"/);

  // Form refresh from the page (admins), recorded in the audit log
  const form = await h.post(admin, '/api/analytics/refresh', { season_id: String(season.id) }, '/players');
  const second = (await h.db.one('SELECT max(id) AS id FROM analytics_snapshots WHERE season_id = $1', [season.id])).id;
  assert.ok(second > first);
  assert.strictEqual(form.headers.location, `/analytics?update=${second}`);
  // Several updates per season: each keeps its own address; older ones say so
  assert.strictEqual((await pl.get('/analytics')).headers.location, `/analytics?update=${second}`);
  const older = await pl.get(`/analytics?update=${first}`);
  assert.match(older.text, /earlier update/);
  assert.match(older.text, new RegExp(`<option value="${second}"[^>]*>[^<]*\\(latest\\)`));
  assert.doesNotMatch((await pl.get(`/analytics?update=${second}`)).text, /earlier update/);
  assert.strictEqual((await pl.get(`/api/analytics?update=${first}`)).body.update, first);
  assert.strictEqual((await pl.get(`/api/analytics?season=${season.id}`)).body.update, second);
  assert.deepStrictEqual((await pl.get(`/api/analytics/updates?season=${season.id}`)).body.updates.map((u) => u.update), [second, first]);
  assert.strictEqual((await pl.get('/api/analytics?update=999999')).status, 404);
  assert.strictEqual((await pl.get('/analytics?update=abc')).headers.location, '/analytics');
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM analytics_snapshots WHERE season_id = $1', [season.id])).n, 2);
  assert.ok(await h.db.one(`SELECT id FROM audit_log WHERE action = 'analytics_refreshed' AND entity_id = $1`, [season.id]));
  assert.ok(player);
});

test('roster builder: model a team from its roster, download the model as CSV, nothing changes', async () => {
  await h.createUser({ email: 'rb-admin@test.com', name: 'Rb Admin', role: 'admin' });
  const admin = await h.login(app, 'rb-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Ann', last_name: 'Keep', team: 'Builders', division: 'D3', jersey_number: '4' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Bo', last_name: 'Drop', team: 'Builders', division: 'D3', jersey_number: '5' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Cy', last_name: 'Elsewhere', team: 'Other Builders', division: 'D3', jersey_number: '6' }, '/admin/players/new');
  const id = async (last) => (await h.db.one('SELECT id FROM players WHERE last_name = $1', [last])).id;
  const [keep, drop, other] = [await id('Keep'), await id('Drop'), await id('Elsewhere')];
  await h.post(admin, `/players/${keep}/rate`, fullRating({ [S]: 'D2:M' })); // 2
  await h.post(admin, `/players/${drop}/rate`, fullRating({ [S]: 'D2:H' })); // 3
  await h.post(admin, `/players/${other}/rate`, fullRating({ [S]: 'D1:M' })); // 5
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Builders'`);

  // Players (read-only role) can use it; the page embeds the season's players and starts on ?team=
  await h.createUser({ email: 'rb-player@test.com', name: 'Rb Player', role: 'player' });
  const pl = await h.login(app, 'rb-player@test.com');
  const page = await pl.get(`/roster-builder?team=${team.id}`);
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /Roster builder/);
  assert.match(page.text, new RegExp(`<option value="${team.id}" selected>Builders`));
  const data = JSON.parse(/<script type="application\/json" id="rb-data">([\s\S]*?)<\/script>/.exec(page.text)[1]);
  assert.strictEqual(data.start, team.id);
  assert.strictEqual(data.teams.find((t) => t.id === team.id).cap, 34, 'D3 (today D2) cap: 17 × 2');
  assert.deepStrictEqual(data.players.find((p) => p.id === keep).t, [[team.id, '4', 0, 0]]);
  assert.match(page.text, /\/static\/js\/roster-builder\.js\?v=/);
  assert.match(page.text, /href="\/roster-builder"/, 'in the main menu');
  assert.strictEqual((await h.request(app).get('/roster-builder')).headers.location, '/login');

  // CSV: keep Ann, drop Bo, add Cy from another team and a hypothetical C2 Medium, plus a sub
  const model = {
    team: team.id,
    entries: [
      { id: keep, jersey: '4' },
      { id: other, jersey: '' },
      { name: '=Rookie', grade: 'C2:M', jersey: '99' },
      { name: 'Benchy', grade: 'A', sub: true },
      { id: keep }, // duplicates are ignored
      { name: 'Bad', grade: 'Z9' }, // unknown grades are ignored
    ],
    removed: [drop],
  };
  const before = await h.db.one('SELECT count(*)::int AS n FROM team_rosters');
  const csv = await h.post(pl, '/roster-builder/export.csv', { model: JSON.stringify(model) }, '/roster-builder');
  assert.strictEqual(csv.status, 200);
  assert.match(csv.headers['content-disposition'], /attachment; filename="gurha-roster-model-builders\.csv"/);
  const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.deepStrictEqual(lines.slice(2), [
    'Team,Player,Number,Role,Change,Rating,Level',
    'Builders,"Keep, Ann",4,Regular,On roster,2.00,D2',
    'Builders,"Elsewhere, Cy",,Regular,Added,5.00,D1',
    "Builders,'=Rookie,99,Regular,Hypothetical,8.00,C2",
    'Builders,Benchy,,Sub,Hypothetical,20.00,A',
    'Builders,"Drop, Bo",,Not counted,Removed,3.00,D2',
    '',
    'Builders,Team points total,,4 players (1 sub),Cap 34.00 (1.00 over),35.00,', // subs count
    'Builders,Average per player,,4 rated,Cap share 2.00,8.75,C2',
    'Builders,Compliance,,,Out of compliance: Team points 35.00 are 1.00 over the 34.00 cap.,,',
  ]);
  assert.match(lines[0], /^Roster model \(not an official roster\)/);
  assert.deepStrictEqual(await h.db.one('SELECT count(*)::int AS n FROM team_rosters'), before, 'no roster changes');
  assert.strictEqual((await h.post(pl, '/roster-builder/export.csv', { model: 'nope' }, '/roster-builder')).status, 400);

  // CSV import is read in the browser; the page has the form and the importer script, and the
  // download accepts imported players' points and goalie flags
  assert.match(page.text, /id="rb-import-form"/);
  assert.match(page.text, /\/static\/js\/roster-import\.js\?v=/);
  assert.strictEqual((await h.request(app).get('/static/roster-template.csv')).status, 200);
  const imported = (await h.post(pl, '/roster-builder/export.csv', { model: JSON.stringify({ team: team.id, entries: [
    { name: 'Imported Skater', pts: 7.25, jersey: '3' },
    { name: 'Imported Goalie', pts: 12, goalie: true },
    { name: 'Too High', pts: 50 },
  ] }) }, '/roster-builder')).text;
  assert.match(imported, /Imported Skater,3,Regular,Hypothetical,7\.25,C2/);
  assert.match(imported, /Imported Goalie,,Goalie,Hypothetical,12\.00/);
  assert.doesNotMatch(imported, /Too High/);
  assert.match(imported, /Team points total,,1 players \(0 subs\),[^\n]*,7\.25/);
});

test('old hostnames (REDIRECT_HOSTS) forward to APP_URL with the path; health checks and webhooks stay put', async () => {
  const config = require('../src/config');
  const saved = config.redirectHosts;
  config.redirectHosts = ['robertmagnusmissesthe.net', 'www.robertmagnusmissesthe.net'];
  try {
    const old = await h.request(app).get('/player/12?q=smith').set('Host', 'robertmagnusmissesthe.net');
    assert.strictEqual(old.status, 301);
    assert.strictEqual(old.headers.location, `${config.appUrl}/player/12?q=smith`);
    assert.strictEqual((await h.request(app).get('/').set('Host', 'WWW.robertmagnusmissesthe.net')).status, 301);
    const post = await h.request(app).post('/login').set('Host', 'robertmagnusmissesthe.net').type('form').send({ email: 'x' });
    assert.strictEqual(post.status, 308, 'non-GET keeps its method');
    assert.strictEqual((await h.request(app).get('/healthz').set('Host', 'robertmagnusmissesthe.net')).status, 200);
    assert.notStrictEqual((await h.request(app).post('/webhooks/resend').set('Host', 'robertmagnusmissesthe.net').send({})).status, 308);
    assert.strictEqual((await h.request(app).get('/how-it-works').set('Host', 'gurha.recleagueratings.com')).status, 200, 'the site itself is served normally');
  } finally {
    config.redirectHosts = saved;
  }
  assert.strictEqual((await h.request(app).get('/how-it-works').set('Host', 'robertmagnusmissesthe.net')).status, 200, 'no redirect unless configured');
});

test('user guide: open to everyone, with player and captain sections; captains get a link to their team', async () => {
  const anon = await h.request(app).get('/help');
  assert.strictEqual(anon.status, 200);
  assert.match(anon.text, /<h1>User guide<\/h1>/);
  assert.match(anon.text, /For players/);
  assert.match(anon.text, /For captains/);
  for (const id of ['appeal', 'request', 'suggest', 'roster', 'builder', 'exports']) assert.match(anon.text, new RegExp(`id="${id}"`));
  assert.ok(!anon.headers['set-cookie'], 'no session cookie for a reader');
  assert.match(anon.text, /href="\/help"/, 'in the signed-out menu');

  await h.createUser({ email: 'help-admin@test.com', name: 'Help Admin', role: 'admin' });
  const admin = await h.login(app, 'help-admin@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Hal', last_name: 'Helper', team: 'Help Desk', division: 'D3' }, '/admin/players/new');
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Help Desk'`);
  const cap = await h.createUser({ email: 'help-cap@test.com', name: 'Help Captain', role: 'captain' });
  await h.db.query('UPDATE users SET captain_team_id = $1 WHERE id = $2', [team.id, cap.id]);
  assert.doesNotMatch((await admin.get('/help')).text, /You're the captain of/);
  const captain = await h.login(app, 'help-cap@test.com');
  const page = await captain.get('/help');
  assert.match(page.text, new RegExp(`You're the captain of <strong>Help Desk</strong>\\. <a href="/teams/${team.id}">`));
  assert.match(page.text, new RegExp(`href="/roster-builder\\?team=${team.id}"`));
});

test('duplicates: fuzzy name matching, filters, manual compare, and merges that keep appeals and suggestions', async () => {
  const D = require('../src/lib/duplicates');
  const P = (id, f, l, x = {}) => ({ id, first_name: f, last_name: l, birth_date: null, added_by: null, added_note: null, spots: [], ...x });
  const kinds = (a, b) => { const s = D.score(a, b); return s && [s.parts.first, s.parts.last, s.confidence]; };
  assert.deepStrictEqual(kinds(P(1, 'Mike', 'Smith'), P(2, 'Michael', 'Smith')), ['nickname', 'same', 'medium']);
  assert.deepStrictEqual(kinds(P(1, 'Jon', 'Smyth'), P(2, 'Jon', 'Smith')), ['same', 'typo', 'medium']);
  assert.deepStrictEqual(kinds(P(1, 'J', 'Smith'), P(2, 'John', 'Smith')), ['initial', 'same', 'low']);
  assert.strictEqual(D.score(P(1, 'Smith', 'John'), P(2, 'John', 'Smith')).parts.swapped, true);
  assert.strictEqual(D.score(P(1, 'Sarah', 'Smith'), P(2, 'Mike', 'Smith')), null, 'siblings are not suggested');
  assert.strictEqual(D.score(P(1, 'Mike', 'Smith', { birth_date: '1990-01-01' }), P(2, 'Michael', 'Smith', { birth_date: '1991-01-01' })), null, 'different birthdays never match');
  const spot = (jersey) => [{ season_id: 1, season: 'Fall', team_id: 5, team: 'Sloths', jersey }];
  assert.strictEqual(D.score(P(1, 'Bob', 'Jones', { spots: spot('21') }), P(2, 'Rob', 'Jonas', { spots: spot('21') })).confidence, 'high');
  const ph = D.score(P(1, 'Unlisted', '#12', { added_by: 9, added_note: 'rostered as #21', spots: spot('12') }), P(2, 'Real', 'Person', { spots: spot('21') }));
  assert.strictEqual(ph.confidence, 'medium', 'a placeholder whose note names a rostered number');

  await h.createUser({ email: 'fz-admin@test.com', name: 'Fz Admin', role: 'admin' });
  const admin = await h.login(app, 'fz-admin@test.com');
  for (const [f, l, team, n] of [['Michael', 'Fuzzman', 'Fuzz FC', '7'], ['Mike', 'Fuzzman', 'Fuzz FC', '7'], ['Kate', 'Lonesome', 'Fuzz FC', '8']]) {
    await h.post(admin, '/admin/players', { first_name: f, last_name: l, team, division: 'D3', jersey_number: n }, '/admin/players/new');
  }
  const [michael, mike, kate] = await Promise.all(['Michael', 'Mike', 'Kate'].map(async (f) => (await h.db.one('SELECT id FROM players WHERE first_name = $1', [f])).id));
  const page = await admin.get('/admin/duplicates?q=fuzzman');
  assert.match(page.text, /Same team and number: Fuzz FC #7/);
  assert.match(page.text, /First name: (Michael ≈ Mike|Mike ≈ Michael) \(nickname\)/);
  assert.match(page.text, /dup-conf dup-high/);
  assert.doesNotMatch((await admin.get('/admin/duplicates?q=lonesome')).text, /class="card dup-pair"/);
  assert.match((await admin.get(`/admin/duplicates?player=${mike}`)).text, /Showing possible duplicates of/);
  assert.match((await admin.get(`/players/${mike}`)).text, new RegExp(`href="/admin/duplicates\\?player=${mike}"`));

  // An appeal and a suggestion on the record being merged away move to the kept record
  const season = await h.db.one('SELECT id FROM seasons WHERE is_current');
  await h.db.query(`INSERT INTO rating_contests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Fan', 'fan@test.com', 'Please look again at this one')`, [mike, season.id]);
  const u = await h.createUser({ email: 'fz-player@test.com', name: 'Fz Player', role: 'player' });
  await h.db.query(`INSERT INTO rating_suggestions (season_id, player_id, user_id, grade, score) VALUES ($1, $2, $3, 'C2:M', 8), ($1, $4, $3, 'C2:H', 9)`, [season.id, mike, u.id, michael]);

  // Manual compare by link and ID shows both records before anything happens
  const cmp = await h.post(admin, '/admin/duplicates/manual', { a: `https://gurha.example/players/${mike}`, b: String(michael) }, '/admin/duplicates');
  assert.strictEqual(cmp.status, 200);
  assert.match(cmp.text, /Merge players/);
  assert.ok(await h.db.one('SELECT id FROM players WHERE id = $1', [mike]), 'compare alone changes nothing');
  assert.strictEqual((await h.post(admin, '/admin/duplicates/manual', { a: String(kate), b: String(kate) }, '/admin/duplicates')).headers.location, '/admin/duplicates');

  const done = await h.post(admin, '/admin/players/merge', { keep_id: String(michael), drop_id: String(mike) }, '/admin/duplicates');
  assert.strictEqual(done.status, 302);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM rating_contests WHERE player_id = $1', [michael])).n, 1, 'appeal kept');
  const sugg = await h.db.many('SELECT status FROM rating_suggestions WHERE player_id = $1 ORDER BY id', [michael]);
  assert.deepStrictEqual(sugg.map((s) => s.status).sort(), ['pending', 'rejected'], 'both kept; the duplicate pending one is closed');
  const spots = await h.db.many(`${h.SPOTS} WHERE p.id = $1`, [michael]);
  assert.strictEqual(spots.length, 1, 'one Fuzz FC spot');
});

test('feedback: anyone can send it, admins are emailed, reply from the site, and signed-in senders see replies', async () => {
  await h.createUser({ email: 'fb-admin@test.com', name: 'Fb Admin', role: 'admin' });
  const admin = await h.login(app, 'fb-admin@test.com');

  // A visitor (not signed in), from a page link in the footer
  const anon = h.request.agent(app);
  const form = await anon.get('/feedback?from=%2Fhow-it-works');
  assert.strictEqual(form.status, 200);
  assert.match(form.text, /About the page <strong>\/how-it-works<\/strong>/);
  assert.match((await anon.get('/feedback?from=https%3A%2F%2Fevil.example')).text, /<h1>Feedback/, 'off-site addresses are ignored');
  assert.doesNotMatch((await anon.get('/feedback?from=https%3A%2F%2Fevil.example')).text, /About the page/);
  const bad = await anon.post('/feedback').type('form').send({ _csrf: h.csrfFrom(form.text), name: 'V', email: 'nope', message: 'short' });
  assert.strictEqual(bad.status, 422);
  const before = h.mailer.outbox.length;
  const sent = await anon.post('/feedback').type('form').send({ _csrf: h.csrfFrom(form.text), name: 'Val Visitor', email: 'val.v@test.com', category: 'idea', page: '/how-it-works', message: 'Please add a dark mode toggle to the site.' });
  assert.strictEqual(sent.status, 302);
  assert.strictEqual(sent.headers.location, '/how-it-works');
  const item = await h.db.one(`SELECT * FROM feedback WHERE email = 'val.v@test.com'`);
  assert.strictEqual(item.category, 'idea');
  const alert = h.mailer.outbox.slice(before).find((m) => m.to === 'fb-admin@test.com');
  assert.match(alert.subject, /Site feedback \(idea or suggestion\) from Val Visitor/);
  assert.strictEqual(alert.replyTo, 'val.v@test.com');
  assert.match(alert.text, /\/admin\/feedback#feedback-\d+/);

  // Honeypot: looks sent, nothing stored
  await anon.post('/feedback').type('form').send({ _csrf: h.csrfFrom(form.text), name: 'Bot', email: 'bot@test.com', message: 'Buy cheap things now!!!', website: 'x' });
  assert.strictEqual(await h.db.one(`SELECT id FROM feedback WHERE email = 'bot@test.com'`), null);

  // Admins see it and reply; the reply is emailed and closes the item
  const list = await admin.get('/admin/feedback');
  assert.match(list.text, /Please add a dark mode toggle/);
  assert.match(list.text, /Open \(1\)/);
  const r = await h.post(admin, `/admin/feedback/${item.id}/reply`, { subject: 'Re: dark mode', body: 'Good idea, it is on the list.', sign: 'on', close: 'on' }, '/admin/feedback');
  assert.strictEqual(r.status, 302);
  const reply = h.mailer.outbox.find((m) => m.to === 'val.v@test.com');
  assert.strictEqual(reply.subject, 'Re: dark mode');
  assert.match(reply.text, /Hi Val Visitor,\n\nGood idea, it is on the list\.\n\nFb Admin/);
  assert.match(reply.text, /> Please add a dark mode toggle/);
  assert.strictEqual(reply.replyTo, 'fb-admin@test.com');
  assert.strictEqual((await h.db.one('SELECT status FROM feedback WHERE id = $1', [item.id])).status, 'closed');
  assert.match((await admin.get('/admin/feedback?show=closed')).text, /Good idea, it is on the list/);
  await h.post(admin, `/admin/feedback/${item.id}/status`, { status: 'open' }, '/admin/feedback');
  assert.strictEqual((await h.db.one('SELECT status FROM feedback WHERE id = $1', [item.id])).status, 'open');

  // Only admins
  await h.createUser({ email: 'fb-player@test.com', name: 'Fb Player', role: 'player' });
  const pl = await h.login(app, 'fb-player@test.com');
  assert.notStrictEqual((await pl.get('/admin/feedback')).status, 200);
  assert.notStrictEqual((await h.post(pl, `/admin/feedback/${item.id}/reply`, { body: 'hi there' }, '/feedback')).status, 302);

  // A signed-in sender sees their feedback and the reply
  await h.post(pl, '/feedback', { name: 'Fb Player', email: 'fb-player@test.com', category: 'problem', message: 'The roster builder search is slow on my phone.' }, '/feedback');
  const mine = await h.db.one(`SELECT id FROM feedback WHERE email = 'fb-player@test.com'`);
  await h.post(admin, `/admin/feedback/${mine.id}/reply`, { body: 'Thanks, we will look into it.' }, '/admin/feedback');
  const page = await pl.get('/feedback');
  assert.match(page.text, /Your feedback/);
  assert.match(page.text, /The roster builder search is slow/);
  assert.match(page.text, /Thanks, we will look into it\./);
  assert.match(page.text, /value="fb-player@test\.com"/, 'name and email filled in');
  assert.match((await pl.get('/players')).text, /href="\/feedback\?from=%2Fplayers"/, 'footer link');
});

test('reviews: appeals and rating requests show the rating data, and the reviewer assigns a new rating', async () => {
  await h.createUser({ email: 'as-admin@test.com', name: 'As Admin', role: 'admin' });
  await h.createUser({ email: 'as-rater@test.com', name: 'As Rater', role: 'rater' });
  await h.createUser({ email: 'as-player@test.com', name: 'As Player', role: 'player' });
  const admin = await h.login(app, 'as-admin@test.com');
  const rater = await h.login(app, 'as-rater@test.com');
  const pl = await h.login(app, 'as-player@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Asa', last_name: 'Signed', team: 'Assign FC', division: 'D3', jersey_number: '9' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Reg', last_name: 'Quest', team: 'Assign FC', division: 'D3', jersey_number: '10' }, '/admin/players/new');
  const asa = await h.db.one(`SELECT id FROM players WHERE last_name = 'Signed'`);
  const reg = await h.db.one(`SELECT id FROM players WHERE last_name = 'Quest'`);
  const season = await h.db.one('SELECT id FROM seasons WHERE is_current');
  await h.post(admin, `/players/${asa.id}/rate`, fullRating({ [S]: 'D1:M', evidence: 'Strong skater, weak shot' }));
  await h.post(rater, `/players/${asa.id}/rate`, fullRating({ [S]: 'D2:H' }));
  await h.post(admin, `/admin/players/${asa.id}/override`, { level_override: 'D2', level_override_note: 'old call' }, `/players/${asa.id}`);
  const appeal = await h.db.one(
    `INSERT INTO rating_contests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Pat', 'pat@test.com', 'He plays C2 now') RETURNING id`,
    [asa.id, season.id]
  );

  // The reviewer sees every rating, the average, the level override and the assign form
  const page = await rater.get('/reviews/appeals');
  assert.match(page.text, /Current rating/);
  assert.match(page.text, /<div class="rd-label">Counted<\/div>/);
  assert.match(page.text, /4\.00/, 'raters average of 5 and 3');
  assert.match(page.text, /Strong skater, weak shot/);
  assert.match(page.text, /Admin final level D2/);
  assert.match(page.text, /Plays for Assign FC \(D3\) #9/);
  assert.match(page.text, new RegExp(`action="/reviews/appeals/${appeal.id}/assign"`));

  // Bad numbers are refused
  for (const points of ['21', '-1', 'abc', '8.555']) {
    await h.post(rater, `/reviews/appeals/${appeal.id}/assign`, { points, resolve: 'on' }, '/reviews/appeals');
  }
  assert.strictEqual((await h.db.one('SELECT points_override FROM season_players WHERE player_id = $1', [asa.id])).points_override, null);

  // Assign 8.5: replaces the average, clears the level override, resolves the appeal
  const r = await h.post(rater, `/reviews/appeals/${appeal.id}/assign`, { points: '8.5', note: 'Watched Saturday', resolve: 'on' }, '/reviews/appeals');
  assert.strictEqual(r.status, 302);
  const sp = await h.db.one('SELECT * FROM season_players WHERE player_id = $1 AND season_id = $2', [asa.id, season.id]);
  assert.strictEqual(Number(sp.points_override), 8.5);
  assert.strictEqual(sp.level_override, null);
  assert.strictEqual(sp.points_override_note, 'Watched Saturday');
  const c = await h.db.one('SELECT * FROM rating_contests WHERE id = $1', [appeal.id]);
  assert.strictEqual(c.status, 'resolved');
  assert.strictEqual(Number(c.assigned_points), 8.5);
  assert.match(c.admin_note, /New rating 8\.50 \(C2\), was 4\.00 \(D1\)\. Watched Saturday/);
  assert.ok(await h.db.one(`SELECT 1 AS ok FROM audit_log WHERE action = 'rating_assigned' AND entity_id = $1`, [asa.id]));
  const show = await admin.get(`/players/${asa.id}`);
  assert.match(show.text, /Assigned rating: 8\.50/);
  assert.match(show.text, /by As Rater/);
  assert.match(show.text, /level-dc level-big">C2</);
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Assign FC'`);
  assert.match((await admin.get(`/teams/${team.id}`)).text, /8\.50/, 'team page uses the assigned rating');
  const pub = await pl.get(`/players/${asa.id}`);
  assert.doesNotMatch(pub.text, /Clear assigned rating/, 'players cannot clear it');

  // Rating request for a listed player with no ratings: assign from the requests page, keep it open
  const q = await h.db.one(`INSERT INTO rating_requests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Sam', 'sam@test.com', 'Never rated') RETURNING id`, [reg.id, season.id]);
  const unl = await h.db.one(`INSERT INTO rating_requests (season_id, name, email, player_name) VALUES ($1, 'Kim', 'kim@test.com', 'New Guy') RETURNING id`, [season.id]);
  const reqs = await rater.get('/reviews/requests');
  assert.match(reqs.text, /No ratings yet\./);
  assert.match(reqs.text, new RegExp(`action="/reviews/requests/${q.id}/assign"`));
  assert.doesNotMatch(reqs.text, new RegExp(`action="/reviews/requests/${unl.id}/assign"`));
  await h.post(rater, `/reviews/requests/${q.id}/assign`, { points: '5' }, '/reviews/requests');
  assert.strictEqual((await h.db.one('SELECT status FROM rating_requests WHERE id = $1', [q.id])).status, 'open');
  assert.strictEqual(Number((await h.db.one('SELECT points_override FROM season_players WHERE player_id = $1', [reg.id])).points_override), 5);
  assert.match((await admin.get(`/players/${reg.id}`)).text, /level-d2 level-big">D1</);
  await h.post(rater, `/reviews/requests/${unl.id}/assign`, { points: '5' }, '/reviews/requests');

  // Players can't assign; clearing goes back to the raters' average
  assert.notStrictEqual((await h.post(pl, `/reviews/appeals/${appeal.id}/assign`, { points: '1' }, '/players')).status, 302);
  await h.post(rater, `/reviews/players/${asa.id}/assigned`, { action: 'clear' }, `/players/${asa.id}`);
  assert.strictEqual((await h.db.one('SELECT points_override FROM season_players WHERE player_id = $1', [asa.id])).points_override, null);
  assert.match((await admin.get(`/players/${asa.id}`)).text, /level-d2 level-big">D1</);
});

test('team rules: points cap per player, highest rating, players over a threshold, exceptions, and goalies', async () => {
  await h.createUser({ email: 'rules-admin@test.com', name: 'Tr Admin', role: 'admin' });
  await h.createUser({ email: 'rules-rater@test.com', name: 'Tr Rater', role: 'rater' });
  const admin = await h.login(app, 'rules-admin@test.com');
  const rater = await h.login(app, 'rules-rater@test.com');
  const grades = { Ace: 'D1:H', Bea: 'D1:M', Cal: 'D1:M', Gus: 'A', Dee: 'D2:M' }; // 6, 5, 5, 20, 2
  for (const [first, n] of [['Ace', '1'], ['Bea', '2'], ['Cal', '3'], ['Gus', '30'], ['Dee', '4']]) {
    await h.post(admin, '/admin/players', { first_name: first, last_name: 'Rules', team: 'Rules FC', division: 'D3', jersey_number: n }, '/admin/players/new');
  }
  const ids = {};
  for (const first of Object.keys(grades)) {
    ids[first] = (await h.db.one(`SELECT id FROM players WHERE first_name = $1 AND last_name = 'Rules'`, [first])).id;
    await h.post(admin, `/players/${ids[first]}/rate`, fullRating({ [S]: grades[first] }));
  }
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Rules FC'`);
  await h.db.query(
    `UPDATE team_rosters SET position = 'G' WHERE team_id = $1 AND season_player_id = (SELECT id FROM season_players WHERE player_id = $2)`,
    [team.id, ids.Gus]
  );

  // Without rules: the automatic cap only; the goalie's 20 points don't count
  let page = await admin.get(`/teams/${team.id}`);
  assert.match(page.text, /Score<\/span> <strong>18\.00<\/strong>/, '6 + 5 + 5 + 2, goalie left out');
  assert.match(page.text, /1 goalie not counted/);
  assert.match(page.text, /class="tag tag-goalie"[^>]*>Goalie</);
  assert.match(page.text, /✓ In compliance/);

  // Rules: only admins; bad input is refused
  assert.strictEqual((await h.post(rater, '/admin/league-rules', { division: 'D3', max_rating: '5' }, '/reports/leagues/D3')).status, 403);
  await h.post(admin, '/admin/league-rules', { division: 'D3', max_rating: '5', top_rating: '4' }, '/reports/leagues/D3');
  assert.strictEqual(await h.db.one(`SELECT 1 AS x FROM league_rules WHERE division = 'D3'`), null, 'threshold without a count');
  await h.post(admin, '/admin/league-rules', { division: 'D3', roster_size: '', cap_per_player: '2.75', max_rating: '5', top_rating: '4', max_top: '2' }, '/reports/leagues/D3');
  const season = await h.db.one('SELECT id FROM seasons WHERE is_current');
  assert.strictEqual(Number((await h.db.one(`SELECT max_points FROM league_caps WHERE season_id = $1 AND division = 'D3'`, [season.id])).max_points), 46.75);
  const league = await admin.get('/reports/leagues/D3');
  assert.match(league.text, /Points cap:<\/strong> 46\.75 per team \(17 players × 2\.75 points\)/);
  assert.match(league.text, /at most 2 rated over 4\.00/);
  assert.match(league.text, /✕ Out of compliance \(2\)/);
  assert.match((await admin.get('/reports/teams')).text, /✕ 1 team out of compliance/);

  page = await admin.get(`/teams/${team.id}`);
  assert.match(page.text, /✕ Out of compliance/);
  assert.match(page.text, /Ace Rules is rated 6\.00, above the highest rating allowed \(5\.00\)\./);
  assert.match(page.text, /3 players are rated over 4\.00; 2 are allowed\./);
  assert.match(page.text, /Over max rating/);
  assert.match(page.text, />Over 4\.00</);
  const csv = (await admin.get(`/reports/export.csv?team=${team.id}`)).text;
  assert.match(csv, /"Rules, Gus \(Goalie\)",30,20\.00,A/);
  assert.match(csv, /"Rules, Ace \(Over max rating\)"/);
  assert.match(csv, /Rules FC,Compliance,,,"Out of compliance: Ace Rules is rated 6\.00/);

  // An exception exempts Ace from both rating rules: now in compliance
  await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'add', player_id: ids.Ace, reason: 'x' }, `/teams/${team.id}`);
  assert.strictEqual(await h.db.one('SELECT 1 AS x FROM team_exceptions WHERE team_id = $1', [team.id]), null, 'reason required');
  assert.notStrictEqual((await h.post(rater, `/admin/teams/${team.id}/exceptions`, { action: 'add', player_id: ids.Ace, reason: 'Board approved' }, `/teams/${team.id}`)).status, 302);
  await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'add', player_id: ids.Ace, reason: 'Board approved' }, `/teams/${team.id}`);
  page = await admin.get(`/teams/${team.id}`);
  assert.match(page.text, /✓ In compliance/);
  assert.match(page.text, /Board approved/);
  assert.match(page.text, />Exception</);
  assert.match((await admin.get(`/reports/teams?team=${team.id}`)).text, /✓ In compliance/);
  assert.match((await admin.get(`/reports/export.csv?team=${team.id}`)).text, /"Rules, Ace \(Exception\)"[\s\S]*Compliance,,,OK/);

  // Roster builder carries the rules, exceptions and goalie flags
  const rb = await admin.get(`/roster-builder?team=${team.id}`);
  const data = JSON.parse(rb.text.match(/<script type="application\/json" id="rb-data">([\s\S]*?)<\/script>/)[1]);
  const t = data.teams.find((x) => x.id === team.id);
  assert.deepStrictEqual([t.rules, t.ex], [{ mx: 5, tr: 4, mt: 2 }, [ids.Ace]]);
  assert.strictEqual(data.players.find((p) => p.id === ids.Gus).t[0][3], 1);
  const model = { team: team.id, entries: Object.values(ids).map((id) => ({ id, sub: false })), removed: [] };
  const mcsv = (await h.post(admin, '/roster-builder/export.csv', { model: JSON.stringify(model) }, '/roster-builder')).text;
  assert.match(mcsv, /"Rules, Gus",,Goalie,On roster,20\.00,A/);
  assert.match(mcsv, /Team points total,,4 players \(0 subs\),Cap 46\.75/);
  assert.match(mcsv, /Compliance,,,OK/);

  // Removing the exception puts the team back out of compliance
  await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'remove', player_id: ids.Ace }, `/teams/${team.id}`);
  assert.match((await admin.get(`/teams/${team.id}`)).text, /✕ Out of compliance/);

  // Roster size × points per player: 15 × 3 = 45; the per-player share follows
  await h.post(admin, '/admin/league-rules', { division: 'D3', roster_size: '0', cap_per_player: '3', max_rating: '5', top_rating: '4', max_top: '2' }, '/reports/leagues/D3');
  assert.strictEqual(Number((await h.db.one(`SELECT max_points FROM league_caps WHERE season_id = $1 AND division = 'D3'`, [season.id])).max_points), 46.75, 'roster size 0 refused');
  await h.post(admin, '/admin/league-rules', { division: 'D3', roster_size: '15', cap_per_player: '3', max_rating: '5', top_rating: '4', max_top: '2' }, '/reports/leagues/D3');
  const cap = await h.db.one(`SELECT * FROM league_caps WHERE season_id = $1 AND division = 'D3'`, [season.id]);
  assert.deepStrictEqual([Number(cap.max_points), cap.roster_size, Number(cap.per_player)], [45, 15, 3]);
  const lp = (await admin.get('/reports/leagues/D3')).text;
  assert.match(lp, /Points cap:<\/strong> 45\.00 per team \(15 players × 3\.00 points\)/);
  assert.match(lp, /name="roster_size"[^>]*value="15"/);
  assert.match(lp, /name="cap_per_player"[^>]*value="3"/);
  assert.match(lp, /<span class="ts-cap"> \/ 3\.00<\/span>/, 'avg pill shows the per-player share');
  assert.match(lp, /src="\/static\/js\/league-rules\.js/);
  const rb2 = JSON.parse((await admin.get(`/roster-builder?team=${team.id}`)).text.match(/<script type="application\/json" id="rb-data">([\s\S]*?)<\/script>/)[1]);
  const t2 = rb2.teams.find((x) => x.id === team.id);
  assert.deepStrictEqual([t2.cap, t2.size, t2.per], [45, 15, 3]);
});

test('positions: admins, raters and the team captain set F / D / G on the roster page; goalies stop counting', async () => {
  await h.createUser({ email: 'pos-admin@test.com', name: 'Pos Admin', role: 'admin' });
  await h.createUser({ email: 'pos-rater@test.com', name: 'Pos Rater', role: 'rater' });
  await h.createUser({ email: 'pos-player@test.com', name: 'Pos Player', role: 'player' });
  const admin = await h.login(app, 'pos-admin@test.com');
  for (const [first, team, n] of [['Pia', 'Pos A', '1'], ['Quin', 'Pos A', '31'], ['Ray', 'Pos B', '2']]) {
    await h.post(admin, '/admin/players', { first_name: first, last_name: 'Pos', team, division: 'D3', jersey_number: n }, '/admin/players/new');
  }
  const id = async (f) => (await h.db.one(`SELECT id FROM players WHERE first_name = $1 AND last_name = 'Pos'`, [f])).id;
  const [pia, quin, ray] = [await id('Pia'), await id('Quin'), await id('Ray')];
  for (const p of [pia, quin]) await h.post(admin, `/players/${p}/rate`, fullRating({ [S]: 'D1:M' }));
  const teamA = await h.db.one(`SELECT id FROM teams WHERE name = 'Pos A'`);
  const teamB = await h.db.one(`SELECT id FROM teams WHERE name = 'Pos B'`);
  const cap = await h.createUser({ email: 'pos-cap@test.com', name: 'Pos Cap', role: 'captain' });
  await h.db.query('UPDATE users SET captain_team_id = $1 WHERE id = $2', [teamA.id, cap.id]);
  const rater = await h.login(app, 'pos-rater@test.com');
  const captain = await h.login(app, 'pos-cap@test.com');
  const player = await h.login(app, 'pos-player@test.com');
  const posOf = async (pid, tid) => (await h.db.one(
    'SELECT tr.position FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND tr.team_id = $2', [pid, tid])).position;

  // The dropdown shows for admins, raters and the captain; not for players
  const url = (tid, pid) => `/teams/${tid}/roster/${pid}/position`;
  for (const agent of [admin, rater, captain]) assert.match((await agent.get(`/teams/${teamA.id}`)).text, new RegExp(`action="${url(teamA.id, quin)}"`));
  assert.doesNotMatch((await player.get(`/teams/${teamA.id}`)).text, /class="pos-form"/);
  assert.match((await admin.get(`/teams/${teamA.id}`)).text, /<option value="G" >G · Goalie<\/option>/);

  // Score is 10 with two D1 Mediums; the captain marks Quin a goalie → 5
  assert.match((await admin.get(`/teams/${teamA.id}`)).text, /Score<\/span> <strong>10\.00/);
  const r = await h.post(captain, url(teamA.id, quin), { position: 'G' }, `/teams/${teamA.id}`);
  assert.strictEqual(r.headers.location, `/teams/${teamA.id}#player-${quin}`);
  assert.strictEqual(await posOf(quin, teamA.id), 'G');
  const page = (await admin.get(`/teams/${teamA.id}`)).text;
  assert.match(page, /Score<\/span> <strong>5\.00/);
  assert.match(page, /<option value="G" selected>G · Goalie<\/option>/);
  assert.ok(await h.db.one(`SELECT 1 AS ok FROM audit_log WHERE action = 'position_changed' AND entity_id = $1 AND details->>'to' = 'G'`, [quin]));

  // Raters and admins too; blank clears; bad values are refused
  await h.post(rater, url(teamA.id, pia), { position: 'd' }, `/teams/${teamA.id}`);
  assert.strictEqual(await posOf(pia, teamA.id), 'D');
  await h.post(admin, url(teamA.id, pia), { position: 'X' }, `/teams/${teamA.id}`);
  assert.strictEqual(await posOf(pia, teamA.id), 'D');
  await h.post(admin, url(teamA.id, pia), { position: '' }, `/teams/${teamA.id}`);
  assert.strictEqual(await posOf(pia, teamA.id), null);

  // The captain can't change another team; players can't change any; the player must be on the team
  assert.strictEqual((await h.post(captain, url(teamB.id, ray), { position: 'G' }, `/teams/${teamB.id}`)).status, 403);
  assert.strictEqual((await h.post(player, url(teamA.id, pia), { position: 'G' }, `/teams/${teamA.id}`)).status, 403);
  await h.post(admin, url(teamA.id, ray), { position: 'G' }, `/teams/${teamA.id}`);
  assert.strictEqual(await posOf(ray, teamB.id), null);
});

test('quick controls: position, exception and Edit on the team summary, player page and search, returning to the same page', async () => {
  const { safeBack } = require('../src/lib/back');
  assert.deepStrictEqual(['/reports/teams?team=1#player-2', '//evil.com', 'https://evil.com', '/a b', ''].map(safeBack), ['/reports/teams?team=1#player-2', null, null, null, null]);
  await h.createUser({ email: 'qc-admin@test.com', name: 'Qc Admin', role: 'admin' });
  await h.createUser({ email: 'qc-rater@test.com', name: 'Qc Rater', role: 'rater' });
  await h.createUser({ email: 'qc-player@test.com', name: 'Qc Player', role: 'player' });
  const admin = await h.login(app, 'qc-admin@test.com');
  const rater = await h.login(app, 'qc-rater@test.com');
  const player = await h.login(app, 'qc-player@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Quick', last_name: 'Control', team: 'Quick FC', division: 'D3', jersey_number: '8' }, '/admin/players/new');
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Control'`);
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Quick FC'`);
  const report = `/reports/teams?team=${team.id}`;
  const back = `${report}#player-${p.id}`;

  // Team summary: admins get position, exception and Edit; raters position only; players nothing
  let page = (await admin.get(report)).text;
  assert.match(page, new RegExp(`action="/teams/${team.id}/roster/${p.id}/position"`));
  assert.match(page, new RegExp(`action="/admin/teams/${team.id}/exceptions"`));
  assert.match(page, new RegExp(`href="/admin/players/${p.id}/edit\\?back=${encodeURIComponent(back).replace(/[.?]/g, '\\$&')}">Edit`));
  const rPage = (await rater.get(report)).text;
  assert.match(rPage, /class="pos-form"/);
  assert.doesNotMatch(rPage, /exceptions"/);
  assert.doesNotMatch((await player.get(report)).text, /class="pos-form"|exceptions"|\/edit/);

  // Changing the position or adding an exception from the summary returns to the summary
  const pos = await h.post(admin, `/teams/${team.id}/roster/${p.id}/position`, { position: 'D', back }, report);
  assert.strictEqual(pos.headers.location, back);
  const ex = await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'add', player_id: p.id, reason: 'Board approved', back }, report);
  assert.strictEqual(ex.headers.location, back);
  page = (await admin.get(report)).text;
  assert.match(page, /<option value="D" selected>D · Defense<\/option>/);
  assert.match(page, /✓ Exception/);
  const off = await h.post(admin, `/teams/${team.id}/roster/${p.id}/position`, { position: 'F', back: '//evil.com' }, report);
  assert.strictEqual(off.headers.location, `/teams/${team.id}#player-${p.id}`, 'off-site return addresses are ignored');

  // Edit from the summary comes back to it
  const form = await admin.get(`/admin/players/${p.id}/edit?back=${encodeURIComponent(back)}`);
  assert.match(form.text, new RegExp(`name="back" value="${back.replace(/[.?]/g, '\\$&')}"`));
  const saved = await h.post(admin, `/admin/players/${p.id}`, { first_name: 'Quick', last_name: 'Control', on_roster: 'on', active: 'on', back }, `/admin/players/${p.id}/edit`);
  assert.strictEqual(saved.headers.location, back);

  // Player page and search list carry the same controls
  const show = (await admin.get(`/players/${p.id}`)).text;
  assert.match(show, new RegExp(`action="/teams/${team.id}/roster/${p.id}/position"`));
  assert.match(show, /✓ Exception/);
  assert.match((await player.get(`/players/${p.id}`)).text, /tag-approved" title="Board approved">Exception/);
  const search = (await admin.get('/players?q=control')).text;
  assert.match(search, new RegExp(`action="/teams/${team.id}/roster/${p.id}/position"`));
  assert.match(search, new RegExp(`href="/admin/players/${p.id}/edit\\?back=`));
});

test('adding to a roster: choose an existing player (ratings come along) or add a new one, with a same-name check', async () => {
  await h.createUser({ email: 'pool-admin@test.com', name: 'Pool Admin', role: 'admin' });
  await h.createUser({ email: 'pool-rater@test.com', name: 'Pool Rater', role: 'rater' });
  const admin = await h.login(app, 'pool-admin@test.com');
  const rater = await h.login(app, 'pool-rater@test.com');
  await h.post(admin, '/admin/players', { first_name: 'Pete', last_name: 'Poolside', team: 'Pool Old FC', division: 'D3', jersey_number: '9' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Nora', last_name: 'Newteam', team: 'Pool New FC', division: 'D3', jersey_number: '1' }, '/admin/players/new');
  const pete = await h.db.one(`SELECT id FROM players WHERE last_name = 'Poolside'`);
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Pool New FC'`);
  await h.post(rater, `/players/${pete.id}/rate`, fullRating({ [S]: 'C2:M' }));

  // Search finds Pete on his other team, with his rating; the new-player form is there too
  const page = (await admin.get(`/teams/${team.id}/roster/new?q=pete pool`)).text;
  assert.match(page, /Choose an existing player/);
  assert.match(page, /Poolside, Pete/);
  assert.match(page, /This season: Pool Old FC #9/);
  assert.match(page, new RegExp(`name="player_id" value="${pete.id}"`));
  assert.match(page, /Add a new player \(not listed\)/);
  assert.match((await admin.get(`/teams/${team.id}/roster/new?q=zzzz`)).text, /No listed player matches/);
  assert.match((await admin.get(`/teams/${team.id}/roster/new?q=nora`)).text, /Already on Pool New FC/);

  // Add him as a sub goalie with a new number; he stays on his old team and keeps his rating
  const add = await h.post(admin, `/teams/${team.id}/roster`, { player_id: String(pete.id), jersey_number: '44', position: 'G', is_sub: 'on' }, `/teams/${team.id}/roster/new?q=pete`);
  assert.strictEqual(add.status, 302);
  assert.strictEqual(add.headers.location, `/teams/${team.id}#player-${pete.id}`);
  const spots = await h.db.many(`SELECT t.name, tr.jersey_number, tr.position, tr.is_sub FROM team_rosters tr JOIN teams t ON t.id = tr.team_id
    JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 ORDER BY t.name`, [pete.id]);
  assert.deepStrictEqual(spots.map((s) => [s.name, s.jersey_number, s.position, s.is_sub]), [['Pool New FC', '44', 'G', true], ['Pool Old FC', '9', null, false]]);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [pete.id])).n, 1);
  assert.ok(await h.db.one(`SELECT 1 AS x FROM audit_log WHERE action = 'player_added_to_roster' AND entity_id = $1`, [pete.id]));
  assert.match((await admin.get(`/teams/${team.id}`)).text, /Poolside, Pete/);
  // Adding him again just says he's already there
  await h.post(admin, `/teams/${team.id}/roster`, { player_id: String(pete.id) }, `/teams/${team.id}/roster/new`);
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM team_rosters WHERE team_id = $1`, [team.id])).n, 2);

  // A new player with a listed name asks first; confirm_new creates them
  const other = await h.db.one(`SELECT id FROM teams WHERE name = 'Pool Old FC'`);
  await h.post(admin, '/admin/players', { first_name: 'Sam', last_name: 'Same', team: 'Pool Old FC', division: 'D3', jersey_number: '5' }, '/admin/players/new');
  const ask = await h.post(admin, `/teams/${team.id}/roster`, { first_name: 'sam', last_name: 'SAME', jersey_number: '6', position: 'F' }, `/teams/${team.id}/roster/new`);
  assert.strictEqual(ask.status, 422);
  assert.match(ask.text, /may already be listed/);
  assert.match(ask.text, /Same name/);
  assert.match(ask.text, /name="confirm_new"/);
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM players WHERE lower(last_name) = 'same'`)).n, 1);
  const made = await h.post(admin, `/teams/${team.id}/roster`, { first_name: 'Sam', last_name: 'Same', jersey_number: '6', position: 'F', confirm_new: 'on' }, `/teams/${team.id}/roster/new`);
  assert.strictEqual(made.status, 302);
  const sams = await h.db.many(`SELECT p.id, tr.team_id, tr.position FROM players p JOIN season_players sp ON sp.player_id = p.id JOIN team_rosters tr ON tr.season_player_id = sp.id WHERE p.last_name = 'Same' ORDER BY p.id`);
  assert.deepStrictEqual(sams.map((s) => [s.team_id, s.position]), [[other.id, null], [team.id, 'F']]);
  // A name nobody has goes straight in
  assert.strictEqual((await h.post(admin, `/teams/${team.id}/roster`, { first_name: 'Una', last_name: 'Unique' }, `/teams/${team.id}/roster/new`)).status, 302);

  // Raters (not captains) can't add players
  assert.strictEqual((await rater.get(`/teams/${team.id}/roster/new`)).status, 403);
  assert.strictEqual((await h.post(rater, `/teams/${team.id}/roster`, { player_id: String(pete.id) })).status, 403);
});

test('season rollover: bring in rosters with carried ratings, rules and captains; archive the old season read-only', async () => {
  await h.createUser({ email: 'ro-admin@test.com', name: 'Ro Admin', role: 'admin' });
  await h.createUser({ email: 'ro-rater@test.com', name: 'Ro Rater', role: 'rater' });
  const admin = await h.login(app, 'ro-admin@test.com');
  const rater = await h.login(app, 'ro-rater@test.com');
  const old = await h.db.one('SELECT * FROM seasons WHERE is_current');
  await h.post(admin, '/admin/players', { first_name: 'Rolly', last_name: 'Over', team: 'Rollers', division: 'D3', jersey_number: '5' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Una', last_name: 'Rated', team: 'Rollers', division: 'D3', jersey_number: '6' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Gone', last_name: 'Inactive', team: 'Rollers', division: 'D3' }, '/admin/players/new');
  const rolly = await h.db.one(`SELECT id FROM players WHERE last_name = 'Over'`);
  const una = await h.db.one(`SELECT id FROM players WHERE last_name = 'Rated'`);
  await h.db.query(`UPDATE players SET active = false WHERE last_name = 'Inactive'`);
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Rollers' AND season_id = $1`, [old.id]);
  await h.post(rater, `/players/${rolly.id}/rate`, fullRating({ [S]: 'D1:M' })); // 5 points
  await h.db.query(`UPDATE team_rosters SET position = 'D', is_sub = true WHERE team_id = $1 AND season_player_id = (SELECT id FROM season_players WHERE player_id = $2 AND season_id = $3)`, [team.id, una.id, old.id]);
  await h.post(admin, '/admin/league-rules', { division: 'D3', roster_size: '17', cap_per_player: '2.75', max_rating: '5', top_rating: '4', max_top: '2' }, '/reports/leagues/D3');
  await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'add', player_id: String(rolly.id), reason: 'Board approved' }, `/teams/${team.id}`);
  const cap = await h.createUser({ email: 'ro-cap@test.com', name: 'Ro Cap', role: 'captain' });
  await h.db.query('UPDATE users SET captain_team_id = $1 WHERE id = $2', [team.id, cap.id]);
  const ratingsBefore = (await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE season_id = $1', [old.id])).n;

  // New season from the old one, made current, old one archived
  const create = await h.post(admin, '/admin/seasons', { name: 'Rollover Season', copy_from: String(old.id), carry_ratings: 'on', copy_rules: 'on', move_captains: 'on', archive_source: 'on', make_current: 'on', ratings_open: 'on' }, '/admin/seasons');
  assert.strictEqual(create.status, 302);
  const next = await h.db.one(`SELECT * FROM seasons WHERE name = 'Rollover Season'`);
  assert.ok(next.is_current);
  const flash = (await admin.get(create.headers.location)).text;
  assert.match(flash, /carried over/);
  assert.match(flash, /archived/);
  const newTeam = await h.db.one(`SELECT id FROM teams WHERE name = 'Rollers' AND season_id = $1`, [next.id]);
  const spots = await h.db.many(`SELECT p.last_name, tr.jersey_number, tr.position, tr.is_sub, sp.carried_points, sp.carried_from_season_id
    FROM season_players sp JOIN players p ON p.id = sp.player_id LEFT JOIN team_rosters tr ON tr.season_player_id = sp.id
    WHERE sp.season_id = $1 AND p.last_name IN ('Over', 'Rated', 'Inactive') ORDER BY p.last_name`, [next.id]);
  assert.deepStrictEqual(spots.map((x) => [x.last_name, x.jersey_number, x.position, x.is_sub, x.carried_points === null ? null : Number(x.carried_points)]),
    [['Over', '5', null, false, 5], ['Rated', '6', 'D', true, null]], 'inactive players stay behind; unrated players carry nothing');
  assert.strictEqual(spots[0].carried_from_season_id, old.id);
  // Rules, exception and captain came along; old ratings untouched
  assert.ok(await h.db.one(`SELECT 1 AS x FROM league_rules WHERE season_id = $1 AND division = 'D3' AND max_rating = 5`, [next.id]));
  assert.ok(await h.db.one(`SELECT 1 AS x FROM league_caps WHERE season_id = $1 AND division = 'D3' AND per_player = 2.75`, [next.id]));
  assert.ok(await h.db.one(`SELECT 1 AS x FROM team_exceptions WHERE team_id = $1 AND player_id = $2`, [newTeam.id, rolly.id]));
  assert.strictEqual((await h.db.one('SELECT captain_team_id FROM users WHERE id = $1', [cap.id])).captain_team_id, newTeam.id);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE season_id = $1', [old.id])).n, ratingsBefore);

  // The carried rating counts this season until a new one comes in
  await h.post(admin, '/season', { season_id: String(next.id), return_to: '/players' });
  assert.match((await admin.get(`/players/${rolly.id}`)).text, /Carried over: 5\.00/);
  assert.match((await admin.get(`/teams/${newTeam.id}`)).text, /5\.00 · carried over from /);
  await h.post(rater, '/season', { season_id: String(next.id), return_to: '/players' });
  await h.post(rater, `/players/${rolly.id}/rate`, fullRating({ season_id: String(next.id), [S]: 'C2:M' }));
  const after = (await admin.get(`/players/${rolly.id}`)).text;
  assert.doesNotMatch(after, /Carried over: /);
  assert.match(after, /Rating <strong>8\.00/);

  // The archived season: read-only, out of the picker, still in history
  const archived = await h.db.one('SELECT archived_at, ratings_open FROM seasons WHERE id = $1', [old.id]);
  assert.ok(archived.archived_at);
  assert.strictEqual(archived.ratings_open, false);
  // Only admins can pick an archived season (marked archived); raters only see live seasons
  const picker = (await admin.get('/players')).text.match(/<select id="season-select"[\s\S]*?<\/select>/)[0];
  assert.match(picker, new RegExp(`value="${old.id}"[^>]*>[^<]*\\(archived\\)`));
  const raterPicker = (await rater.get('/players')).text.match(/<select id="season-select"[\s\S]*?<\/select>/)[0];
  assert.doesNotMatch(raterPicker, new RegExp(`value="${old.id}"`));
  assert.match((await admin.get('/admin/seasons')).text, /Archived seasons \(1\)/);
  assert.match((await admin.get(`/players/${rolly.id}`)).text, new RegExp(old.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const oldRating = await h.db.one('SELECT id FROM ratings WHERE season_id = $1 LIMIT 1', [old.id]);
  const blocked = [
    await h.post(admin, `/admin/ratings/${oldRating.id}/delete`, {}),
    await h.post(admin, `/teams/${team.id}/roster/${una.id}/position`, { position: 'G' }),
    await h.post(admin, `/admin/teams/${team.id}/exceptions`, { action: 'remove', player_id: String(rolly.id) }),
  ];
  assert.deepStrictEqual(blocked.map((r) => r.status), [403, 403, 403]);
  assert.match(blocked[0].text, /archived, so it&#39;s read-only/);
  // Viewing the archived season, rating and rules are locked too
  await h.post(admin, '/season', { season_id: String(old.id), return_to: '/players' });
  assert.match((await admin.get('/players')).text, /tag-warn" title="Read-only[^"]*">Archived/);
  assert.strictEqual((await h.post(admin, '/admin/league-rules', { division: 'D3', max_rating: '9' })).status, 403);
  assert.strictEqual((await h.post(admin, `/players/${una.id}/rate`, fullRating({ season_id: String(old.id) }))).status, 403);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE season_id = $1', [old.id])).n, ratingsBefore);
  // The current season can't be archived or an archived one made current; unarchiving restores it
  await h.post(admin, `/admin/seasons/${next.id}/archive`, {}, `/admin/seasons/${next.id}`);
  assert.strictEqual((await h.db.one('SELECT archived_at FROM seasons WHERE id = $1', [next.id])).archived_at, null);
  await h.post(admin, `/admin/seasons/${old.id}/current`, {}, '/admin/seasons');
  assert.strictEqual((await h.db.one('SELECT is_current FROM seasons WHERE id = $1', [old.id])).is_current, false);
  await h.post(admin, `/admin/seasons/${old.id}/archive`, { action: 'unarchive' }, `/admin/seasons/${old.id}`);
  assert.strictEqual((await h.db.one('SELECT archived_at FROM seasons WHERE id = $1', [old.id])).archived_at, null);
  assert.strictEqual((await h.post(admin, `/teams/${team.id}/roster/${una.id}/position`, { position: 'G' })).status, 302);

  // Bringing a roster into an existing season is safe to repeat
  await h.post(admin, '/admin/seasons', { name: 'Empty Season' }, '/admin/seasons');
  const empty = await h.db.one(`SELECT id FROM seasons WHERE name = 'Empty Season'`);
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM season_players WHERE season_id = $1', [empty.id])).n, 0, 'no copy unless asked');
  for (let i = 0; i < 2; i++) await h.post(admin, `/admin/seasons/${empty.id}/port`, { copy_from: String(next.id), carry_ratings: 'on' }, `/admin/seasons/${empty.id}`);
  const ported = await h.db.one(`SELECT sp.carried_points, (SELECT count(*)::int FROM team_rosters tr WHERE tr.season_player_id = sp.id) AS spots
    FROM season_players sp WHERE sp.season_id = $1 AND sp.player_id = $2`, [empty.id, rolly.id]);
  assert.deepStrictEqual([Number(ported.carried_points), ported.spots], [8, 1], 'carries the newest final rating; no duplicate spots');
});

test('ratings carry over automatically: a season imported without "bring in" still counts returning players as rated', async () => {
  await h.createUser({ email: 'co-admin@test.com', name: 'Co Admin', role: 'admin' });
  await h.createUser({ email: 'co-rater@test.com', name: 'Co Rater', role: 'rater' });
  const admin = await h.login(app, 'co-admin@test.com');
  const rater = await h.login(app, 'co-rater@test.com');
  const first = await h.db.one('SELECT * FROM seasons WHERE is_current');
  await h.post(admin, '/admin/players', { first_name: 'Carl', last_name: 'Carry', team: 'Carriers', division: 'D3', jersey_number: '3' }, '/admin/players/new');
  const carl = await h.db.one(`SELECT id FROM players WHERE last_name = 'Carry'`);
  await h.post(rater, `/players/${carl.id}/rate`, fullRating({ [S]: 'D1:M' })); // 5.00

  // A new season set up some other way (e.g. a SportsEngine import): the player is added with no carry recorded
  await h.post(admin, '/admin/seasons', { name: 'Imported Season', start_date: '2099-01-01', make_current: 'on', ratings_open: 'on' }, '/admin/seasons');
  const next = await h.db.one(`SELECT id FROM seasons WHERE name = 'Imported Season'`);
  await h.post(admin, '/admin/players', { first_name: 'Nova', last_name: 'Newcomer', team: 'Carriers', division: 'D3' }, '/admin/players/new');
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Carriers' AND season_id = $1`, [next.id]);
  await h.post(admin, `/teams/${team.id}/roster`, { player_id: String(carl.id), jersey_number: '3' }, `/teams/${team.id}/roster/new`);
  const sp = await h.db.one('SELECT carried_points FROM season_players WHERE season_id = $1 AND player_id = $2', [next.id, carl.id]);
  assert.strictEqual(sp.carried_points, null, 'nothing stored');

  // Counted as rated everywhere, with last season's points
  await h.post(admin, '/season', { season_id: String(next.id), return_to: '/players' });
  const teamPage = (await admin.get(`/teams/${team.id}`)).text;
  assert.match(teamPage, /<span class="sb-num">1<\/span><span class="sb-label">Rated<\/span>/);
  assert.match(teamPage, new RegExp(`5\\.00 · carried over from ${first.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match((await admin.get('/players')).text, /<span class="sb-num">1<\/span><span class="sb-label">Rated<\/span>/);
  const unrated = (await admin.get('/players?status=none')).text;
  assert.doesNotMatch(unrated, /Carry, Carl/);
  assert.match(unrated, /Newcomer, Nova/);
  assert.match((await admin.get(`/players/${carl.id}`)).text, /Carried over: 5\.00/);
  assert.match((await admin.get(`/reports/teams?team=${team.id}`)).text, /5\.00/);
  const dash = (await admin.get('/admin')).text;
  assert.match(dash, /<span class="stat-num">1<\/span><span>Players with no ratings/);

  // A requested re-rating replaces it
  await h.post(rater, '/season', { season_id: String(next.id), return_to: '/players' });
  await h.post(rater, `/players/${carl.id}/rate`, fullRating({ season_id: String(next.id), [S]: 'C2:M' }));
  assert.match((await admin.get(`/players/${carl.id}`)).text, /Rating <strong>8\.00/);
});

test('teams: admins add teams, move them between leagues, and delete them while keeping the players', async () => {
  await h.createUser({ email: 'tm-admin@test.com', name: 'Tm Admin', role: 'admin' });
  await h.createUser({ email: 'tm-rater@test.com', name: 'Tm Rater', role: 'rater' });
  const admin = await h.login(app, 'tm-admin@test.com');
  const rater = await h.login(app, 'tm-rater@test.com');
  const season = await h.db.one('SELECT * FROM seasons WHERE is_current');
  await h.post(admin, '/admin/players', { first_name: 'Mo', last_name: 'Mover', team: 'Movers', division: 'D3', jersey_number: '11', position: 'D' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Two', last_name: 'Teams', team: 'Movers', division: 'D3', jersey_number: '12' }, '/admin/players/new');
  const mo = await h.db.one(`SELECT id FROM players WHERE last_name = 'Mover'`);
  const two = await h.db.one(`SELECT id FROM players WHERE last_name = 'Teams'`);
  await h.post(rater, `/players/${mo.id}/rate`, fullRating({ [S]: 'D1:M' }));
  const movers = await h.db.one(`SELECT * FROM teams WHERE name = 'Movers' AND season_id = $1`, [season.id]);

  // Add a team from the leagues page
  assert.match((await admin.get('/players')).text, /\+ Add a team/);
  assert.doesNotMatch((await rater.get('/players')).text, /\+ Add a team/);
  const add = await h.post(admin, '/admin/teams', { season_id: String(season.id), name: 'Brand New', division: 'D3' }, '/players');
  const fresh = await h.db.one(`SELECT * FROM teams WHERE name = 'Brand New' AND season_id = $1`, [season.id]);
  assert.strictEqual(add.headers.location, `/teams/${fresh.id}`);
  assert.strictEqual(fresh.division, 'D3');
  assert.match((await admin.get(`/teams/${fresh.id}`)).text, /Team settings/);
  assert.match((await admin.get('/leagues/D3')).text, /Brand New/);
  assert.match((await h.post(admin, '/admin/teams', { season_id: String(season.id), name: 'brand new', division: 'D1' }, '/players').then((r) => admin.get(r.headers.location))).text, /already has a team named/);
  assert.strictEqual((await h.post(rater, '/admin/teams', { season_id: String(season.id), name: 'Sneaky' })).status, 403);
  // Two Teams is on both
  await h.post(admin, `/teams/${fresh.id}/roster`, { player_id: String(two.id), jersey_number: '7' }, `/teams/${fresh.id}/roster/new`);

  // Move Movers to another league: players and rating come along
  const move = await h.post(admin, `/admin/teams/${movers.id}`, { name: 'Movers', division: 'C1B2', back: `/teams/${movers.id}` }, `/teams/${movers.id}`);
  assert.strictEqual(move.headers.location, `/teams/${movers.id}`);
  assert.match((await admin.get(move.headers.location)).text, /Movers moved from D3 to C1B2/);
  assert.strictEqual((await h.db.one('SELECT division FROM teams WHERE id = $1', [movers.id])).division, 'C1B2');
  assert.match((await admin.get('/leagues/C1B2')).text, /Movers/);
  assert.match((await admin.get(`/teams/${movers.id}`)).text, /Mover, Mo/);

  // Delete it: players stay on the season roster with their ratings
  const settings = (await admin.get(`/teams/${movers.id}`)).text;
  assert.match(settings, new RegExp(`action="/admin/teams/${movers.id}/delete"[\\s\\S]*?name="back" value="/leagues/C1B2"`));
  const del = await h.post(admin, `/admin/teams/${movers.id}/delete`, { back: '/leagues/C1B2' }, `/teams/${movers.id}`);
  assert.strictEqual(del.headers.location, '/leagues/C1B2');
  assert.match((await admin.get('/players')).text, /Team &#34;Movers&#34; deleted. Its 2 players stay on the/);
  assert.strictEqual(await h.db.one('SELECT id FROM teams WHERE id = $1', [movers.id]), null);
  const moSpots = await h.db.many(`SELECT tr.team_id, tr.jersey_number, tr.position FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND sp.season_id = $2`, [mo.id, season.id]);
  assert.deepStrictEqual(moSpots.map((x) => [x.team_id, x.jersey_number, x.position]), [[null, '11', 'D']], 'kept with no team, number and position');
  const twoSpots = await h.db.many(`SELECT tr.team_id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND sp.season_id = $2`, [two.id, season.id]);
  assert.deepStrictEqual(twoSpots.map((x) => x.team_id), [fresh.id], 'still on their other team');
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [mo.id])).n, 1);
  assert.match((await admin.get(`/players/${mo.id}`)).text, /No team/);
  // …and can be put on another team, replacing the team-less spot
  await h.post(admin, `/teams/${fresh.id}/roster`, { player_id: String(mo.id) }, `/teams/${fresh.id}/roster/new`);
  const moNow = await h.db.many(`SELECT tr.team_id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1 AND sp.season_id = $2`, [mo.id, season.id]);
  assert.deepStrictEqual(moNow.map((x) => x.team_id), [fresh.id]);
});

test('compare rosters: who did not carry over and why, who is new, who changed teams; add the missing ones', async () => {
  await h.createUser({ email: 'cmp-admin@test.com', name: 'Cmp Admin', role: 'admin' });
  await h.createUser({ email: 'cmp-rater@test.com', name: 'Cmp Rater', role: 'rater' });
  const admin = await h.login(app, 'cmp-admin@test.com');
  const rater = await h.login(app, 'cmp-rater@test.com');
  const old = await h.db.one('SELECT * FROM seasons WHERE is_current');
  for (const [f, l, t] of [['Stay', 'Same', 'Cmp A'], ['Swap', 'Team', 'Cmp A'], ['Iris', 'Inactive', 'Cmp A'], ['Left', 'Behind', 'Cmp B']]) {
    await h.post(admin, '/admin/players', { first_name: f, last_name: l, team: t, division: 'D3', jersey_number: '9' }, '/admin/players/new');
  }
  await h.db.query(`UPDATE players SET active = false WHERE last_name = 'Inactive'`);
  const teamA = await h.db.one(`SELECT id FROM teams WHERE name = 'Cmp A' AND season_id = $1`, [old.id]);
  await h.post(rater, `/teams/${teamA.id}/add-player`, { name: 'Red Helmet', number: '44', note: 'Red helmet' }, `/teams/${teamA.id}/add-player`);
  await h.post(admin, '/admin/seasons', { name: 'Cmp Next', copy_from: String(old.id), make_current: 'on', ratings_open: 'on' }, '/admin/seasons');
  const next = await h.db.one(`SELECT id FROM seasons WHERE name = 'Cmp Next'`);
  // In the new season: Left Behind is removed, Swap moves to Cmp B, a new player joins
  const left = await h.db.one(`SELECT id FROM players WHERE last_name = 'Behind'`);
  await h.db.query(`DELETE FROM season_players WHERE season_id = $1 AND player_id = $2`, [next.id, left.id]);
  const swap = await h.db.one(`SELECT id FROM players WHERE last_name = 'Team'`);
  const newB = await h.db.one(`SELECT id FROM teams WHERE name = 'Cmp B' AND season_id = $1`, [next.id]);
  await h.db.query(`UPDATE team_rosters SET team_id = $1 WHERE season_player_id = (SELECT id FROM season_players WHERE season_id = $2 AND player_id = $3)`, [newB.id, next.id, swap.id]);
  await h.post(admin, '/admin/players', { first_name: 'Fresh', last_name: 'Face', team: 'Cmp A', division: 'D3' }, '/admin/players/new');

  const page = (await admin.get(`/admin/seasons/compare?from=${old.id}&to=${next.id}`)).text;
  assert.match(page, /Compare rosters/);
  const missing = page.slice(page.indexOf('id="missing"'), page.indexOf('id="new"'));
  assert.match(missing, /Inactive, Iris[\s\S]*Inactive \(not brought over\)/);
  assert.match(missing, /Added by a rater/);
  assert.match(missing, /Behind, Left[\s\S]*Not on the new roster/);
  assert.doesNotMatch(missing, /Same, Stay/);
  assert.match(page.slice(page.indexOf('id="new"'), page.indexOf('id="moved"')), /Face, Fresh/);
  assert.match(page.slice(page.indexOf('id="moved"')), /Team, Swap[\s\S]*Cmp A #9[\s\S]*Cmp B #9/);
  assert.strictEqual((await rater.get('/admin/seasons/compare')).status, 403);

  // Add the missing player back onto the same-name team
  const add = await h.post(admin, '/admin/seasons/compare/add', { from: String(old.id), to: String(next.id), player_ids: [String(left.id)] }, `/admin/seasons/compare?from=${old.id}&to=${next.id}`);
  assert.match((await admin.get(add.headers.location)).text, /1 player added to Cmp Next/);
  const back = await h.db.one(`SELECT t.name, tr.jersey_number FROM team_rosters tr JOIN teams t ON t.id = tr.team_id JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.season_id = $1 AND sp.player_id = $2`, [next.id, left.id]);
  assert.deepStrictEqual([back.name, back.jersey_number], ['Cmp B', '9']);
});

test('league names: a season on the old names converts to today\'s, caps and rules move with them and still read right', async () => {
  const { levelForDivision, currentDivisionName } = require('../src/lib/levels');
  assert.deepStrictEqual(['D3', 'D2', 'D1C2', 'D1/C2', 'C1B2', 'Rec'].map(currentDivisionName), ['D2', 'D1', 'C2', 'C2', 'C1B2', 'Rec']);
  assert.deepStrictEqual(['D3', 'D2', 'D1'].map((d) => levelForDivision(d, 'former')), ['D2', 'D1', 'D1']);
  assert.deepStrictEqual(['D3', 'D2', 'D1', 'C2'].map((d) => levelForDivision(d, 'current')), ['D2', 'D2', 'D1', 'C2']);

  await h.createUser({ email: 'ln-admin@test.com', name: 'Ln Admin', role: 'admin' });
  const admin = await h.login(app, 'ln-admin@test.com');
  await h.post(admin, '/admin/seasons', { name: 'Old Names Season', make_current: 'on', ratings_open: 'on' }, '/admin/seasons');
  const season = await h.db.one(`SELECT * FROM seasons WHERE name = 'Old Names Season'`);
  assert.strictEqual(season.division_names, 'current', 'new seasons use today\'s names');
  await h.db.query(`UPDATE seasons SET division_names = 'former' WHERE id = $1`, [season.id]); // as if imported before this change
  for (const [t, d] of [['Low Team', 'D3'], ['Mid Team', 'D2'], ['Up Team', 'D1C2'], ['Top Team', 'C1B2']]) {
    await h.post(admin, '/admin/players', { first_name: 'P', last_name: t, team: t, division: d }, '/admin/players/new');
  }
  await h.post(admin, '/admin/league-rules', { division: 'D3', roster_size: '17', cap_per_player: '2.75', max_rating: '5' }, '/reports/leagues/D3');
  await h.post(admin, '/admin/league-rules', { division: 'D2', max_rating: '7' }, '/reports/leagues/D2');
  assert.match((await admin.get('/reports/leagues/D2')).text, /cap 85\.00/, 'old D2 is today\'s D1');
  assert.match((await admin.get('/reports/teams')).text, /use the <strong>old naming<\/strong>/);
  const page = (await admin.get(`/admin/seasons/${season.id}`)).text;
  assert.match(page, /<strong>D3<\/strong> → <strong>D2<\/strong> \(1 team\)/);
  assert.match(page, /<strong>D1C2<\/strong> → <strong>C2<\/strong>/);

  const conv = await h.post(admin, `/admin/seasons/${season.id}/division-names`, {}, `/admin/seasons/${season.id}`);
  assert.match((await admin.get(conv.headers.location)).text, /League names updated in Old Names Season: D1C2 → C2 \(1 team\), D2 → D1 \(1 team\), D3 → D2 \(1 team\)/);
  const teams = await h.db.many(`SELECT name, division FROM teams WHERE season_id = $1 ORDER BY name`, [season.id]);
  assert.deepStrictEqual(teams.map((t) => [t.name, t.division]), [['Low Team', 'D2'], ['Mid Team', 'D1'], ['Top Team', 'C1B2'], ['Up Team', 'C2']]);
  assert.strictEqual((await h.db.one('SELECT division_names FROM seasons WHERE id = $1', [season.id])).division_names, 'current');
  const caps = await h.db.many('SELECT division, per_player FROM league_caps WHERE season_id = $1', [season.id]);
  assert.deepStrictEqual(caps.map((c) => [c.division, Number(c.per_player)]), [['D2', 2.75]]);
  const rules = await h.db.many('SELECT division, max_rating FROM league_rules WHERE season_id = $1 ORDER BY division', [season.id]);
  assert.deepStrictEqual(rules.map((r) => [r.division, Number(r.max_rating)]), [['D1', 7], ['D2', 5]]);
  assert.match((await admin.get('/reports/leagues/D1')).text, /cap 85\.00/, 'D1 is still D1');
  assert.match((await admin.get('/reports/leagues/D2')).text, /cap 46\.75/, 'the D3 cap moved to D2');
  assert.doesNotMatch((await admin.get('/reports/teams')).text, /old naming/);

  // Team settings are on the team summary page too
  const low = await h.db.one(`SELECT id FROM teams WHERE name = 'Low Team' AND season_id = $1`, [season.id]);
  const summary = (await admin.get(`/reports/teams?team=${low.id}`)).text;
  assert.match(summary, /Team settings/);
  assert.match(summary, new RegExp(`name="back" value="/reports/teams\\?team=${low.id}"`));
  const move = await h.post(admin, `/admin/teams/${low.id}`, { name: 'Low Team', division: 'D1', back: `/reports/teams?team=${low.id}` });
  assert.strictEqual(move.headers.location, `/reports/teams?team=${low.id}`);
  assert.strictEqual((await h.db.one('SELECT division FROM teams WHERE id = $1', [low.id])).division, 'D1');
});

test('the site asks search engines not to index or crawl it', async () => {
  const robots = await h.request(app).get('/robots.txt');
  assert.strictEqual(robots.status, 200);
  assert.match(robots.headers['content-type'], /text\/plain/);
  assert.match(robots.text, /User-agent: \*\nDisallow: \/\n/);
  for (const url of ['/', '/how-it-works', '/login', '/static/favicon.svg', '/healthz', '/no-such-page']) {
    const res = await h.request(app).get(url);
    assert.match(res.headers['x-robots-tag'] || '', /noindex/, `${url} sends X-Robots-Tag`);
  }
  const home = await h.request(app).get('/');
  assert.match(home.text, /<meta name="robots" content="noindex, nofollow">/);
});

test('admin users page: sections, search, name check flags, delete', async () => {
  const admin = await h.login(app, (await h.createUser({ email: 'uadmin@example.com', name: 'Una Admin', role: 'admin' })).email);
  await h.post(admin, '/admin/players', { first_name: 'Kerry', last_name: 'Listedplayer', team: 'Users Team', division: 'D2', jersey_number: '4' }, '/admin/players/new');
  const real = await h.createUser({ email: 'kerry@example.com', name: 'Kerry Listedplayer', role: 'player' });
  const close = await h.createUser({ email: 'kerri@example.com', name: 'Kerr Listedplayer', role: 'player' });
  const spam = await h.createUser({ email: 'spam1@example.com', name: 'Xqzt Spammer', role: 'player', status: 'pending' });
  const spam2 = await h.createUser({ email: 'spam2@example.com', name: 'Zzyx Robot', role: 'player' });
  const rater = await h.createUser({ email: 'nomatchrater@example.com', name: 'Qwop Nomatch', role: 'rater' });
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Listedplayer'`);
  await h.db.query(`INSERT INTO ratings (season_id, player_id, rater_id, scale) SELECT id, $1, $2, 2 FROM seasons WHERE is_current`, [p.id, rater.id]);

  const page = (await admin.get('/admin/users')).text;
  assert.match(page, /Waiting for approval <span class="muted">\(\d+\)<\/span>/);
  assert.match(page, /Name doesn't match a player/);
  assert.match(page, new RegExp(`Player: <a href="/players/${p.id}">Kerry Listedplayer</a>`));

  const flagged = (await admin.get('/admin/users?name=flagged')).text;
  assert.match(flagged, /Xqzt Spammer/);
  assert.match(flagged, /Zzyx Robot/);
  assert.doesNotMatch(flagged, /kerry@example.com/);
  assert.doesNotMatch(flagged, /kerri@example.com/, 'close matches are not flagged');
  assert.match((await admin.get('/admin/users?name=close')).text, /Kerr Listedplayer/);
  const search = (await admin.get('/admin/users?q=spam1')).text;
  assert.match(search, /Xqzt Spammer/);
  assert.doesNotMatch(search, /Zzyx Robot/);

  // Mark as checked removes the flag; undo brings it back
  const back = '/admin/users?name=flagged';
  const chk = await h.post(admin, `/admin/users/${spam2.id}/name-check`, { back }, back);
  assert.strictEqual(chk.headers.location, back);
  assert.doesNotMatch((await admin.get(back)).text, /spam2@example\.com/);
  assert.match((await admin.get('/admin/users?name=checked')).text, /spam2@example\.com/);
  await h.post(admin, `/admin/users/${spam2.id}/name-check`, { action: 'undo' }, back);
  assert.match((await admin.get(back)).text, /spam2@example\.com/);

  // Delete one, then bulk-delete; an account with ratings is refused
  await h.post(admin, `/admin/users/${spam.id}/delete`, { back }, back);
  assert.strictEqual(await h.db.one('SELECT id FROM users WHERE id = $1', [spam.id]), null);
  assert.ok(await h.db.one(`SELECT 1 FROM audit_log WHERE action = 'user_deleted' AND entity_id = $1`, [spam.id]));
  await h.post(admin, '/admin/users/delete', { user_ids: [spam2.id, rater.id], back }, back);
  assert.strictEqual(await h.db.one('SELECT id FROM users WHERE id = $1', [spam2.id]), null);
  assert.ok(await h.db.one('SELECT id FROM users WHERE id = $1', [rater.id]), 'raters with ratings are kept');
  const me = await h.db.one(`SELECT id FROM users WHERE email = 'uadmin@example.com'`);
  await h.post(admin, `/admin/users/${me.id}/delete`, {}, '/admin/users');
  assert.ok(await h.db.one('SELECT id FROM users WHERE id = $1', [me.id]), 'cannot delete yourself');
  assert.ok(await h.db.one('SELECT id FROM users WHERE id = $1', [real.id]));
  assert.ok(await h.db.one('SELECT id FROM users WHERE id = $1', [close.id]));
});

test('open appeals and rating requests carry over when their season is archived or rolled over', async () => {
  await h.createUser({ email: 'carry-admin@test.com', name: 'Ap Admin', role: 'admin' });
  const admin = await h.login(app, 'carry-admin@test.com');
  const old = await h.db.one('SELECT * FROM seasons WHERE is_current');
  await h.post(admin, '/admin/players', { first_name: 'Appe', last_name: 'Aler', team: 'Appealers', division: 'D2', jersey_number: '8' }, '/admin/players/new');
  await h.post(admin, '/admin/players', { first_name: 'Late', last_name: 'Appeal', team: 'Appealers', division: 'D2', jersey_number: '9' }, '/admin/players/new');
  const p = await h.db.one(`SELECT id FROM players WHERE last_name = 'Aler'`);
  const late = await h.db.one(`SELECT id FROM players WHERE last_name = 'Appeal' AND first_name = 'Late'`);
  const ins = (status) => h.db.one(
    `INSERT INTO rating_contests (player_id, season_id, name, email, message, status) VALUES ($1, $2, 'Fan', 'fan@test.com', 'Look again', $3) RETURNING id`, [p.id, old.id, status]);
  const open = await ins('open');
  const done = await ins('resolved');
  const reqst = await h.db.one(`INSERT INTO rating_requests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Cap', 'cap@test.com', 'Please rate') RETURNING id`, [p.id, old.id]);

  // Roll over to a new current season and archive the old one
  const create = await h.post(admin, '/admin/seasons', { name: 'Appeal Carry Season', copy_from: String(old.id), carry_ratings: 'on', archive_source: 'on', make_current: 'on' }, '/admin/seasons');
  const next = await h.db.one(`SELECT * FROM seasons WHERE name = 'Appeal Carry Season'`);
  assert.match((await admin.get(create.headers.location)).text, /1 open appeal and 1 rating request carried over/);
  const moved = await h.db.one('SELECT season_id, original_season_id FROM rating_contests WHERE id = $1', [open.id]);
  assert.deepStrictEqual([moved.season_id, moved.original_season_id], [next.id, old.id]);
  assert.strictEqual((await h.db.one('SELECT season_id FROM rating_requests WHERE id = $1', [reqst.id])).season_id, next.id);
  assert.strictEqual((await h.db.one('SELECT season_id FROM rating_contests WHERE id = $1', [done.id])).season_id, old.id, 'resolved appeals stay with their season');
  assert.match((await admin.get('/reviews/appeals')).text, new RegExp(`made in ${old.name}, carried over to Appeal Carry Season`));

  // Deciding it assigns the rating in the new season
  const r = await h.post(admin, `/reviews/appeals/${open.id}/assign`, { points: '7', resolve: 'on' }, '/reviews/appeals');
  assert.strictEqual(r.status, 302);
  const sp = await h.db.one('SELECT points_override FROM season_players WHERE season_id = $1 AND player_id = $2', [next.id, p.id]);
  assert.strictEqual(Number(sp.points_override), 7);
  assert.strictEqual((await h.db.one('SELECT status FROM rating_contests WHERE id = $1', [open.id])).status, 'resolved');
  assert.strictEqual((await h.post(admin, `/reviews/requests/${reqst.id}/assign`, { points: '6' }, '/reviews/requests')).status, 302);

  // An open appeal still filed in the archived season (e.g. made before this change) carries over when decided
  const stray = await h.db.one(`INSERT INTO rating_contests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Fan', 'fan@test.com', 'Again') RETURNING id`, [late.id, old.id]);
  assert.strictEqual((await h.post(admin, `/reviews/appeals/${stray.id}/assign`, { points: '4', resolve: 'on' }, '/reviews/appeals')).status, 302);
  assert.strictEqual(Number((await h.db.one('SELECT points_override FROM season_players WHERE season_id = $1 AND player_id = $2', [next.id, late.id])).points_override), 4);
  assert.deepStrictEqual(Object.values(await h.db.one('SELECT season_id, original_season_id FROM rating_contests WHERE id = $1', [stray.id])), [next.id, old.id]);

  // A resolved appeal in the archived season can't be changed there
  await h.post(admin, `/reviews/appeals/${done.id}/assign`, { points: '9' }, '/reviews/appeals');
  assert.strictEqual(Number((await h.db.one('SELECT points_override FROM season_players WHERE season_id = $1 AND player_id = $2', [next.id, p.id])).points_override), 6, 'still the rating request\'s 6');
  assert.strictEqual((await h.db.one('SELECT assigned_points FROM rating_contests WHERE id = $1', [done.id])).assigned_points, null);

  // Archiving a season on its own moves its open appeals to the current season
  await h.db.query('UPDATE seasons SET archived_at = NULL WHERE id = $1', [old.id]);
  const again = await h.db.one(`INSERT INTO rating_contests (player_id, season_id, name, email, message) VALUES ($1, $2, 'Fan', 'fan@test.com', 'Once more') RETURNING id`, [p.id, old.id]);
  await h.post(admin, `/admin/seasons/${old.id}/archive`, {}, `/admin/seasons/${old.id}`);
  assert.strictEqual((await h.db.one('SELECT season_id FROM rating_contests WHERE id = $1', [again.id])).season_id, next.id);
});

test('ratings add up across seasons on the player and team pages', async () => {
  const R = require('../src/lib/ratings');
  await h.createUser({ email: 'cum-admin@test.com', name: 'Cum Admin', role: 'admin' });
  const admin = await h.login(app, 'cum-admin@test.com');
  const raters = [];
  for (const k of [1, 2, 3]) raters.push(await h.createUser({ email: `cum-r${k}@test.com`, name: `Cum Rater ${k}`, role: 'rater' }));
  const [a, b] = [
    await h.db.one(`INSERT INTO seasons (name, start_date) VALUES ('Cum Fall', '2098-09-01') RETURNING id`),
    await h.db.one(`INSERT INTO seasons (name, start_date) VALUES ('Cum Winter', '2098-12-01') RETURNING id`),
  ];
  const player = await h.db.one(`INSERT INTO players (first_name, last_name) VALUES ('Cumu', 'Lative') RETURNING id`);
  const team = await h.db.one(`INSERT INTO teams (season_id, name, division) VALUES ($1, 'Cum Team', 'D2') RETURNING id`, [b.id]);
  for (const s of [a, b]) {
    const sp = await h.db.one(`INSERT INTO season_players (season_id, player_id) VALUES ($1, $2) RETURNING id`, [s.id, player.id]);
    if (s === b) await h.db.query('INSERT INTO team_rosters (season_player_id, team_id) VALUES ($1, $2)', [sp.id, team.id]);
  }
  const categories = await R.getCategories();
  const rate = async (seasonId, rater, grade) => {
    const p = R.parseRatingForm({ [S]: grade }, categories);
    await h.db.tx((c) => R.createRating(c, seasonId, player.id, rater.id, p.data, p.scores));
  };
  await rate(a.id, raters[0], 'D1:M'); // 5
  await rate(a.id, raters[1], 'D1:H'); // 6
  const view = async () => (await admin.get(`/players/${player.id}`)).text;
  await h.post(admin, '/season', { season_id: String(b.id) }, '/players');
  let page = await view();
  assert.match(page, /Rating <strong>5\.50<\/strong>/, 'carried from Cum Fall with no Winter ratings');
  assert.match(page, /carried over from Cum Fall \(2 ratings\)/);
  await rate(b.id, raters[2], 'C2:M'); // 8 → (5 + 6 + 8) / 3
  page = await view();
  assert.match(page, /Rating <strong>6\.33<\/strong>/);
  assert.match(page, /Still counted from earlier seasons/);
  await rate(b.id, raters[0], 'C2:M'); // rater 1 re-rates 8 → (8 + 6 + 8) / 3
  page = await view();
  assert.match(page, /Rating <strong>7\.33<\/strong>/);
  assert.match(page, /3 ratings incl\. earlier seasons/);
  assert.match((await admin.get(`/teams/${team.id}`)).text, /7\.33/);
  const summaries = await R.summariesForPlayers([{ id: player.id }], a.id);
  assert.strictEqual(summaries.get(player.id).avgOverall, 5.5, 'Fall keeps its own rating');
});

test('archived seasons are admin-only: everyone else always sees the current season', async () => {
  await h.createUser({ email: 'hide-admin@test.com', name: 'Hide Admin', role: 'admin' });
  const pl = await h.createUser({ email: 'hide-player@test.com', name: 'Hide Player', role: 'player' });
  const admin = await h.login(app, 'hide-admin@test.com');
  const player = await h.login(app, pl.email);
  const cur = await h.db.one('SELECT * FROM seasons WHERE is_current');
  const old = await h.db.one(`INSERT INTO seasons (name, start_date) VALUES ('Hidden Fall', '1999-09-01') RETURNING *`);
  const oldTeam = await h.db.one(`INSERT INTO teams (season_id, name, division) VALUES ($1, 'Hide Hawks', 'D2') RETURNING id`, [old.id]);
  const lonely = await h.db.one(`INSERT INTO teams (season_id, name, division) VALUES ($1, 'Gone Geese', 'D2') RETURNING id`, [old.id]);
  const curTeam = await h.db.one(`INSERT INTO teams (season_id, name, division) VALUES ($1, 'Hide Hawks', 'D2') RETURNING id`, [cur.id]);
  const p = await h.db.one(`INSERT INTO players (first_name, last_name) VALUES ('Hidy', 'Hawk') RETURNING id`);
  for (const [sid, tid] of [[old.id, oldTeam.id], [cur.id, curTeam.id]]) {
    const sp = await h.db.one('INSERT INTO season_players (season_id, player_id) VALUES ($1, $2) RETURNING id', [sid, p.id]);
    await h.db.query('INSERT INTO team_rosters (season_player_id, team_id) VALUES ($1, $2)', [sp.id, tid]);
  }
  // The player had picked the old season before it was archived
  await h.post(player, '/season', { season_id: String(old.id), return_to: '/players' });
  await h.post(admin, `/admin/seasons/${old.id}/archive`, {}, `/admin/seasons/${old.id}`);
  assert.ok((await h.db.one('SELECT archived_at FROM seasons WHERE id = $1', [old.id])).archived_at);
  const page = (await player.get('/players')).text;
  assert.match(page, new RegExp(`<option value="${cur.id}" selected`), 'back on the current season');
  assert.doesNotMatch(page.match(/<select id="season-select"[\s\S]*?<\/select>/)[0], new RegExp(`value="${old.id}"`));

  // Links into the archived season go to the current one
  let r = await player.get(`/teams/${oldTeam.id}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.headers.location, `/teams/${curTeam.id}`);
  r = await player.get(`/reports/teams?team=${oldTeam.id}`);
  assert.strictEqual(r.headers.location, `/reports/teams?team=${curTeam.id}`);
  assert.strictEqual((await player.get(`/teams/${lonely.id}`)).status, 404);
  assert.strictEqual((await player.get(`/analytics?season=${old.id}`)).headers.location, '/analytics');
  // Picking it is ignored; season history leaves it out
  await h.post(player, '/season', { season_id: String(old.id), return_to: '/players' });
  assert.match((await player.get('/players')).text, new RegExp(`<option value="${cur.id}" selected`));
  const show = (await player.get(`/players/${p.id}`)).text;
  assert.doesNotMatch(show.slice(show.indexOf('Season history')), /Hidden Fall/);

  // Admins still see and open it
  assert.match((await admin.get(`/players/${p.id}`)).text, /Hidden Fall/);
  r = await admin.get(`/teams/${oldTeam.id}`);
  assert.strictEqual(r.headers.location, `/teams/${oldTeam.id}`, 'admins follow the team into its season');
  assert.match((await admin.get(`/teams/${oldTeam.id}`)).text, /Hide Hawks/);
  await h.post(admin, '/season', { season_id: String(cur.id), return_to: '/players' });
});

test('captain marks: Make captain / assistant on the roster, with captain access by name and no email', async () => {
  await h.createUser({ email: 'mk-admin@test.com', name: 'Mk Admin', role: 'admin' });
  const admin = await h.login(app, 'mk-admin@test.com');
  for (const [f, l] of [['Carla', 'Capitano'], ['Andy', 'Assist'], ['Nate', 'Newcap'], ['Pete', 'Plain']]) {
    await h.post(admin, '/admin/players', { first_name: f, last_name: l, team: 'Mark Team', division: 'C2' }, '/admin/players/new');
  }
  const team = await h.db.one(`SELECT id, season_id FROM teams WHERE name = 'Mark Team'`);
  const id = async (l) => (await h.db.one('SELECT id FROM players WHERE last_name = $1', [l])).id;
  const [carla, andy, nate, pete] = [await id('Capitano'), await id('Assist'), await id('Newcap'), await id('Plain')];
  const acct = await h.createUser({ email: 'carla@test.com', name: 'Carla Capitano', role: 'player' });
  await h.createUser({ email: 'mk-rater@test.com', name: 'Mk Rater' });
  const rater = await h.login(app, 'mk-rater@test.com');
  const pl = await h.login(app, 'carla@test.com');

  // Raters see the buttons; players don't, and can't use them
  const page = (await rater.get(`/teams/${team.id}`)).text;
  assert.match(page, /value="C" title="Make Carla Capitano the team captain">Make captain/);
  assert.match(page, /Make assistant<span class="cap-long"> captain/);
  assert.doesNotMatch((await pl.get(`/teams/${team.id}`)).text, /Make assistant/);
  assert.strictEqual((await h.post(pl, `/teams/${team.id}/roster/${pete}/captain`, { mark: 'C' })).status, 403);

  // Make captain: marked C, and her account (found by name) gets captain access + an email
  const r = await h.post(rater, `/teams/${team.id}/roster/${carla}/captain`, { mark: 'C', back: `/teams/${team.id}` }, `/teams/${team.id}`);
  assert.strictEqual(r.headers.location, `/teams/${team.id}`);
  let u = await h.db.one('SELECT role, captain_team_id FROM users WHERE id = $1', [acct.id]);
  assert.deepStrictEqual([u.role, u.captain_team_id], ['captain', team.id]);
  assert.ok(h.mailer.outbox.some((m) => m.to === 'carla@test.com' && /captain of Mark Team/.test(m.subject)));
  const andyAcct = await h.createUser({ email: 'andy@test.com', name: 'Andy Assist', role: 'player' });
  await h.post(rater, `/teams/${team.id}/roster/${andy}/captain`, { mark: 'A' }, `/teams/${team.id}`);
  u = await h.db.one('SELECT role, captain_team_id FROM users WHERE id = $1', [andyAcct.id]);
  assert.deepStrictEqual([u.role, u.captain_team_id], ['captain', team.id], 'assistants get captain access too');
  const andyAgent = await h.login(app, 'andy@test.com');
  assert.strictEqual((await andyAgent.get(`/teams/${team.id}/roster/new`)).status, 200, 'and can manage the roster');
  const view = (await admin.get(`/teams/${team.id}`)).text;
  assert.match(view, /Capitano, Carla <span class="tag tag-captain" title="Captain">C<\/span>/);
  assert.match(view, /Assist, Andy <span class="tag tag-captain" title="Assistant captain">A<\/span>/);
  assert.match(view, /✓ Captain/);
  assert.match(view, /<dt>Captain <span class="tag tag-captain">C<\/span><\/dt><dd>Carla Capitano<\/dd>/);
  assert.match((await admin.get(`/reports/teams?team=${team.id}`)).text, /Carla Capitano<\/a> <span class="tag tag-captain" title="Captain">C</);

  // A new captain replaces the old one, who loses captain access. Nate has no account yet…
  await h.post(admin, `/teams/${team.id}/roster/${nate}/captain`, { mark: 'C' }, `/teams/${team.id}`);
  const marks = await h.db.many(`SELECT sp.player_id, tr.captain_role FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE tr.team_id = $1 AND tr.captain_role IS NOT NULL ORDER BY 1`, [team.id]);
  assert.deepStrictEqual(marks.map((m) => [m.player_id, m.captain_role]), [[andy, 'A'], [nate, 'C']].sort((a, b) => a[0] - b[0]));
  u = await h.db.one('SELECT role, captain_team_id FROM users WHERE id = $1', [acct.id]);
  assert.deepStrictEqual([u.role, u.captain_team_id], ['player', null]);
  // …so he gets captain access when his player account is approved
  const nateAcct = await h.createUser({ email: 'nate@test.com', name: 'Nate Newcap', role: 'player', status: 'pending' });
  await h.post(admin, `/admin/users/${nateAcct.id}/approve-player`, {}, '/admin/users');
  u = await h.db.one('SELECT status, role, captain_team_id FROM users WHERE id = $1', [nateAcct.id]);
  assert.deepStrictEqual([u.status, u.role, u.captain_team_id], ['approved', 'captain', team.id]);

  // Clicking ✓ clears the mark (and the account's access)
  await h.post(admin, `/teams/${team.id}/roster/${nate}/captain`, { mark: '' }, `/teams/${team.id}`);
  assert.strictEqual((await h.db.one('SELECT role FROM users WHERE id = $1', [nateAcct.id])).role, 'player');
  assert.strictEqual((await h.db.one(`SELECT count(*)::int AS n FROM team_rosters WHERE team_id = $1 AND captain_role = 'C'`, [team.id])).n, 0);
  // Switching A → C keeps access; clearing the mark ends it
  await h.post(admin, `/teams/${team.id}/roster/${andy}/captain`, { mark: 'C' }, `/teams/${team.id}`);
  assert.strictEqual((await h.db.one('SELECT role FROM users WHERE id = $1', [andyAcct.id])).role, 'captain');
  await h.post(admin, `/teams/${team.id}/roster/${andy}/captain`, { mark: '' }, `/teams/${team.id}`);
  assert.strictEqual((await h.db.one('SELECT role FROM users WHERE id = $1', [andyAcct.id])).role, 'player');
});
