// Roster builder: model a team's points by adding and removing players. Nothing is saved; the CSV
// download sends the model to the server, which looks the ratings up again.
(function () {
  'use strict';
  var el = document.getElementById('rb-data');
  if (!el) return;
  var D = JSON.parse(el.textContent);
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); };
  var round = function (v, places) { var f = Math.pow(10, places || 0); return Math.round(Number(v) * f + 1e-9) / f; };
  var f2 = function (v) { return v == null ? '—' : Number(v).toFixed(2); };

  var TEAMS = {}; D.teams.forEach(function (t) { TEAMS[t.id] = t; });
  var PLAYERS = {}; D.players.forEach(function (p) { PLAYERS[p.id] = p; });
  var GRADES = {}; D.grades.forEach(function (g) { GRADES[g.key] = g; });

  function levelFor(score) {
    if (score == null) return null;
    var pts = round(score);
    for (var i = 0; i < D.bounds.length; i++) if (D.bounds[i][1] === null || pts < D.bounds[i][1]) return D.bounds[i];
    return null;
  }
  function badge(level) {
    if (!level) return '<span class="level level-none">—</span>';
    var b = null;
    for (var i = 0; i < D.bounds.length; i++) if (D.bounds[i][0] === level) b = D.bounds[i];
    return '<span class="level level-' + esc(b ? b[2] : 'none') + '">' + esc(level) + '</span>';
  }

  // State: the team we started from, the modeled entries, and real players taken off.
  var state = { team: null, entries: [], removed: [] };
  var nextKey = 1;

  function spotOn(p, teamId) {
    for (var i = 0; i < p.t.length; i++) if (p.t[i][0] === teamId) return p.t[i];
    return null;
  }
  function original(teamId) {
    return D.players.filter(function (p) { return spotOn(p, teamId); }).map(function (p) {
      var s = spotOn(p, teamId);
      return { key: nextKey++, id: p.id, jersey: s[1], sub: !!s[2], orig: true };
    });
  }
  function load(teamId) {
    state.team = teamId ? TEAMS[teamId] || null : null;
    state.entries = state.team ? original(state.team.id) : [];
    state.removed = [];
    render();
  }

  function info(e) {
    if (e.id != null) { var p = PLAYERS[e.id]; return { name: p.n, rating: p.r, level: p.lv }; }
    var g = GRADES[e.grade];
    return { name: e.name || 'New player', rating: g.points, level: (levelFor(g.points) || [null])[0] };
  }

  function totals(entries) {
    var regs = entries.filter(function (e) { return !e.sub; });
    var rated = regs.map(info).filter(function (i) { return i.rating != null; });
    var sum = rated.reduce(function (a, i) { return a + i.rating; }, 0);
    return { regs: regs.length, rated: rated.length, score: round(sum, 2), avg: rated.length ? round(sum / rated.length, 2) : null };
  }
  function status(score, cap) {
    if (cap == null) return { status: 'none', over: null };
    var over = round(score - cap, 2);
    return { status: over <= 0 ? 'green' : over <= 5 ? 'yellow' : over <= 10 ? 'orange' : 'red', over: over };
  }
  function delta(now, before) {
    if (now == null || before == null) return '';
    var d = round(now - before, 2);
    if (!d) return '<span class="rb-delta">no change</span>';
    return '<span class="rb-delta ' + (d > 0 ? 'up' : 'down') + '">' + (d > 0 ? '+' : '−') + Math.abs(d).toFixed(2) + ' vs real roster</span>';
  }

  function renderSummary() {
    var cap = state.team ? state.team.cap : null;
    var t = totals(state.entries);
    var st = status(t.score, cap);
    var base = state.team ? totals(original(state.team.id)) : null;
    var per = cap != null ? cap / D.rosterSize : null;
    var lv = levelFor(t.avg);
    var head = state.team ? esc(state.team.name) + (state.team.division ? ' · ' + esc(state.team.division) : '') : 'Custom roster';
    $('rb-print-team').textContent = state.team ? state.team.name : 'Custom roster';
    $('rb-summary').innerHTML =
      '<h2 class="rb-title">' + head + '</h2>' +
      '<div class="team-figures">' +
        '<span class="team-score score-' + st.status + ' team-score-big"><span class="ts-label">Score</span> <strong>' + f2(t.score) + '</strong>' + (cap != null ? '<span class="ts-cap"> / ' + f2(cap) + '</span>' : '') + '</span>' +
        '<span class="team-avg"><span class="team-score team-avg-pill team-score-big"><span class="ts-label">Avg / player</span> <strong>' + f2(t.avg) + '</strong>' + (per != null ? '<span class="ts-cap"> / ' + f2(per) + '</span>' : '') + '</span>' + (lv ? badge(lv[0]) : '') + '</span>' +
      '</div>' +
      '<p class="small muted rb-notes">' +
        (cap == null ? 'No cap for this league. ' : st.over > 0 ? '<strong>' + f2(st.over) + ' over</strong> the ' + f2(cap) + ' cap. ' : f2(-st.over) + ' under the ' + f2(cap) + ' cap. ') +
        t.regs + ' regular player' + (t.regs === 1 ? '' : 's') + ' (' + t.rated + ' rated)' + (t.regs > D.rosterSize ? ', more than the ' + D.rosterSize + ' a cap is based on' : '') + '. ' +
        (base ? 'Score ' + delta(t.score, base.score) + ' · Avg ' + delta(t.avg, base.avg) : '') +
      '</p>';
  }

  function renderRows() {
    var rows = state.entries.slice().sort(function (a, b) {
      var ia = info(a), ib = info(b);
      return (a.sub - b.sub) || ((ib.rating == null ? -1 : ib.rating) - (ia.rating == null ? -1 : ia.rating)) || ia.name.localeCompare(ib.name);
    });
    if (!rows.length) {
      $('rb-rows').innerHTML = '<tr><td colspan="5" class="muted">No players yet. Choose a team above, or add players below.</td></tr>';
    } else {
      $('rb-rows').innerHTML = rows.map(function (e) {
        var i = info(e);
        var change = e.orig ? '' : e.id != null ? '<span class="tag tag-approved">Added</span>' : '<span class="tag tag-warn">Hypothetical</span>';
        return '<tr class="' + (e.sub ? 'row-muted' : '') + '">' +
          '<td class="num">' + esc(e.jersey || '') + '</td>' +
          '<td>' + esc(i.name) + ' ' + change + '</td>' +
          '<td class="num rb-rating">' + f2(i.rating) + ' ' + badge(i.level) + '</td>' +
          '<td><label class="rb-sub"><input type="checkbox" data-sub="' + e.key + '"' + (e.sub ? ' checked' : '') + '><span class="sr-hidden">Sub: ' + esc(i.name) + '</span></label></td>' +
          '<td class="no-print"><button type="button" class="btn btn-small rb-remove" data-remove="' + e.key + '" aria-label="Remove ' + esc(i.name) + '" title="Remove">&times;</button></td>' +
          '</tr>';
      }).join('');
    }
    if (state.removed.length) {
      $('rb-removed').innerHTML = '<h3 class="rb-removed-title">Taken off the roster (' + state.removed.length + ')</h3><ul class="rb-removed">' +
        state.removed.map(function (e) {
          var i = info(e);
          return '<li><span>' + esc(i.name) + ' · ' + f2(i.rating) + '</span> <button type="button" class="linklike no-print" data-undo="' + e.key + '">Put back</button></li>';
        }).join('') + '</ul>';
    } else {
      $('rb-removed').innerHTML = '';
    }
  }

  function render() {
    renderSummary();
    renderRows();
    $('rb-reset').hidden = !state.team;
    $('rb-model').value = JSON.stringify({
      team: state.team ? state.team.id : null,
      entries: state.entries.map(function (e) { return e.id != null ? { id: e.id, jersey: e.jersey, sub: e.sub } : { name: e.name, grade: e.grade, jersey: e.jersey, sub: e.sub }; }),
      removed: state.removed.map(function (e) { return e.id; }),
    });
    renderResults();
  }

  function find(key) {
    for (var i = 0; i < state.entries.length; i++) if (state.entries[i].key === key) return i;
    return -1;
  }
  var inModel = function (id) { return state.entries.some(function (e) { return e.id === id; }); };

  // Search: names in the season, best matches first, players already in the model left out.
  function renderResults() {
    var q = $('rb-search').value.trim().toLowerCase();
    var box = $('rb-results');
    if (q.length < 2) { box.innerHTML = ''; return; }
    var words = q.split(/\s+/);
    var hits = D.players.filter(function (p) {
      var n = p.n.toLowerCase();
      return !inModel(p.id) && words.every(function (w) { return n.indexOf(w) !== -1; });
    }).slice(0, 12);
    box.innerHTML = hits.length ? hits.map(function (p) {
      var teams = p.t.map(function (s) { return TEAMS[s[0]] ? TEAMS[s[0]].name + (s[2] ? ' (sub)' : '') : ''; }).filter(Boolean).join(', ');
      return '<li><button type="button" class="rb-result" data-add="' + p.id + '"><span><strong>' + esc(p.n) + '</strong> <span class="small muted">' + esc(teams || 'No team') + '</span></span><span>' + f2(p.r) + ' ' + badge(p.lv) + '</span></button></li>';
    }).join('') : '<li class="small muted">No matching players.</li>';
  }

  $('rb-team').addEventListener('change', function () {
    var id = Number(this.value) || null;
    load(id);
    try { history.replaceState(null, '', id ? '/roster-builder?team=' + id : '/roster-builder'); } catch (e) { /* ignore */ }
  });
  $('rb-reset').addEventListener('click', function () { load(state.team ? state.team.id : null); });
  $('rb-search').addEventListener('input', renderResults);

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-add],[data-remove],[data-undo]');
    if (!t) return;
    if (t.hasAttribute('data-add')) {
      var p = PLAYERS[Number(t.getAttribute('data-add'))];
      if (!p || inModel(p.id)) return;
      var back = state.removed.filter(function (e) { return e.id === p.id; })[0];
      if (back) {
        state.removed = state.removed.filter(function (e) { return e !== back; });
        state.entries.push(back);
      } else {
        var s = state.team ? spotOn(p, state.team.id) : null;
        state.entries.push({ key: nextKey++, id: p.id, jersey: s ? s[1] : '', sub: false, orig: !!s });
      }
      $('rb-search').value = '';
      render();
      $('rb-search').focus();
    } else if (t.hasAttribute('data-remove')) {
      var i = find(Number(t.getAttribute('data-remove')));
      if (i < 0) return;
      var e = state.entries.splice(i, 1)[0];
      if (e.orig) state.removed.push(e);
      render();
    } else {
      var k = Number(t.getAttribute('data-undo'));
      var r = state.removed.filter(function (x) { return x.key === k; })[0];
      if (!r) return;
      state.removed = state.removed.filter(function (x) { return x !== r; });
      state.entries.push(r);
      render();
    }
  });
  document.addEventListener('change', function (ev) {
    var k = ev.target.getAttribute && ev.target.getAttribute('data-sub');
    if (!k) return;
    var i = find(Number(k));
    if (i >= 0) { state.entries[i].sub = ev.target.checked; render(); }
  });
  $('rb-hypo').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var g = $('rb-hypo-grade').value;
    if (!GRADES[g]) return;
    state.entries.push({ key: nextKey++, id: null, name: $('rb-hypo-name').value.trim().slice(0, 60), grade: g, jersey: '', sub: false, orig: false });
    $('rb-hypo-name').value = '';
    render();
  });

  load(D.start);
})();
