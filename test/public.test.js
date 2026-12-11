'use strict';

// Public (signed-out) pages: name search, a player's teams/numbers/rating only, How it works, and the
// Appeal rating form (with an optional reevaluation request).
const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

let app;
let admin;
let OVERALL;
const ids = {};

test.before(async () => {
  await h.resetDb();
  app = h.createApp();
  OVERALL = (await h.db.one(`SELECT id FROM categories WHERE key = 'overall'`)).id;
  await h.createUser({ email: 'pub-admin@test.com', name: 'Pub Admin', role: 'admin' });
  admin = await h.login(app, 'pub-admin@test.com');
  const add = (first, last, team, jersey, extra = {}) =>
    h.post(admin, '/admin/players', { first_name: first, last_name: last, team, division: 'C1', jersey_number: jersey, birth_date: '1980-02-02', email: `${first}@private.test`, notes: 'secret admin note', ...extra }, '/admin/players/new');
  await add('Wayne', 'Gretzky', 'Oilers', '99');
  await add('Mario', 'Lemieux', 'Penguins', '66');
  await add('Hidden', 'Inactive', 'Penguins', '1');
  await add('Under_Score', 'Percent%Name', 'Penguins', '5');
  for (const p of await h.db.many('SELECT id, last_name FROM players')) ids[p.last_name] = p.id;
  await h.db.query('UPDATE players SET active = false WHERE id = $1', [ids.Inactive]);
  // Wayne on a second team as a sub
  const pg = await admin.get(`/admin/players/${ids.Gretzky}/edit`);
  const spot = (await h.db.one(`SELECT tr.id FROM team_rosters tr JOIN season_players sp ON sp.id = tr.season_player_id WHERE sp.player_id = $1`, [ids.Gretzky])).id;
  await admin.post(`/admin/players/${ids.Gretzky}`).type('form').send({
    _csrf: h.csrfFrom(pg.text), first_name: 'Wayne', last_name: 'Gretzky', active: 'on', on_roster: 'on', membership_ids: String(spot), [`m_${spot}_jersey`]: '99',
    team: 'Penguins', jersey_number: '19', is_sub: 'on', birth_date: '1980-02-02',
  });
  await h.post(admin, `/players/${ids.Gretzky}/rate`, { [`score_${OVERALL}`]: 'B1/A2:M', evidence: 'PRIVATE COMMENT from a rater' });
  // A rater-added placeholder is not public
  const team = await h.db.one(`SELECT id FROM teams WHERE name = 'Penguins'`);
  await h.post(admin, `/teams/${team.id}/add-player`, { number: '77', note: 'unknown guy' }, `/teams/${team.id}/add-player`);
});

test.after(async () => {
  await h.db.pool.end();
});

const anon = () => h.request.agent(app);

test('landing page: name search without signing in, and no session is started', async () => {
  const res = await h.request(app).get('/');
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /name="q"/);
  assert.match(res.text, /href="\/login"[^>]*>Sign in/);
  assert.ok(!res.headers['set-cookie'], 'browsing publicly does not create a session');
  const signedIn = await admin.get('/');
  assert.strictEqual(signedIn.headers.location, '/players', 'signed-in users go to the full app');
});

test('search shows only name, teams, jersey numbers and rating', async () => {
  const res = await h.request(app).get('/?q=gretz');
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /Gretzky, Wayne/);
  assert.match(res.text, /name="q" type="search" value=""/, 'search box is cleared after each search');
  assert.match(res.text, /Results for “gretz”/);
  assert.match(res.text, /Oilers #99 · Penguins #19 \(sub\)/);
  assert.match(res.text, /level-ba">B1\/A2<\/span>\s*<strong>14\.00<\/strong>/);
  for (const leak of [/PRIVATE COMMENT/, /secret admin note/, /private\.test/, /1980/, /Age \d/, /\b1 rating\b|ratings?\)/i, /Rater/, /Low|Medium|High|0–15/, /Ice Dogs/]) {
    assert.doesNotMatch(res.text, leak);
  }
  // Last-name-first and partial matches work; unrated players say so
  assert.match((await h.request(app).get('/?q=lemieux, mar')).text, /Lemieux, Mario[\s\S]*Not rated yet/);
  // Inactive players and rater-added placeholders are not listed
  assert.doesNotMatch((await h.request(app).get('/?q=inactive')).text, /Inactive, Hidden/);
  assert.doesNotMatch((await h.request(app).get('/?q=unlisted')).text, /Unlisted/);
});

