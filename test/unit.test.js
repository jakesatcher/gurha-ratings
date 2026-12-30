'use strict';

const test = require('node:test');
const assert = require('node:assert');
const totp = require('../src/lib/totp');
const { levelForScore, roundHalfUp, gradeForPoints, normalizeLevel, LEVELS, GRADES } = require('../src/lib/levels');
const { weightedOverall, summarize, parseRatingForm } = require('../src/lib/ratings');
const { normalizePlayer, parseUpload } = require('../src/lib/players');
const { extractPlayers } = require('../src/lib/sportsengine');

test('TOTP matches RFC 6238 test vector and verifies with drift', () => {
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  assert.strictEqual(totp.generate(secret, 59000), '287082');
  assert.strictEqual(totp.generate(secret, 1111111109000), '081804');
  const now = Date.now();
  assert.ok(totp.verify(secret, totp.generate(secret, now - 30000), now));
  assert.ok(!totp.verify(secret, totp.generate(secret, now - 120000), now));
  assert.ok(!totp.verify(secret, 'abcdef', now));
});

test('levels: Low/Mid/High grades carry the agreed points and scores map back to levels', () => {
  assert.deepStrictEqual(LEVELS, ['BEG', 'D2', 'D1', 'C2', 'C1/B2', 'B1/A2', 'A']);
  assert.deepStrictEqual(GRADES.map((g) => [g.key, g.points]), [
    ['BEG', 0], ['D2:L', 1], ['D2:M', 2], ['D2:H', 3], ['D1:L', 4], ['D1:M', 5], ['D1:H', 6],
    ['C2:L', 7], ['C2:M', 8], ['C2:H', 9], ['C1/B2:L', 10], ['C1/B2:M', 11], ['C1/B2:H', 12],
    ['B1/A2:L', 13], ['B1/A2:M', 14], ['B1/A2:H', 15], ['A', 20],
  ]);
  assert.strictEqual(levelForScore(0), 'BEG');
  assert.strictEqual(levelForScore(0.49), 'BEG');
  assert.strictEqual(levelForScore(7.8), 'C2');
  assert.strictEqual(levelForScore(17.4), 'B1/A2');
  assert.strictEqual(levelForScore(20), 'A');
  // Standard rounding at every boundary: x.4 stays, x.5 rounds up
  for (const [lo, hi, below, above] of [[0.4, 0.5, 'BEG', 'D2'], [3.4, 3.5, 'D2', 'D1'], [6.4, 6.5, 'D1', 'C2'], [9.4, 9.5, 'C2', 'C1/B2'], [12.4, 12.5, 'C1/B2', 'B1/A2'], [17.4, 17.5, 'B1/A2', 'A']]) {
    assert.strictEqual(levelForScore(lo), below, `${lo}`);
    assert.strictEqual(levelForScore(hi), above, `${hi}`);
  }
  // Floating-point error doesn't push an exact half down
  assert.strictEqual(roundHalfUp(2.4999999999999996), 3);
  assert.strictEqual(roundHalfUp(1.005, 2), 1.01);
  assert.strictEqual(levelForScore(0.1 * 3 + 3.2), 'D1'); // 3.5000000000000004
  assert.strictEqual(levelForScore((2 * 25 + 5 * 25 + 3 * 25 + 4 * 25) / 100), 'D1'); // exactly 3.5
  assert.strictEqual(levelForScore(null), null);
  assert.strictEqual(gradeForPoints('2').key, 'D2:M');
  assert.strictEqual(gradeForPoints('1.5'), null);
  assert.strictEqual(gradeForPoints('17'), null);
  assert.strictEqual(gradeForPoints('20').key, 'A');
  assert.deepStrictEqual(['c2', 'd1', 'C1', 'b', 'beginner', 'D3', 'x'].map(normalizeLevel), ['C2', 'D1', 'C1/B2', 'B1/A2', 'BEG', null, null]);
});

