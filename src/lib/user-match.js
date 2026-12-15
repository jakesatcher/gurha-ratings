// Matches account names to listed players, so admins can spot accounts that don't belong to anyone
// in the league (possible spam or test sign-ups).
const db = require('../db');
const { nameKey } = require('./identity');

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

// players: [{ id, first_name, last_name, name_key }]. Returns a function name -> match.
// match.status: 'match' (same first and last name), 'close' (same last name and the first names
// start alike, e.g. Matt / Matthew, or the same first name and a last name one letter off),
// 'none' (no player with this name) or 'incomplete' (no last name to compare).
function buildMatcher(players) {
  const byKey = new Map();
  const byLast = new Map();
  const byFirst = new Map();
  for (const p of players) {
    const key = p.name_key || nameKey(p.first_name, p.last_name);
    if (!key) continue;
    const [f, l] = key.split('|');
    const entry = { id: p.id, name: `${p.first_name} ${p.last_name}`, first: f, last: l };
    for (const [map, k] of [[byKey, key], [byLast, l], [byFirst, f.split(' ')[0]]]) {
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(entry);
    }
  }
  return function match(name) {
    const key = nameKey(name, '');
    if (!key) return { status: 'incomplete', players: [] };
    const exact = byKey.get(key);
    if (exact) return { status: 'match', players: exact.slice(0, 3) };
    const [f, l] = key.split('|');
    const f1 = f.split(' ')[0];
    const close = new Map();
    for (const p of byLast.get(l) || []) {
      const pf = p.first.split(' ')[0];
      if (pf.startsWith(f1) || f1.startsWith(pf) || (pf.length >= 3 && f1.length >= 3 && pf.slice(0, 3) === f1.slice(0, 3))) close.set(p.id, p);
    }
    for (const p of byFirst.get(f1) || []) if (editDistance(p.last, l) === 1) close.set(p.id, p);
    if (close.size) return { status: 'close', players: [...close.values()].slice(0, 3) };
    return { status: 'none', players: [] };
  };
}

async function userMatcher() {
  const players = await db.many('SELECT id, first_name, last_name, name_key FROM players WHERE added_by IS NULL');
  return buildMatcher(players);
}

module.exports = { buildMatcher, userMatcher, editDistance };