test('search text is never SQL: injection attempts and wildcards are treated as literal text', async () => {
  for (const q of ["' OR 1=1 --", "x'; DROP TABLE players; --", "%", "_", "%%", "\\", "' UNION SELECT email, password_hash FROM users --", "\u0000"]) {
    const res = await h.request(app).get('/').query({ q });
    assert.strictEqual(res.status, 200, `q=${JSON.stringify(q)}`);
    assert.doesNotMatch(res.text, /Gretzky|Lemieux/, `q=${JSON.stringify(q)} must not match everyone`);
    assert.doesNotMatch(res.text, /\$2[aby]\$|pub-admin@test\.com/, 'no data from other tables');
  }
  assert.ok(await h.db.one('SELECT count(*) FROM players'), 'players table still there');
  // A literal % or _ in a real name is still findable
  assert.match((await h.request(app).get('/').query({ q: 'percent%' })).text, /Percent%Name, Under_Score/);
  assert.match((await h.request(app).get('/').query({ q: 'under_s' })).text, /Percent%Name, Under_Score/);
  // Search text is HTML-escaped when echoed back
  const xss = await h.request(app).get('/').query({ q: '<script>alert(1)</script>' });
  assert.doesNotMatch(xss.text, /<script>alert\(1\)<\/script>/);
  assert.match(xss.text, /&lt;script&gt;/);
  // Over-long input is cut short, not passed through
  assert.strictEqual((await h.request(app).get('/').query({ q: 'a'.repeat(5000) })).status, 200);
});

test('public player page: teams, numbers, rating and an Appeal rating button only', async () => {
  const res = await h.request(app).get(`/player/${ids.Gretzky}`);
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /Wayne Gretzky/);
  assert.match(res.text, /Oilers #99/);
  assert.match(res.text, /href="\/player\/\d+\/appeal">Appeal rating/);
  assert.match(res.text, /href="\/how-it-works"/);
  // Old Contest links redirect
  const old = await h.request(app).get(`/player/${ids.Gretzky}/contest`);
  assert.deepStrictEqual([old.status, old.headers.location], [301, `/player/${ids.Gretzky}/appeal`]);
  assert.doesNotMatch(res.text, /PRIVATE COMMENT|secret admin note|private\.test|1980|Submitted ratings|Season history/);
  assert.ok(!res.headers['set-cookie']);
  for (const bad of [`/player/${ids.Inactive}`, '/player/999999', "/player/1%20OR%201=1", '/player/abc']) {
    assert.strictEqual((await h.request(app).get(bad)).status, 404, bad);
  }
  // The signed-in app is still private
  assert.strictEqual((await h.request(app).get(`/players/${ids.Gretzky}`)).headers.location, '/login');
});