test('rating form takes a grade per category and one comments box', () => {
  const cats = [{ id: 1, name: 'Skating', weight: 50 }, { id: 2, name: 'Passing', weight: 50 }];
  const ok = parseRatingForm({ score_1: 'D2:M', score_2: 'A', evidence: 'Quick' }, cats);
  assert.deepStrictEqual(ok.errors, []);
  assert.deepStrictEqual(ok.scores.map((s) => [s.grade, s.score]), [['D2:M', 2], ['A', 20]]);
  assert.strictEqual(weightedOverall(ok.scores, cats), 11);
  assert.deepStrictEqual([ok.data.final_level, ok.data.evidence, ok.data.game_performance], [null, 'Quick', null]);
  const bad = parseRatingForm({ score_1: 'BEG:L' }, cats);
  assert.strictEqual(bad.errors.length, 2);
});

test('weighted overall follows the GURHA formula', () => {
  const cats = [
    { id: 1, weight: 25 }, { id: 2, weight: 20 }, { id: 3, weight: 15 },
    { id: 4, weight: 10 }, { id: 5, weight: 20 }, { id: 6, weight: 10 },
  ];
  const scores = [[1, 8], [2, 7], [3, 6], [4, 5], [5, 7], [6, 6]].map(([category_id, score]) => ({ category_id, score }));
  // 8*.25 + 7*.2 + 6*.15 + 5*.1 + 7*.2 + 6*.1 = 2 + 1.4 + .9 + .5 + 1.4 + .6 = 6.8
  assert.strictEqual(weightedOverall(scores, cats), 6.8);
});

test('summary flags third review when levels differ by 2+', () => {
  const cats = [{ id: 1, weight: 100, min_score: 0, max_score: 11 }];
  const mk = (score, final_level) => ({ scoreMap: { 1: { score } }, overall: score, effective_level: final_level });
  const s = summarize([mk(6, 'D1'), mk(8, 'C1/B2')], cats);
  assert.strictEqual(s.needsReview, true);
  assert.strictEqual(s.avgOverall, 7);
  assert.strictEqual(s.calculatedLevel, 'C2');
  const s2 = summarize([mk(6, 'D1'), mk(7, 'C2')], cats);
  assert.strictEqual(s2.needsReview, false);
  const s3 = summarize([mk(6, 'D1')], cats, { level_override: 'A' });
  assert.strictEqual(s3.level, 'A');
  // Old 0–11 ratings are shown but not counted
  const s4 = summarize([mk(6, 'D1'), { ...mk(11, 'A1'), legacy: true }], cats);
  assert.deepStrictEqual([s4.count, s4.legacyCount, s4.avgOverall], [1, 1, 6]);
});

test('import normalizes common column names and formats', () => {
  assert.deepStrictEqual(
    { ...normalizePlayer({ 'Player Name': 'Gretzky, Wayne', 'Jersey #': '#99', Pos: 'Center', League: 'A' }) },
    { first_name: 'Wayne', last_name: 'Gretzky', jersey_number: '99', team: null, division: 'A', position: 'F', age: null, email: null, external_id: null, team_external_id: null, birth_date: null, is_sub: false, extra_ids: [], notes: null }
  );
  assert.ok(normalizePlayer({ team: 'x' }).error);
  const rows = parseUpload(Buffer.from('﻿First Name,Last Name,Team\nA,B,C\n'), 'x.csv');
  assert.strictEqual(normalizePlayer(rows[0]).team, 'C');
  const json = parseUpload(Buffer.from('{"players":[{"name":"Bobby Orr","position":"D"}]}'), 'x.json');
  assert.strictEqual(normalizePlayer(json[0]).position, 'D');
});

