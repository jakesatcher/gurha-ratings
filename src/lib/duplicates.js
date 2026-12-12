'use strict';

// Possible duplicate players, found by how alike their names are (typos, nicknames, initials, swapped
// first and last names) and by shared evidence (same date of birth, same team and number in a season,
// a rater-added placeholder whose note mentions a rostered number). Each pair gets a score, a
// confidence and the reasons, and each name part is marked as matching, similar or different so the
// admin page can highlight them. Pairs an admin marked "different people" are never shown, and
// neither is a pair whose dates of birth are both known and differ.
const db = require('../db');

// Common first-name variants. Names in a group are treated as the same first name.
const NICKNAME_GROUPS = [
  'michael mike mikey mick mickey', 'matthew matt matty', 'christopher chris topher kit', 'christian chris',
  'david dave davey', 'daniel dan danny', 'james jim jimmy jamie jay', 'william will bill billy willie liam',
  'robert rob bob bobby robbie bert', 'thomas tom tommy', 'joseph joe joey', 'anthony tony ant',
  'nicholas nick nicky nico', 'alexander alex al xander sasha', 'alexandra alex alexa lexi sasha', 'samuel sam sammy',
  'samantha sam sammie', 'benjamin ben benny benji', 'joshua josh', 'jonathan jon jonny', 'john jon johnny jack',
  'andrew andy drew', 'steven steve stevie', 'stephen steve stevie', 'gregory greg', 'jeffrey jeff', 'geoffrey geoff jeff',
  'kenneth ken kenny', 'richard rick ricky rich richie dick', 'edward ed eddie ted ned', 'theodore ted teddy theo',
  'patrick pat paddy', 'patricia pat patty trish', 'timothy tim timmy', 'zachary zach zack zak', 'jacob jake jay',
  'nathan nate', 'nathaniel nate nat', 'katherine kate katie kathy kat', 'catherine cate cathy kate katie',
  'elizabeth liz lizzie beth betsy eliza', 'jennifer jen jenny', 'megan meg', 'margaret maggie meg peggy',
  'susan sue suzie', 'charles charlie chuck chas', 'henry hank harry', 'harold harry hal', 'lawrence larry',
  'gabriel gabe', 'maxwell max', 'maximilian max', 'ronald ron ronnie', 'donald don donnie', 'douglas doug',
  'philip phil', 'phillip phil', 'peter pete', 'raymond ray', 'frederick fred freddie', 'cameron cam',
  'gerald gerry jerry', 'jerome jerry', 'leonard leo len lenny', 'vincent vince vinny', 'victoria vicky tori',
  'rebecca becky becca', 'jessica jess jessie', 'abigail abby', 'deborah deb debbie', 'kimberly kim',
  'stanley stan', 'walter walt wally', 'albert al bert', 'frank frankie', 'francis frank fran', 'eugene gene',
  'terrence terry', 'terence terry', 'bradley brad', 'bryan brian', 'jeremy jerry', 'tyler ty', 'dominic dom',
  'mitchell mitch', 'russell russ', 'timothy timo', 'evan ev', 'isaac ike', 'oliver ollie', 'ethan e',
];
const NICKNAMES = new Map();
for (const g of NICKNAME_GROUPS) {
  const names = g.split(' ');
  for (const n of names) {
    if (!NICKNAMES.has(n)) NICKNAMES.set(n, new Set());
    for (const m of names) if (m !== n) NICKNAMES.get(n).add(m);
  }
}

// Lower case, no accents, letters and digits only ("O'Neil-Smith" → "oneilsmith").
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Name without bracketed notes like "(Sub)".
const clean = (s) => String(s || '').replace(/\s*[([{][^)\]}]*[)\]}]\s*/g, ' ').replace(/\s+/g, ' ').trim();

// Edit distance with adjacent swaps counting as one edit ("Jhon" / "John"), giving up past `max`.
function editDistance(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], before[j - 2] + 1);
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
}

const typoLimit = (a, b) => (Math.min(a.length, b.length) >= 7 ? 2 : Math.min(a.length, b.length) >= 4 ? 1 : 0);