test('appeal form: CSRF, validation, header/HTML injection, honeypot, then the admins are emailed', async () => {
  const visitor = anon();
  const url = `/player/${ids.Gretzky}/appeal`;
  const form = await visitor.get(url);
  assert.strictEqual(form.status, 200);
  const csrf = h.csrfFrom(form.text);
  const send = (data) => visitor.post(url).type('form').send({ _csrf: csrf, ...data });
  const good = { name: 'Pat Parent', email: 'pat@example.com', relationship: 'I am this player', requested_level: 'C1/B2', message: "I've moved down a league and haven't played in two years." };
  const count = async () => (await h.db.one('SELECT count(*)::int AS n FROM rating_contests')).n;

  // No CSRF token
  assert.strictEqual((await h.request(app).post(url).type('form').send(good)).status, 403);
  // Missing fields
  const empty = await send({ name: '', email: '', message: 'short' });
  assert.strictEqual(empty.status, 422);
  assert.match(empty.text, /Enter your name[\s\S]*valid email[\s\S]*Choose the rating you think[\s\S]*at least 20 characters/);
  assert.match(form.text, /name="requested_level"[\s\S]*<option value="C2"/);
  // Only real levels are accepted
  assert.match((await send({ ...good, requested_level: "A' OR 1=1" })).text, /Choose the rating you think/);
  // Email header injection
  const hdr = await send({ ...good, email: 'pat@example.com\r\nBcc: victim@example.com' });
  assert.strictEqual(hdr.status, 422);
  assert.strictEqual((await send({ ...good, email: 'Pat <pat@example.com>, other@example.com' })).status, 422);
  // Script / HTML injection
  const xss = await send({ ...good, name: '<script>alert(1)</script>' });
  assert.strictEqual(xss.status, 422);
  assert.doesNotMatch(xss.text, /<script>alert\(1\)<\/script>/, 'echoed values are escaped');
  assert.strictEqual((await send({ ...good, message: 'Click <a href="javascript:alert(1)">here</a> please now ok' })).status, 422);
  // Honeypot: looks like success, stores nothing
  const bot = await send({ ...good, website: 'http://spam.example' });
  assert.strictEqual(bot.status, 302);
  assert.strictEqual(await count(), 0);

  const before = h.mailer.outbox.length;
  const ok = await send({ ...good, message: "Robert'); DROP TABLE ratings;-- <b>bold</b> & \"quotes\" — I play D now." });
  assert.strictEqual(ok.status, 302);
  assert.strictEqual(ok.headers.location, `/player/${ids.Gretzky}`);
  assert.match((await visitor.get(ok.headers.location)).text, /appeal was sent to the GURHA rating committee/);
  const row = await h.db.one('SELECT * FROM rating_contests');
  assert.deepStrictEqual([row.player_id, row.name, row.email, row.relationship, row.requested_level, row.status], [ids.Gretzky, 'Pat Parent', 'pat@example.com', 'I am this player', 'C1/B2', 'open']);
  assert.match(row.message, /DROP TABLE ratings;-- <b>bold<\/b>/, 'stored as plain text');
  assert.ok(await h.db.one('SELECT count(*) FROM ratings'), 'ratings table untouched');

  const mail = h.mailer.outbox.slice(before).find((m) => /^Rating appeal: Wayne Gretzky/.test(m.subject));
  assert.ok(mail, 'admin alerted');
  assert.strictEqual(mail.to, 'pub-admin@test.com');
  assert.strictEqual(mail.replyTo, 'pat@example.com');
  assert.match(mail.html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(mail.text, /Current rating: B1\/A2\. Thinks it should be: C1\/B2\./);
  assert.doesNotMatch(mail.html, /<b>bold<\/b>/);

  // Admin reviews it: content escaped, then resolved
  assert.strictEqual((await admin.get('/admin/contests')).headers.location, '/reviews/appeals');
  assert.strictEqual((await admin.get('/admin/appeals')).headers.location, '/reviews/appeals');
  const page = await admin.get('/reviews/appeals');
  assert.match(page.text, /Wayne Gretzky/);
  assert.match(page.text, /Thinks the rating should be <span class="level level-cb">C1\/B2/);
  assert.match(page.text, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.doesNotMatch(page.text, /<b>bold<\/b>/);
  await h.post(admin, `/reviews/appeals/${row.id}`, { action: 'resolve', admin_note: 'Rating stays; reviewed game footage.' }, '/reviews/appeals');
  const done = await h.db.one('SELECT status, admin_note FROM rating_contests WHERE id = $1', [row.id]);
  assert.deepStrictEqual([done.status, done.admin_note], ['resolved', 'Rating stays; reviewed game footage.']);
  assert.match((await admin.get('/admin')).text, /Open appeals/);
  // Raters can see and resolve appeals; viewers can't
  await h.createUser({ email: 'pub-rater@test.com', name: 'Pub Rater' });
  const rater = await h.login(app, 'pub-rater@test.com');
  assert.strictEqual((await rater.get('/reviews/appeals?show=all')).status, 200);
  assert.match((await rater.get('/players')).text, /href="\/reviews"[^>]*>Reviews/);
  await h.post(rater, `/reviews/appeals/${row.id}`, { action: 'reopen' }, '/reviews/appeals');
  assert.strictEqual((await h.db.one('SELECT status FROM rating_contests WHERE id = $1', [row.id])).status, 'open');
  await h.post(rater, `/reviews/appeals/${row.id}`, { action: 'resolve', admin_note: 'Rater checked it' }, '/reviews/appeals');
  const byRater = await h.db.one('SELECT c.status, u.email FROM rating_contests c JOIN users u ON u.id = c.resolved_by WHERE c.id = $1', [row.id]);
  assert.deepStrictEqual([byRater.status, byRater.email], ['resolved', 'pub-rater@test.com']);
  await h.createUser({ email: 'pub-viewer@test.com', name: 'Pub Viewer', role: 'player' });
  const viewer = await h.login(app, 'pub-viewer@test.com');
  assert.strictEqual((await viewer.get('/reviews/appeals')).status, 403);
  assert.strictEqual((await h.post(viewer, `/reviews/appeals/${row.id}`, { action: 'reopen' })).status, 403);
  assert.doesNotMatch((await viewer.get('/players')).text, /href="\/reviews"/);
});

test('cleanText strips control and invisible characters; LIKE text is escaped', () => {
  const { cleanText, likeLiteral } = require('../src/routes/public');
  assert.strictEqual(cleanText('  Pat\u0000\r\nParent‮ ', 100), 'Pat Parent');
  assert.strictEqual(cleanText('line1\r\n\r\n\r\n\r\nline2\u0007', 100, { multiline: true }), 'line1\n\nline2');
  assert.strictEqual(likeLiteral('50%_off\\'), '50\\%\\_off\\\\');
});

test('appeal with a reevaluation request needs a valid upcoming game date/time in league time', async () => {
  const visitor = anon();
  const url = `/player/${ids.Lemieux}/appeal`;
  const form = await visitor.get(url);
  assert.match(form.text, /name="reevaluation"/);
  assert.match(form.text, /type="datetime-local" name="next_game"/);
  const csrf = h.csrfFrom(form.text);
  const base = { name: 'Mario', email: 'mario@example.com', relationship: 'I am this player', requested_level: 'C1/B2', message: 'My last two seasons were a big step up from this.' };
  const send = (data) => visitor.post(url).type('form').send({ _csrf: csrf, ...base, ...data });
  const fmt = (d) => d.toISOString().slice(0, 16); // close enough to league time for future/past checks

  assert.match((await send({ reevaluation: 'on', next_game: '' })).text, /Enter the date and time of your next game/);
  assert.match((await send({ reevaluation: 'on', next_game: '2026-02-30T19:00' })).text, /Enter the date and time of your next game/);
  assert.match((await send({ reevaluation: 'on', next_game: "2027-01-01T19:00' OR 1=1" })).text, /Enter the date and time of your next game/);
  assert.match((await send({ reevaluation: 'on', next_game: fmt(new Date(Date.now() - 3 * 86400000)) })).text, /is in the past/);
  assert.match((await send({ reevaluation: 'on', next_game: fmt(new Date(Date.now() + 400 * 86400000)) })).text, /within the next year/);

  const before = h.mailer.outbox.length;
  const game = new Date(Date.now() + 5 * 86400000);
  const local = `${game.toISOString().slice(0, 10)}T19:30`;
  const ok = await send({ reevaluation: 'on', next_game: local });
  assert.strictEqual(ok.status, 302);
  const row = await h.db.one('SELECT * FROM rating_contests WHERE player_id = $1 ORDER BY id DESC LIMIT 1', [ids.Lemieux]);
  assert.strictEqual(row.reevaluation, true);
  assert.strictEqual(row.next_game_at.toLocaleString('en-US', { timeZone: require('../src/config').timeZone, hour: 'numeric', minute: '2-digit' }), '7:30 PM', 'stored as league time');
  assert.match((await visitor.get(ok.headers.location)).text, /appeal and reevaluation request were sent/);
  const mail = h.mailer.outbox.slice(before).find((m) => /reevaluation request: Mario Lemieux/.test(m.subject));
  assert.match(mail.text, /Reevaluation requested at their next game: .*7:30 PM/);

  // Without the checkbox, a stray date is ignored
  await send({ next_game: 'garbage' });
  const plain = await h.db.one('SELECT reevaluation, next_game_at FROM rating_contests WHERE player_id = $1 ORDER BY id DESC LIMIT 1', [ids.Lemieux]);
  assert.deepStrictEqual([plain.reevaluation, plain.next_game_at], [false, null]);

  // Admins can list reevaluation requests by game time
  const list = await admin.get('/reviews/appeals?show=reevaluations');
  assert.match(list.text, /Reevaluations \(1\)/);
  assert.match(list.text, /Reevaluation requested<\/strong> · next game <strong>[^<]*7:30 PM/);
  assert.doesNotMatch(list.text, /Wayne Gretzky/);
});

test('How it works: committee, point in time, the scale, points to levels, and the new level names', async () => {
  const res = await h.request(app).get('/how-it-works');
  assert.strictEqual(res.status, 200);
  assert.ok(!res.headers['set-cookie'], 'public, no session');
  assert.match(res.text, /small committee/);
  assert.match(res.text, /point in time/);
  // Scale: every level with its Low / Medium / High points
  assert.match(res.text, />D2<\/span>[\s\S]*?<td class="num">1<\/td><td class="num">2<\/td><td class="num">3<\/td>/);
  assert.match(res.text, />C2<\/span>[\s\S]*?<td class="num">7<\/td><td class="num">8<\/td><td class="num">9<\/td>/);
  assert.match(res.text, /A<\/span>[\s\S]*?20 points/);
  // Points → levels, with standard rounding
  assert.match(res.text, /rounded to the nearest whole point/);
  assert.match(res.text, /<td>3\.5 to under 6\.5<\/td>\s*<td>4–6<\/td>\s*<td><span class="level[^"]*">D1</);
  assert.match(res.text, /<td>17\.5 and up<\/td>\s*<td>18–20<\/td>/);
  // Renamed levels
  for (const [from, to] of [['D3', 'D2'], ['D2', 'D1'], ['D1/C2', 'C2']]) {
    assert.match(res.text, new RegExp(`<td>${from.replace('/', '\\/')}</td><td aria-hidden="true">→</td><td><span class="level[^"]*">${to.replace('/', '\\/')}<`));
  }
  assert.match(res.text, /C1\/B2<\/td><td aria-hidden="true">→<\/td><td><span class="level[^"]*">C1\/B2<\/span>\s*<span class="small muted">unchanged/);
  // Linked from the header for everyone
  assert.match((await h.request(app).get('/')).text, /href="\/how-it-works"/);
  assert.match((await admin.get('/players')).text, /href="\/how-it-works"/);
});

test('admins reply to an appeal by email from the site; replies are kept on the appeal', async () => {
  const visitor = anon();
  const url = `/player/${ids.Gretzky}/appeal`;
  const form = await visitor.get(url);
  await visitor.post(url).type('form').send({
    _csrf: h.csrfFrom(form.text), name: 'Rhonda Reply', email: 'rhonda@example.com', requested_level: 'C2', message: 'Please look again at my game, I play mostly defense now.',
  });
  const appeal = await h.db.one(`SELECT id FROM rating_contests WHERE email = 'rhonda@example.com'`);
  const page = await admin.get('/reviews/appeals');
  assert.match(page.text, new RegExp(`id="appeal-${appeal.id}"[\\s\\S]*?Reply by email[\\s\\S]*?action="/reviews/appeals/${appeal.id}/reply"`));

  // Empty message is refused
  await h.post(admin, `/reviews/appeals/${appeal.id}/reply`, { subject: 'x', body: ' ' }, '/reviews/appeals');
  assert.strictEqual((await h.db.one('SELECT count(*)::int AS n FROM appeal_replies')).n, 0);

  const before = h.mailer.outbox.length;
  const sent = await h.post(admin, `/reviews/appeals/${appeal.id}/reply`, {
    subject: 'Your appeal\r\nBcc: victim@example.com', body: 'Hi Rhonda,\nWe will watch your <b>next</b> game & update you.', sign: 'on', resolve: 'on', return_show: 'open',
  }, '/reviews/appeals');
  assert.strictEqual(sent.headers.location, `/reviews/appeals#appeal-${appeal.id}`);
  const mail = h.mailer.outbox.slice(before).find((m) => m.to === 'rhonda@example.com');
  assert.ok(mail, 'email sent to the appellant');
  assert.strictEqual(mail.subject, 'Your appeal Bcc: victim@example.com', 'no header injection through the subject');
  assert.strictEqual(mail.replyTo, 'pub-admin@test.com', 'their reply comes back to the admin');
  assert.match(mail.text, /We will watch your <b>next<\/b> game & update you\.\n\nPub Admin\nGURHA rating committee/);
  assert.match(mail.text, /> Please look again at my game/);
  assert.match(mail.html, /We will watch your &lt;b&gt;next&lt;\/b&gt; game &amp; update you\./);

  const reply = await h.db.one('SELECT * FROM appeal_replies WHERE appeal_id = $1', [appeal.id]);
  assert.deepStrictEqual([reply.status, reply.to_address], ['sent', 'rhonda@example.com']);
  assert.strictEqual((await h.db.one('SELECT status FROM rating_contests WHERE id = $1', [appeal.id])).status, 'resolved');
  const all = await admin.get('/reviews/appeals?show=all');
  assert.match(all.text, /Emails sent \(1\)[\s\S]*Pub Admin → rhonda@example\.com[\s\S]*&lt;b&gt;next&lt;\/b&gt;/);
  assert.ok(await h.db.one(`SELECT id FROM audit_log WHERE action = 'appeal_reply_sent' AND details->>'to' = 'rhonda@example.com'`));

  // Unsigned
  await h.post(admin, `/reviews/appeals/${appeal.id}/reply`, { subject: 'Follow-up', body: 'One more thing.' }, '/reviews/appeals?show=all');
  const second = h.mailer.outbox[h.mailer.outbox.length - 1];
  assert.doesNotMatch(second.text, /Pub Admin/);

  // Raters can reply too (their reply-to is their own address); viewers can't
  const rater = await h.login(app, 'pub-rater@test.com');
  const before2 = h.mailer.outbox.length;
  await h.post(rater, `/reviews/appeals/${appeal.id}/reply`, { subject: 'From a rater', body: 'Committee here, following up.', sign: 'on' }, '/reviews/appeals?show=all');
  const raterMail = h.mailer.outbox.slice(before2).find((m) => m.to === 'rhonda@example.com');
  assert.strictEqual(raterMail.replyTo, 'pub-rater@test.com');
  const viewer = await h.login(app, 'pub-viewer@test.com');
  assert.strictEqual((await h.post(viewer, `/reviews/appeals/${appeal.id}/reply`, { body: 'hi there' })).status, 403);
});

test('signed-in player pages have the same Appeal rating option, prefilled with the user', async () => {
  const page = await admin.get(`/players/${ids.Gretzky}`);
  assert.match(page.text, new RegExp(`href="/player/${ids.Gretzky}/appeal">Appeal rating`));
  // Not offered for inactive players or rater-added placeholders
  assert.doesNotMatch((await admin.get(`/players/${ids.Inactive}`)).text, /Appeal rating/);
  const unlisted = await h.db.one('SELECT id FROM players WHERE added_by IS NOT NULL LIMIT 1');
  assert.doesNotMatch((await admin.get(`/players/${unlisted.id}`)).text, /Appeal rating/);

  const form = await admin.get(`/player/${ids.Gretzky}/appeal`);
  assert.match(form.text, /name="name"[^>]*value="Pub Admin"/);
  assert.match(form.text, /name="email"[^>]*value="pub-admin@test\.com"/);
  assert.match(form.text, new RegExp(`class="crumbs"><a href="/players/${ids.Gretzky}"`));

  const sent = await admin.post(`/player/${ids.Gretzky}/appeal`).type('form').send({
    _csrf: h.csrfFrom(form.text), name: 'Pub Admin', email: 'pub-admin@test.com', relationship: 'Other', requested_level: 'B1/A2', message: 'Logged-in appeal from the full player page, please review.',
  });
  assert.strictEqual(sent.headers.location, `/players/${ids.Gretzky}`, 'back to the signed-in player page');
  assert.ok(await h.db.one(`SELECT id FROM rating_contests WHERE message LIKE 'Logged-in appeal%'`));
  assert.match((await admin.get(sent.headers.location)).text, /appeal was sent/);
});

test('anyone can request a new rating, for a listed player or one who is not listed', async () => {
  // Listed player, signed out
  const visitor = anon();
  const page = await visitor.get(`/player/${ids.Lemieux}`);
  assert.match(page.text, new RegExp(`href="/request-rating\\?player=${ids.Lemieux}"`));
  const form = await visitor.get(`/request-rating?player=${ids.Lemieux}`);
  assert.match(form.text, /Lemieux/);
  const csrf = h.csrfFrom(form.text);
  const before = h.mailer.outbox.length;
  const game = `${new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)}T18:00`;
  const ok = await visitor.post('/request-rating').type('form').send({ _csrf: csrf, player_id: String(ids.Lemieux), name: 'Mo Mom', email: 'mo@example.com', next_game: game, message: 'Never been rated.' });
  assert.strictEqual(ok.headers.location, `/player/${ids.Lemieux}`);
  const row = await h.db.one(`SELECT * FROM rating_requests WHERE email = 'mo@example.com'`);
  assert.deepStrictEqual([row.player_id, row.status, row.message], [ids.Lemieux, 'open', 'Never been rated.']);
  assert.ok(row.next_game_at);
  const mail = h.mailer.outbox.slice(before).find((m) => /^Rating request: Mario Lemieux/.test(m.subject));
  assert.strictEqual(mail.replyTo, 'mo@example.com');

  // Not listed: from a search with no results
  const none = await h.request(app).get('/?q=zzyzx');
  assert.match(none.text, /href="\/request-rating\?name=zzyzx"/);
  const f2 = await visitor.get('/request-rating?name=Zed%20Zyzx');
  assert.match(f2.text, /name="player_name"[^>]*value="Zed Zyzx"/);
  const bad = await visitor.post('/request-rating').type('form').send({ _csrf: csrf, player_name: '', name: 'A', email: 'nope' });
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /Enter the player(&#39;|')s name[\s\S]*Enter your name[\s\S]*valid email/);
  const xss = await visitor.post('/request-rating').type('form').send({ _csrf: csrf, player_name: '<script>alert(1)</script>', name: 'Al Ace', email: 'al@example.com' });
  assert.strictEqual(xss.status, 422);
  const okNew = await visitor.post('/request-rating').type('form').send({ _csrf: csrf, player_name: 'Zed Zyzx', team_text: 'Pond Hockey', jersey: '#44', name: 'Al Ace', email: 'al@example.com' });
  assert.strictEqual(okNew.headers.location, '/');
  const z = await h.db.one(`SELECT * FROM rating_requests WHERE player_name = 'Zed Zyzx'`);
  assert.deepStrictEqual([z.player_id, z.team_text, z.jersey], [null, 'Pond Hockey', '44']);
  // Honeypot
  await visitor.post('/request-rating').type('form').send({ _csrf: csrf, player_name: 'Bot Bot', name: 'Bot', email: 'b@example.com', website: 'x' });
  assert.strictEqual(await h.db.one(`SELECT id FROM rating_requests WHERE player_name = 'Bot Bot'`), null);

  // Raters see and resolve requests; players can't
  const rater = await h.login(app, 'pub-rater@test.com');
  const list = await rater.get('/reviews/requests');
  assert.match(list.text, /Rating requests \(2\)/);
  assert.match(list.text, /Zed Zyzx <span class="tag tag-pending">not listed/);
  assert.match(list.text, /Pond Hockey #44/);
  await h.post(rater, `/reviews/requests/${z.id}`, { action: 'resolve', admin_note: 'Added and rated' }, '/reviews/requests');
  assert.strictEqual((await h.db.one('SELECT status FROM rating_requests WHERE id = $1', [z.id])).status, 'resolved');
  const viewer = await h.login(app, 'pub-viewer@test.com');
  assert.strictEqual((await viewer.get('/reviews/requests')).status, 403);
});

test('players suggest a rating; a rater approves it into the ratings or rejects it', async () => {
  await h.createUser({ email: 'sug-player@test.com', name: 'Sue Suggest', role: 'player' });
  const player = await h.login(app, 'sug-player@test.com');
  const page = (await player.get(`/players/${ids.Lemieux}`)).text;
  assert.match(page, new RegExp(`href="/players/${ids.Lemieux}/suggest">Suggest a rating`));
  const form = await player.get(`/players/${ids.Lemieux}/suggest`);
  assert.match(form.text, /grade-scale/);
  const S = `score_${(await h.db.one(`SELECT id FROM categories WHERE key = 'overall'`)).id}`;
  // A reason is required; a made-up level is refused
  assert.strictEqual((await h.post(player, `/players/${ids.Lemieux}/suggest`, { [S]: 'C2:H', evidence: 'short' }, `/players/${ids.Lemieux}/suggest`)).status, 422);
  assert.strictEqual((await h.post(player, `/players/${ids.Lemieux}/suggest`, { [S]: 'Z9:H', evidence: 'A long enough reason here' }, `/players/${ids.Lemieux}/suggest`)).status, 422);
  const sent = await h.post(player, `/players/${ids.Lemieux}/suggest`, { [S]: 'C2:H', evidence: 'Strong skater, good hands in every game I saw.' }, `/players/${ids.Lemieux}/suggest`);
  assert.strictEqual(sent.headers.location, `/players/${ids.Lemieux}`);
  assert.match((await player.get(sent.headers.location)).text, /Your suggestion \(C2 High\) is waiting for approval/);
  // One pending suggestion per player
  assert.strictEqual((await player.get(`/players/${ids.Lemieux}/suggest`)).headers.location, `/players/${ids.Lemieux}`);
  // Raters and admins rate directly instead
  const rater = await h.login(app, 'pub-rater@test.com');
  assert.strictEqual((await rater.get(`/players/${ids.Lemieux}/suggest`)).status, 403);
  assert.strictEqual((await player.get('/reviews/suggestions')).status, 403);

  // Not counted until approved
  const countRatings = async () => (await h.db.one('SELECT count(*)::int AS n FROM ratings WHERE player_id = $1', [ids.Lemieux])).n;
  const before = await countRatings();
  const sug = await h.db.one(`SELECT * FROM rating_suggestions WHERE player_id = $1 AND status = 'pending'`, [ids.Lemieux]);
  assert.deepStrictEqual([sug.grade, Number(sug.score)], ['C2:H', 9]);
  const list = await rater.get('/reviews/suggestions');
  assert.match(list.text, /Suggestions \(1\)/);
  assert.match(list.text, /Suggests <span class="level[^"]*">C2<\/span>\s*High · 9\.00 points/);

  await h.post(rater, `/reviews/suggestions/${sug.id}`, { action: 'approve', note: 'Matches what we saw' }, '/reviews/suggestions');
  assert.strictEqual(await countRatings(), before + 1);
  const r = await h.db.one(`SELECT r.source, r.rater_id, r.evidence, rs.grade FROM ratings r JOIN rating_scores rs ON rs.rating_id = r.id WHERE r.player_id = $1 AND r.source = 'suggestion'`, [ids.Lemieux]);
  assert.deepStrictEqual([r.source, r.rater_id, r.grade], ['suggestion', sug.user_id, 'C2:H']);
  assert.match((await rater.get(`/players/${ids.Lemieux}`)).text, /<span class="tag"[^>]*>suggested<\/span>/);
  assert.match((await player.get(`/players/${ids.Lemieux}`)).text, /was approved and counts in the average/);
  // Already decided
  await h.post(rater, `/reviews/suggestions/${sug.id}`, { action: 'reject' }, '/reviews/suggestions');
  assert.strictEqual((await h.db.one('SELECT status FROM rating_suggestions WHERE id = $1', [sug.id])).status, 'approved');

  // A second player's suggestion gets rejected and isn't counted
  await h.createUser({ email: 'sug2@test.com', name: 'Sam Second', role: 'player' });
  const p2 = await h.login(app, 'sug2@test.com');
  await h.post(p2, `/players/${ids.Lemieux}/suggest`, { [S]: 'A', evidence: 'Best player in the league for sure.' }, `/players/${ids.Lemieux}/suggest`);
  const sug2 = await h.db.one(`SELECT id FROM rating_suggestions WHERE player_id = $1 AND status = 'pending'`, [ids.Lemieux]);
  await h.post(rater, `/reviews/suggestions/${sug2.id}`, { action: 'reject', note: 'Not what we saw' }, '/reviews/suggestions');
  assert.strictEqual(await countRatings(), before + 1);
  assert.match((await p2.get(`/players/${ids.Lemieux}`)).text, /was not approved/);
});