test('SportsEngine extractor finds players and carries team context', () => {
  const data = {
    teams: { results: [{ id: 't1', name: 'Blue Liners', division: { name: 'C2' }, roster: { results: [
      { id: 'p1', firstName: 'Sam', lastName: 'Skater', jerseyNumber: '12', position: 'Defense' },
    ] } }] },
  };
  const [p] = extractPlayers(data);
  assert.strictEqual(p.team, 'Blue Liners');
  assert.strictEqual(p.division, 'C2');
  assert.strictEqual(p.external_id, 'se:p1');
  assert.strictEqual(normalizePlayer(p).position, 'D');
});

test('team score colour: green at/under the limit, yellow ≤5 over, orange ≤10 over, red beyond', () => {
  const { capStatus, teamScore } = require('../src/lib/teamscore');
  const st = (score, cap) => capStatus(score, cap).status;
  assert.strictEqual(st(50, 50), 'green');
  assert.strictEqual(st(42.5, 50), 'green');
  assert.strictEqual(st(50.01, 50), 'yellow');
  assert.strictEqual(st(55, 50), 'yellow');
  assert.strictEqual(st(55.5, 50), 'orange');
  assert.strictEqual(st(60, 50), 'orange');
  assert.strictEqual(st(60.5, 50), 'red');
  assert.strictEqual(st(80, 50), 'red');
  assert.strictEqual(st(80, null), 'none');
  assert.strictEqual(capStatus(0.1 + 0.2 + 49.7, 50).status, 'green', 'floating-point noise does not tip it over');
  const summaries = new Map([[1, { avgOverall: 7 }], [2, { avgOverall: 4.5 }], [3, { avgOverall: null }], [4, { avgOverall: 15 }]]);
  const players = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4, sub: true }];
  assert.deepStrictEqual(teamScore(players, summaries, (p) => p.sub), { score: 26.5, counted: 4, regulars: 3, subs: 1, rated: 3, unrated: 1, avgPerPlayer: 8.83, goalies: 0 });
  // Automatic caps: 17 × the middle points of the league's level
  const { autoCap } = require('../src/lib/teamscore');
  assert.deepStrictEqual(['D2', 'D1', 'C2', 'C1B2', 'C1/B2', 'B1A2', 'A', 'BEG', 'D3', 'D1C2', 'Rec League', ''].map((d) => autoCap(d) && autoCap(d).cap),
    [85, 85, 136, 187, 187, 238, 340, 0, 34, 136, null, null]); // league "D2" is the old name for today's D1
});

test('compliance: subs are checked against the rating rules (but not the points); goalies are not', () => {
  const { compliance, teamScore } = require('../src/lib/teamscore');
  const players = [
    { id: 1, first_name: 'Reg', last_name: 'Ular' },
    { id: 2, first_name: 'Sam', last_name: 'Sub', sub: true },
    { id: 3, first_name: 'Gil', last_name: 'Goalie', goalie: true },
    { id: 4, first_name: 'Tia', last_name: 'Top', sub: true },
  ];
  const summaries = new Map([[1, { avgOverall: 4.5 }], [2, { avgOverall: 6 }], [3, { avgOverall: 7 }], [4, { avgOverall: 4.2 }]]);
  const isSub = (p) => Boolean(p.sub);
  const isGoalie = (p) => Boolean(p.goalie);
  const ts = teamScore(players, summaries, isSub, isGoalie);
  assert.strictEqual(ts.score, 14.7, 'subs count toward the points; goalies don\'t');
  assert.strictEqual(teamScore([...players, { id: 5, added_by: 9, sub: true }], new Map([...summaries, [5, { avgOverall: 20 }]]), isSub, isGoalie).score, 14.7, 'rater placeholders stay out');
  const c = compliance({ players, summaries, isSub, isGoalie, rules: { maxRating: 5, topRating: 4, maxTop: 2 }, score: ts.score, cap: 40 });
  assert.strictEqual(c.flags.get(2), 'over-max');
  assert.strictEqual(c.flags.get(4), 'over-top');
  assert.strictEqual(c.flags.has(3), false);
  assert.strictEqual(c.topCount, 3);
  assert.deepStrictEqual(c.issues, [
    'Sam Sub (sub) is rated 6.00, above the highest rating allowed (5.00).',
    '3 players are rated over 4.00; 2 are allowed.',
  ]);
  const exempt = compliance({ players, summaries, isSub, isGoalie, exceptions: new Map([[2, { reason: 'x' }]]), rules: { maxRating: 5 }, score: ts.score, cap: 40 });
  assert.strictEqual(exempt.flags.get(2), 'exempt');
  assert.strictEqual(exempt.ok, true);
});