// How two name parts compare: { kind, points, label }. kind: same | nickname | initial | prefix | typo | part | none.
function comparePart(a, b, { first = false } = {}) {
  if (!a || !b) return { kind: 'none', points: 0 };
  if (a === b) return { kind: 'same', points: 40 };
  if (first && NICKNAMES.has(a) && NICKNAMES.get(a).has(b)) return { kind: 'nickname', points: 32 };
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (first && s.length === 1 && l.startsWith(s)) return { kind: 'initial', points: 20 };
  if (first && s.length >= 2 && l.startsWith(s)) return { kind: 'prefix', points: 26 };
  const limit = typoLimit(a, b);
  if (limit && editDistance(a, b, limit) <= limit) return { kind: 'typo', points: 30 };
  if (!first && s.length >= 3 && l.includes(s)) return { kind: 'part', points: 24 }; // "Smith" / "Smith-Jones"
  return { kind: 'none', points: 0 };
}

const KIND_TEXT = {
  same: 'match', nickname: 'nickname', initial: 'initial', prefix: 'short form', typo: 'spelled differently', part: 'part of the name',
};

function describePart(label, c, a, b) {
  if (c.kind === 'same') return `${label} matches`;
  return `${label}: ${a} ≈ ${b} (${KIND_TEXT[c.kind]})`;
}

