// Reads a roster CSV for the roster builder, in the browser. The file never leaves the browser and
// nothing is saved on the server. Also loadable in Node for tests (module.exports).
//
// Accepted columns (header names are matched loosely; order doesn't matter):
//   Player / Name  or  First name + Last name   (required; "Last, First" or "First Last")
//   Number / # / Jersey                          (optional)
//   Sub / Role / Status                          (optional: Sub, Yes, Y, 1 or true marks a sub; Goalie marks a goalie)
//   Position / Pos                               (optional: G or Goalie marks a goalie)
//   Rating / Points                              (optional: points 0–20, used only for players not found)
//   Level                                        (optional: e.g. "C2 Medium", "C2:M" or "C2", used only for players not found)
//   Team                                         (optional)
// The roster builder's own CSV download can be imported back: its summary and "Removed" rows are skipped.
(function (root) {
  'use strict';

  // RFC 4180 CSV: quoted fields, doubled quotes, commas/newlines inside quotes, CRLF, a BOM.
  // Uses ; or tab as the delimiter when the first line has more of those than commas.
  function parseCsv(text) {
    text = String(text || '').replace(/^﻿/, '');
    var first = text.split(/\r?\n/, 1)[0] || '';
    var count = function (ch) { return first.split(ch).length - 1; };
    var delim = ',';
    if (count(';') > count(',') && count(';') >= count('\t')) delim = ';';
    else if (count('\t') > count(',')) delim = '\t';
    var rows = [], row = [], field = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
        } else field += c;
      } else if (c === '"' && field === '') quoted = true;
      else if (c === delim) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.map(function (r) { return r.map(function (f) { return f.trim(); }); })
      .filter(function (r) { return r.some(function (f) { return f !== ''; }); });
  }

  // Lowercase, no accents or punctuation: "José O'Brien-Smith" -> "jose obrien smith".
  function norm(s) {
    s = String(s == null ? '' : s);
    if (s.normalize) s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
    return s.toLowerCase().replace(/['’.`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }

  var HEADERS = {
    name: ['player', 'name', 'player name', 'full name', 'skater'],
    first: ['first', 'first name', 'firstname', 'given name', 'player first name'],
    last: ['last', 'last name', 'lastname', 'surname', 'family name', 'player last name'],
    number: ['number', 'no', 'num', 'jersey', 'jersey number', 'jersey no', 'uniform number', 'uniform'],
    role: ['sub', 'substitute', 'role', 'status', 'type', 'sub flag'],
    position: ['position', 'pos'],
    rating: ['rating', 'points', 'pts', 'score', 'final rating', 'rating points'],
    level: ['level', 'grade', 'rating level'],
    team: ['team', 'team name'],
    change: ['change'],
  };
  function headerKey(cell) {
    var raw = String(cell || '').trim();
    if (raw === '#') return 'number';
    var h = norm(raw);
    for (var k in HEADERS) if (HEADERS[k].indexOf(h) !== -1) return k;
    return null;
  }

  // Grade from a level text: "C2 Medium", "C2:M", "c2-m", "C2" (Medium), "Beginner".
  function gradeFrom(text, grades) {
    var t = norm(text).replace(/\s+/g, ' ');
    if (!t) return null;
    var steps = { low: 'L', l: 'L', medium: 'M', med: 'M', mid: 'M', m: 'M', high: 'H', h: 'H' };
    for (var i = 0; i < grades.length; i++) {
      var g = grades[i];
      if (t === norm(g.label) || t === norm(g.key) || t.replace(/ /g, '') === norm(g.key).replace(/ /g, '')) return g;
    }
    // "<level> <step>": the level may be written whole ("C1/B2", "C1B2") or as one half ("C1", "B2").
    var m = t.match(/^(.*?)\s*(low|medium|med|mid|high|l|m|h)?$/);
    var lvl = m[1].replace(/ /g, ''), step = steps[m[2] || 'm'];
    if (!lvl) return null;
    for (var j = 0; j < grades.length; j++) {
      var gl = norm(grades[j].level);
      var sameLevel = gl.replace(/ /g, '') === lvl || gl.split(' ').indexOf(lvl) !== -1;
      if (sameLevel && (grades[j].step === step || grades[j].step === null)) return grades[j];
    }
    return null;
  }

  // rows (from parseCsv) -> { rows: [{ line, first, last, display, jersey, sub, goalie, pts, grade, team }], skipped, hasHeader, error }
  function readRoster(rows, grades, maxPoints) {
    var cols = null, start = 0;
    for (var i = 0; i < Math.min(rows.length, 10) && !cols; i++) {
      var map = {};
      rows[i].forEach(function (cell, idx) { var k = headerKey(cell); if (k && map[k] === undefined) map[k] = idx; });
      if (map.name !== undefined || map.last !== undefined) { cols = map; start = i + 1; }
    }
    var hasHeader = !!cols;
    var NO_NAME = 'No players found in the file. It needs a Player (or Name) column, or First name and Last name columns.';
    // A header row without a name column: say so rather than importing the headers as names.
    if (!cols && rows.length && rows[0].some(headerKey)) return { rows: [], skipped: [], hasHeader: true, error: NO_NAME };
    if (!cols) cols = { name: 0, number: rows.length && rows[0].length > 1 ? 1 : undefined };
    var out = [], skipped = [];
    var cell = function (r, k) { return cols[k] === undefined ? '' : String(r[cols[k]] == null ? '' : r[cols[k]]).trim(); };
    for (var n = start; n < rows.length; n++) {
      var r = rows[n], line = n + 1;
      var name = cell(r, 'name'), first = cell(r, 'first'), last = cell(r, 'last');
      if (!name && !first && !last) continue;
      if (/^(team points total|average per player|compliance|roster model)/i.test(name)) continue;
      var role = norm(cell(r, 'role'));
      if (/^removed$/i.test(cell(r, 'change')) || role === 'not counted') { skipped.push({ line: line, name: name || (first + ' ' + last).trim(), why: 'marked as removed' }); continue; }
      var sub = /^(sub|substitute|yes|y|true|1|x)$/.test(role);
      var goalie = role === 'goalie' || role === 'g' || /^(g|goalie|goaltender|goalkeeper)$/.test(norm(cell(r, 'position')));
      // Notes in brackets: "(sub)" marks a sub; others (e.g. "(over max rating)") are dropped.
      var strip = function (s) {
        return s.replace(/\s*[([{]([^)\]}]*)[)\]}]\s*/g, function (m, inner) { if (/\bsub(stitute)?s?\b/i.test(inner)) sub = true; if (/\bgoal(ie|ender)\b/i.test(inner)) goalie = true; return ' '; }).replace(/\s+/g, ' ').trim();
      };
      name = strip(name); first = strip(first); last = strip(last);
      if (!first && !last) {
        if (name.indexOf(',') !== -1) { last = name.slice(0, name.indexOf(',')).trim(); first = name.slice(name.indexOf(',') + 1).trim(); }
        else { var parts = name.split(' '); last = parts.length > 1 ? parts.pop() : ''; first = parts.join(' '); }
      }
      var display = (first + ' ' + last).trim() || name;
      if (!display) continue;
      var ratingText = cell(r, 'rating').replace(',', '.');
      var pts = ratingText !== '' && isFinite(Number(ratingText)) ? Number(ratingText) : null;
      if (pts !== null && (pts < 0 || pts > maxPoints)) pts = null;
      out.push({
        line: line, first: first, last: last, display: display.slice(0, 60),
        jersey: cell(r, 'number').replace(/^#/, '').slice(0, 6), sub: sub, goalie: goalie,
        pts: pts, grade: gradeFrom(cell(r, 'level'), grades), team: cell(r, 'team'),
      });
    }
    return { rows: out, skipped: skipped, hasHeader: hasHeader, error: out.length ? null : NO_NAME };
  }

  // players: [{ id, n: "Last, First", t: [[teamId, ...]] }] -> function(row, teamId) -> { player, others: n } or null
  function playerMatcher(players) {
    var byKey = {}, byShort = {};
    var add = function (map, k, p) { if (!k) return; (map[k] = map[k] || []).push(p); };
    players.forEach(function (p) {
      var i = p.n.indexOf(',');
      var last = norm(i === -1 ? p.n : p.n.slice(0, i)), first = norm(i === -1 ? '' : p.n.slice(i + 1));
      add(byKey, first + '|' + last, p);
      add(byShort, first.split(' ')[0] + '|' + last, p);
    });
    return function (row, teamId) {
      var f = norm(row.first), l = norm(row.last);
      var hits = byKey[f + '|' + l] || byShort[f.split(' ')[0] + '|' + l] || [];
      // A first name written with the last name in one field ("Smith Jr") — try the whole name too.
      if (!hits.length && !l) hits = byKey[f.split(' ').slice(0, -1).join(' ') + '|' + f.split(' ').pop()] || [];
      if (!hits.length) return null;
      var onTeam = teamId ? hits.filter(function (p) { return p.t.some(function (s) { return s[0] === teamId; }); }) : [];
      return { player: (onTeam[0] || hits[0]), others: hits.length - 1 };
    };
  }

  var api = { parseCsv: parseCsv, readRoster: readRoster, playerMatcher: playerMatcher, gradeFrom: gradeFrom, norm: norm };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RosterImport = api;
})(this);