test('email links: APP_URL on an old redirecting hostname (or localhost on the live site) is flagged', () => {
  const { linkWarnings } = require('../src/lib/mailer');
  const old = ['robertmagnusmissesthe.net', 'www.robertmagnusmissesthe.net'];
  assert.match(linkWarnings('https://robertmagnusmissesthe.net', old, true)[0], /point to robertmagnusmissesthe\.net, which is listed in REDIRECT_HOSTS/);
  assert.deepStrictEqual(linkWarnings('https://gurha.recleagueratings.com', old, true), []);
  assert.match(linkWarnings('http://localhost:3000', [], true)[0], /APP_URL isn't set/);
  assert.deepStrictEqual(linkWarnings('http://localhost:3000', [], false), []);
  assert.match(linkWarnings('not a url', [], true)[0], /isn't a valid address/);
});

test('account names are matched to listed players', () => {
  const { buildMatcher } = require('../src/lib/user-match');
  const match = buildMatcher([
    { id: 1, first_name: 'Matthew', last_name: "O'Brien" },
    { id: 2, first_name: 'Sam', last_name: 'Kowalski' },
    { id: 3, first_name: 'José', last_name: 'Núñez' },
  ]);
  assert.strictEqual(match('matthew obrien').status, 'match');
  assert.deepStrictEqual(match('Matthew OBrien').players.map((p) => p.id), [1]);
  assert.strictEqual(match('Jose Nunez').status, 'match', 'accents and case are ignored');
  assert.strictEqual(match('Matt OBrien').status, 'close', 'short first name');
  assert.strictEqual(match('Sam Kowalsky').status, 'close', 'last name one letter off');
  assert.strictEqual(match('Spam Bot').status, 'none');
  assert.strictEqual(match('Sam Smith').status, 'none');
  assert.strictEqual(match('Madonna').status, 'incomplete');
});

test('roster CSV import: parsing, columns and player matching', () => {
  const RI = require('../public/js/roster-import');
  const { GRADES, MAX_POINTS } = require('../src/lib/levels');
  assert.deepStrictEqual(RI.parseCsv('﻿a,"b, ""c"""\r\n\r\n1,"two\nlines"\n'), [['a', 'b, "c"'], ['1', 'two\nlines']]);
  assert.deepStrictEqual(RI.parseCsv('Player;Number\nSmith;4'), [['Player', 'Number'], ['Smith', '4']], 'semicolons');

  const read = RI.readRoster(RI.parseCsv([
    'First Name,Last Name,Jersey #,Position,Sub,Level,Points',
    'José,Núñez,#9,F,,,',
    'Pat,Keeper,1,Goalie,,,',
    'Robin,Hood (sub),5,D,,,',
    'New,Guy,,F,yes,C2 Medium,',
    'Other,Guy,,F,,,7.25',
    'Big,Number,,F,,,99',
  ].join('\n')), GRADES, MAX_POINTS);
  assert.strictEqual(read.error, null);
  const [jose, pat, robin, newGuy, other, big] = read.rows;
  assert.strictEqual(jose.jersey, '9');
  assert.strictEqual(pat.goalie, true);
  assert.strictEqual(robin.sub, true);
  assert.strictEqual(robin.last, 'Hood');
  assert.strictEqual(newGuy.sub, true);
  assert.strictEqual(newGuy.grade.key, 'C2:M');
  assert.strictEqual(other.pts, 7.25);
  assert.strictEqual(big.pts, null, 'out of range points are ignored');
  assert.strictEqual(RI.gradeFrom('c2:h', GRADES).key, 'C2:H');
  assert.strictEqual(RI.gradeFrom('D1', GRADES).key, 'D1:M');
  assert.strictEqual(RI.gradeFrom('Beginner', GRADES).key, 'BEG');
  assert.strictEqual(RI.gradeFrom('C1 High', GRADES).key, 'C1/B2:H');
  assert.strictEqual(RI.gradeFrom('b2-low', GRADES).key, 'C1/B2:L');
  assert.strictEqual(RI.gradeFrom('C1B2', GRADES).key, 'C1/B2:M');
  assert.strictEqual(RI.gradeFrom('Z9 High', GRADES), null);
  assert.ok(RI.readRoster(RI.parseCsv('Number,Team\n4,Sloths'), GRADES, MAX_POINTS).error, 'headers without a name column');
  assert.ok(RI.readRoster(RI.parseCsv(',,\n'), GRADES, MAX_POINTS).error, 'empty');
  assert.deepStrictEqual(RI.readRoster(RI.parseCsv('Alex Smith,4\nJordan Lee,7'), GRADES, MAX_POINTS).rows.map((r) => [r.last, r.jersey]), [['Smith', '4'], ['Lee', '7']], 'no header row');

  // The roster builder's own CSV download reads back in: title row skipped, Removed and summary rows dropped
  const back = RI.readRoster(RI.parseCsv([
    'Roster model (not an official roster),Winter,Sloths,D2', '',
    'Team,Player,Number,Role,Change,Rating,Level',
    'Sloths,"Smith, Alex (over max rating)",12,Sub,On roster,6.00,C2',
    'Sloths,Dream Player,,Regular,Hypothetical,9.00,C1/B2',
    'Sloths,"Gone, Gary",,Not counted,Removed,3.00,D1', '',
    'Sloths,Team points total,,2 players (1 sub),Cap 34.00 (19.00 under),15.00,',
  ].join('\n')), GRADES, MAX_POINTS);
  assert.deepStrictEqual(back.rows.map((r) => [r.first, r.last, r.sub, r.pts]), [['Alex', 'Smith', true, 6], ['Dream', 'Player', false, 9]]);
  assert.deepStrictEqual(back.skipped.map((s) => s.name), ['Gone, Gary']);
  assert.strictEqual(back.rows[0].team, 'Sloths');

  const match = RI.playerMatcher([
    { id: 1, n: 'Núñez, José', t: [[10, '9', 0, 0]] },
    { id: 2, n: 'Smith, Alex', t: [[10, '', 0, 0]] },
    { id: 3, n: 'Smith, Alex', t: [[11, '', 0, 0]] },
    { id: 4, n: 'Lee, Jordan Michael', t: [] },
  ]);
  assert.strictEqual(match(jose).player.id, 1, 'accents ignored');
  assert.strictEqual(match({ first: 'Alex', last: 'Smith' }, 11).player.id, 3, 'prefers the chosen team');
  assert.strictEqual(match({ first: 'Alex', last: 'Smith' }, 11).others, 1);
  assert.strictEqual(match({ first: 'Jordan', last: 'Lee' }).player.id, 4, 'middle names');
  assert.strictEqual(match({ first: 'Nobody', last: 'Here' }), null);
});

test('ratings are cumulative across seasons: each rater once (latest), assigned ratings start fresh', () => {
  const cats = [{ id: 1, weight: 100 }];
  let n = 0;
  const day = (d) => new Date(`2026-${d}T12:00:00Z`);
  const r = (season_id, rater_id, overall, d) => ({ id: ++n, season_id, rater_id, overall, scoreMap: { 1: { score: overall } }, effective_level: null, created_at: day(d), updated_at: day(d) });
  const rank = { 10: 0, 20: 1, 30: 2 };
  const names = { 10: 'Fall', 20: 'Winter', 30: 'Spring' };
  const ctx = (seasonId, assignments = []) => ({ seasonId, rankOf: (id) => rank[id], nameOf: (id) => names[id], assignments });
  const fall = [r(10, 1, 5, '09-01'), r(10, 2, 6, '09-02')];

  const f = summarize(fall, cats, {}, ctx(10));
  assert.deepStrictEqual([f.avgOverall, f.count, f.carried], [5.5, 2, false]);
  // Winter with no ratings yet: carries Fall's 5.50
  const w0 = summarize(fall, cats, {}, ctx(20));
  assert.deepStrictEqual([w0.avgOverall, w0.carried, w0.carriedFrom, w0.rated, w0.seasonCount], [5.5, true, 'Fall', true, 0]);
  assert.strictEqual(w0.basis, 'carried over from Fall (2 ratings)');
  // A new rater in Winter adds to the average
  const w1 = summarize([...fall, r(20, 3, 8, '12-01')], cats, {}, ctx(20));
  assert.deepStrictEqual([w1.avgOverall, w1.count, w1.carried, w1.fromEarlier], [6.33, 3, false, true]);
  assert.strictEqual(w1.basis, '3 ratings incl. earlier seasons');
  // A rater who rated in Fall re-rates in Winter: their new rating replaces the old one
  const winter = [...fall, r(20, 3, 8, '12-01'), r(20, 1, 8, '12-02')];
  const w2 = summarize(winter, cats, {}, ctx(20));
  assert.deepStrictEqual([w2.avgOverall, w2.count, w2.seasonCount], [7.33, 3, 2]);
  assert.deepStrictEqual(w2.counted.map((x) => x.overall).sort(), [6, 8, 8]);
  // Fall itself is unchanged by later ratings
  assert.strictEqual(summarize(winter, cats, {}, ctx(10)).avgOverall, 5.5);

  // An assigned rating is a fresh start counted as one rating; later ratings average in
  const assigned = [{ season_id: 20, points: 7, at: day('12-05') }];
  const a0 = summarize(winter, cats, {}, ctx(20, assigned));
  assert.deepStrictEqual([a0.avgOverall, a0.count, a0.assigned, a0.assignedPoints], [7, 0, true, 7]);
  const withNew = [...winter, r(20, 4, 9, '12-10')];
  const a1 = summarize(withNew, cats, {}, ctx(20, assigned));
  assert.deepStrictEqual([a1.avgOverall, a1.count, a1.basis], [8, 1, 'assigned 7.00 + 1 rating']);
  // ...and carries into Spring, where a re-rate by the same rater replaces theirs
  const spring = [...withNew, r(30, 4, 5, '03-01')];
  spring[spring.length - 1].created_at = new Date('2027-03-01T12:00:00Z');
  const s1 = summarize(spring, cats, {}, ctx(30, assigned));
  assert.deepStrictEqual([s1.avgOverall, s1.assigned, s1.fromEarlier], [6, false, true]);
  // Disqualified and old-scale ratings never count
  const dq = summarize([...fall, { ...r(20, 5, 20, '12-03'), disqualified: true }, { ...r(20, 6, 20, '12-04'), legacy: true }], cats, {}, ctx(20));
  assert.deepStrictEqual([dq.avgOverall, dq.disqualifiedCount, dq.legacyCount], [5.5, 1, 1]);
});

test('usesOldDivisionNames: only old-only league names (D3, D1/C2) mark a file as using the old names', () => {
  const { usesOldDivisionNames } = require('../src/lib/levels');
  assert.strictEqual(usesOldDivisionNames(['C1B2', 'C2', 'D1', 'D2']), false, "today's names are left as they are");
  assert.strictEqual(usesOldDivisionNames(['C1B2', 'D2', 'D3']), true);
  assert.strictEqual(usesOldDivisionNames(['D1/C2', 'D2']), true);
  assert.strictEqual(usesOldDivisionNames([null, '']), false);
});