// players: [{ id, first_name, last_name, birth_date, added_by, added_note, spots: [{ season_id, season, team_id, team, jersey }] }]
function score(a, b) {
  const da = a.birth_date ? String(a.birth_date instanceof Date ? a.birth_date.toISOString().slice(0, 10) : a.birth_date).slice(0, 10) : null;
  const dbb = b.birth_date ? String(b.birth_date instanceof Date ? b.birth_date.toISOString().slice(0, 10) : b.birth_date).slice(0, 10) : null;
  if (da && dbb && da !== dbb) return null;

  const placeholder = Boolean(a.added_by || b.added_by);
  const fa = norm(clean(a.first_name)); const la = norm(clean(a.last_name));
  const fb = norm(clean(b.first_name)); const lb = norm(clean(b.last_name));
  const reasons = [];
  let first = comparePart(fa, fb, { first: true });
  let last = comparePart(la, lb);
  let swapped = false;
  const straight = first.points + last.points;
  const sf = comparePart(fa, lb); const sl = comparePart(la, fb);
  if (sf.kind === 'same' && sl.kind === 'same' && straight < 80) {
    swapped = true; first = sf; last = sl;
  }
  // Rater-added placeholders are named "Unlisted #12" and have no real name to compare.
  const nameUsable = !(a.added_by && /^(unlisted|#)/i.test(`${a.first_name} ${a.last_name}`)) && !(b.added_by && /^(unlisted|#)/i.test(`${b.first_name} ${b.last_name}`));
  let points = nameUsable ? first.points + last.points : 0;
  if (nameUsable) {
    if (swapped) reasons.push(`First and last names are swapped (${a.first_name} ${a.last_name} / ${b.first_name} ${b.last_name})`);
    else {
      if (last.kind !== 'none') reasons.push(describePart('Last name', last, clean(a.last_name), clean(b.last_name)));
      if (first.kind !== 'none') reasons.push(describePart('First name', first, clean(a.first_name), clean(b.first_name)));
    }
  }

  if (da && da === dbb) { points += 30; reasons.push('Same date of birth'); }
  else if (!da !== !dbb) reasons.push('Only one record has a date of birth');

  // Same team in the same season, with or without the same number.
  let teamJersey = null; let sameTeam = null;
  for (const sa of a.spots) {
    for (const sb of b.spots) {
      if (sa.season_id !== sb.season_id || !sa.team_id || sa.team_id !== sb.team_id) continue;
      if (sa.jersey && sb.jersey && String(sa.jersey) === String(sb.jersey)) teamJersey = teamJersey || sa;
      else sameTeam = sameTeam || sa;
    }
  }
  // A placeholder's note often says which rostered number they really are ("rostered as #21").
  let noteNumber = null;
  for (const [p, o] of [[a, b], [b, a]]) {
    if (!p.added_by || !p.added_note) continue;
    const nums = (String(p.added_note).match(/#?\b\d{1,3}\b/g) || []).map((x) => x.replace('#', ''));
    for (const sp of p.spots) {
      const hit = o.spots.find((so) => so.season_id === sp.season_id && so.team_id && so.team_id === sp.team_id && so.jersey && nums.includes(String(so.jersey)));
      if (hit) noteNumber = noteNumber || hit;
    }
  }
  if (teamJersey) { points += 30; reasons.push(`Same team and number: ${teamJersey.team} #${teamJersey.jersey} (${teamJersey.season})`); }
  else if (noteNumber) { points += 30; reasons.push(`Added player's note mentions #${noteNumber.jersey}, rostered on ${noteNumber.team} (${noteNumber.season})`); }
  else if (sameTeam) { points += 8; reasons.push(`Both on ${sameTeam.team} (${sameTeam.season})`); }
  if (placeholder) reasons.push('One record is a rater-added placeholder');
  // A nameless placeholder matched by team and number is as strong a lead as a close name.
  if (!nameUsable && (teamJersey || noteNumber)) points += 40;

  const nameScore = nameUsable ? first.points + last.points : 0;
  const nameMatch = nameScore >= 52 || (swapped && nameScore >= 80);
  const evidenceMatch = (teamJersey || noteNumber) && (nameScore >= 20 || placeholder);
  const dobMatch = da && da === dbb && (first.kind === 'same' || last.kind === 'same');
  if (!nameMatch && !evidenceMatch && !dobMatch) return null;

  points = Math.min(100, points);
  return {
    score: points,
    confidence: points >= 90 ? 'high' : points >= 66 ? 'medium' : 'low',
    reasons,
    parts: swapped
      ? { first: first.kind, last: last.kind, swapped: true }
      : { first: nameUsable ? first.kind : 'none', last: nameUsable ? last.kind : 'none', swapped: false },
    exact: Boolean(da && da === dbb && first.kind === 'same' && last.kind === 'same' && !swapped),
  };
}

async function loadPlayers(client = db) {
  const players = (await client.query(
    'SELECT id, first_name, last_name, birth_date, added_by, added_note, active FROM players'
  )).rows;
  const spots = (await client.query(
    `SELECT sp.player_id, sp.season_id, s.name AS season, tr.team_id, t.name AS team, tr.jersey_number AS jersey
       FROM season_players sp JOIN seasons s ON s.id = sp.season_id
       JOIN team_rosters tr ON tr.season_player_id = sp.id LEFT JOIN teams t ON t.id = tr.team_id`
  )).rows;
  const byId = new Map(players.map((p) => [p.id, { ...p, spots: [] }]));
  for (const s of spots) if (byId.has(s.player_id)) byId.get(s.player_id).spots.push(s);
  return [...byId.values()];
}

// All likely pairs, strongest first. Options: { playerId } to only return pairs with that player.
async function findDuplicates({ playerId = null, client = db } = {}) {
  const players = await loadPlayers(client);
  const distinct = new Set((await client.query('SELECT player_a, player_b FROM player_distinct_pairs')).rows.map((r) => `${r.player_a}|${r.player_b}`));
  // Blocking: only compare players who share a last-name initial, a swapped initial pair, or a team.
  const buckets = new Map();
  const add = (key, p) => { if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(p); };
  for (const p of players) {
    const f = norm(clean(p.first_name))[0] || '?'; const l = norm(clean(p.last_name))[0] || '?';
    add(`l:${l}`, p);
    add(`fl:${[f, l].sort().join('')}`, p);
    for (const s of p.spots) if (s.team_id) add(`t:${s.season_id}:${s.team_id}`, p);
  }
  const seen = new Set();
  const pairs = [];
  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const [a, b] = group[i].id < group[j].id ? [group[i], group[j]] : [group[j], group[i]];
        if (playerId && a.id !== playerId && b.id !== playerId) continue;
        const key = `${a.id}|${b.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (distinct.has(key)) continue;
        const s = score(a, b);
        if (s) pairs.push({ a_id: a.id, b_id: b.id, ...s });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score || x.a_id - y.a_id || x.b_id - y.b_id);
  return pairs;
}

module.exports = { findDuplicates, score, comparePart, editDistance, norm };
