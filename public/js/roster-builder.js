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

  // Goalies (position G on this team, or the player's position) don't count toward points or rules.
  function info(e) {
    if (e.id != null) {
      var p = PLAYERS[e.id];
      var s = state.team ? spotOn(p, state.team.id) : null;
      return { name: p.n, rating: p.r, level: p.lv, goalie: !!e.goalie || (s ? !!s[3] : !!p.g) };
    }
    var pts = e.pts != null ? round(e.pts, 2) : GRADES[e.grade].points;
    return { name: e.name || 'New player', rating: pts, level: (levelFor(pts) || [null])[0], goalie: !!e.goalie };
  }

  // The league's rules for the team: { issues: [], flags: { entry key: 'over-max' | 'over-top' | 'exempt' } }.
  function compliance(entries, score, cap, team) {
    var issues = [], flags = {};
    if (cap != null && score > cap) issues.push('Team points ' + f2(score) + ' are ' + f2(score - cap) + ' over the ' + f2(cap) + ' cap.');
    var r = team && team.rules;
    var ex = team ? team.ex : [];
    var checked = entries.filter(function (e) { var i = info(e); return !i.goalie && i.rating != null; });
    var exempt = function (e) { return e.id != null && ex.indexOf(e.id) !== -1; };
    if (r && r.mx != null) {
      checked.forEach(function (e) {
        var i = info(e);
        if (i.rating <= r.mx) return;
        if (exempt(e)) { flags[e.key] = 'exempt'; return; }
        flags[e.key] = 'over-max';
        issues.push(i.name + (e.sub ? ' (sub)' : '') + ' is rated ' + f2(i.rating) + ', above the highest rating allowed (' + f2(r.mx) + ').');
      });
    }
    if (r && r.tr != null && r.mt != null) {
      var over = checked.filter(function (e) { return info(e).rating > r.tr; });
      over.forEach(function (e) { if (exempt(e)) flags[e.key] = 'exempt'; else if (!flags[e.key]) flags[e.key] = 'over-top'; });
      var n = over.filter(function (e) { return !exempt(e); }).length;
      if (n > r.mt) issues.push(n + ' players are rated over ' + f2(r.tr) + '; ' + r.mt + (r.mt === 1 ? ' is' : ' are') + ' allowed.');
    }
    return { issues: issues, flags: flags, hasRules: cap != null || !!r };
  }

  function totals(entries) {
    var regs = entries.filter(function (e) { return !info(e).goalie; });
    var rated = regs.map(info).filter(function (i) { return i.rating != null; });
    var sum = rated.reduce(function (a, i) { return a + i.rating; }, 0);
    var subs = regs.filter(function (e) { return e.sub; }).length;
    return { regs: regs.length, subs: subs, rated: rated.length, score: round(sum, 2), avg: rated.length ? round(sum / rated.length, 2) : null };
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
    var size = state.team && state.team.size ? state.team.size : D.rosterSize;
    var per = cap != null ? (state.team && state.team.per != null ? state.team.per : cap / size) : null;
    var lv = levelFor(t.avg);
    var c = compliance(state.entries, t.score, cap, state.team);
    state.flags = c.flags;
    var goalies = state.entries.filter(function (e) { return info(e).goalie; }).length;
    var r = state.team && state.team.rules;
    var ruleText = [cap != null ? 'cap ' + f2(cap) : null, r && r.mx != null ? 'highest rating ' + f2(r.mx) : null, r && r.tr != null && r.mt != null ? 'at most ' + r.mt + ' over ' + f2(r.tr) : null].filter(Boolean).join(' · ');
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
        t.regs + ' player' + (t.regs === 1 ? '' : 's') + ' counted (' + (t.regs - t.subs) + ' full-time + ' + t.subs + ' sub' + (t.subs === 1 ? '' : 's') + ', ' + t.rated + ' rated)' + (goalies ? ', ' + goalies + ' goalie' + (goalies === 1 ? '' : 's') + ' not counted' : '') + (cap != null && t.regs > size ? ', more than the ' + size + ' the cap is based on' : '') + '. ' +
        (base ? 'Score ' + delta(t.score, base.score) + ' · Avg ' + delta(t.avg, base.avg) : '') +
      '</p>' +
      (c.hasRules ? '<div class="compliance ' + (c.issues.length ? 'cp-out' : 'cp-ok') + '"><p class="cp-head"><strong>' + (c.issues.length ? '✕ Out of compliance' : '✓ In compliance') + '</strong> <span class="small muted">League rules: ' + esc(ruleText) + '.</span></p>' +
        (c.issues.length ? '<ul class="cp-issues">' + c.issues.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '') + '</div>' : '');
  }

  function renderRows() {
    var rows = state.entries.slice().sort(function (a, b) {
      var ia = info(a), ib = info(b);
      return (a.sub - b.sub) || (ia.goalie - ib.goalie) || ((ib.rating == null ? -1 : ib.rating) - (ia.rating == null ? -1 : ia.rating)) || ia.name.localeCompare(ib.name);
    });
    if (!rows.length) {
      $('rb-rows').innerHTML = '<tr><td colspan="5" class="muted">No players yet. Choose a team above, or add players below.</td></tr>';
    } else {
      $('rb-rows').innerHTML = rows.map(function (e) {
        var i = info(e);
        var change = e.orig ? '' : e.id != null ? '<span class="tag tag-approved">Added</span>' : '<span class="tag tag-warn">Hypothetical</span>';
        var fl = (state.flags || {})[e.key];
        var rr = state.team && state.team.rules;
        if (i.goalie) change += ' <span class="tag tag-goalie">Goalie</span>';
        if (fl === 'over-max') change += ' <span class="tag tag-rejected">Over max rating</span>';
        else if (fl === 'over-top') change += ' <span class="tag tag-warn">Over ' + f2(rr.tr) + '</span>';
        else if (fl === 'exempt') change += ' <span class="tag tag-approved">Exception</span>';
        return '<tr class="' + (i.goalie ? 'row-muted' : '') + '">' +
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
    $('rb-clear').hidden = !state.entries.length && !state.removed.length;
    $('rb-model').value = JSON.stringify({
      team: state.team ? state.team.id : null,
      entries: state.entries.map(function (e) {
        var m = e.id != null ? { id: e.id, jersey: e.jersey, sub: e.sub } : { name: e.name, grade: e.grade, pts: e.pts, jersey: e.jersey, sub: e.sub };
        if (e.goalie) m.goalie = true;
        return m;
      }),
      removed: state.removed.map(function (e) { return e.id; }),
    });
    save();
    renderResults();
  }

  // The model is kept in this browser tab (sessionStorage) so a reload doesn't lose it, and is gone
  // when the tab closes. Nothing is stored on the server.
  var STORE = 'gurha-rb-model';
  function save() {
    try {
      sessionStorage.setItem(STORE, JSON.stringify({ season: D.seasonId, team: state.team ? state.team.id : null, entries: state.entries, removed: state.removed }));
    } catch (e) { /* storage unavailable: the model lasts until the page is left */ }
  }
  function restore() {
    var saved;
    try { saved = JSON.parse(sessionStorage.getItem(STORE) || 'null'); } catch (e) { saved = null; }
    if (!saved || saved.season !== D.seasonId || !Array.isArray(saved.entries)) return false;
    var asked = Number(new URLSearchParams(location.search).get('team')) || null;
    if (asked && asked !== saved.team) return false;
    var ok = function (e) { return e && (e.id != null ? !!PLAYERS[e.id] : (e.pts != null || !!GRADES[e.grade])); };
    state.team = saved.team ? TEAMS[saved.team] || null : null;
    state.entries = saved.entries.filter(ok);
    state.removed = (saved.removed || []).filter(function (e) { return ok(e) && e.id != null; });
    state.entries.concat(state.removed).forEach(function (e) { e.key = nextKey++; });
    if (!state.entries.length && !state.removed.length && !state.team) return false;
    $('rb-team').value = state.team ? String(state.team.id) : '';
    $('rb-restored').hidden = false;
    render();
    return true;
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

  $('rb-clear').addEventListener('click', function () {
    $('rb-team').value = '';
    $('rb-import-result').innerHTML = '';
    $('rb-restored').hidden = true;
    load(null);
    try { history.replaceState(null, '', '/roster-builder'); } catch (e) { /* ignore */ }
  });

  // ---- Import from CSV (read in the browser; nothing is uploaded) ----
  var RI = window.RosterImport;
  var pending = []; // imported rows that need a rating before they can be added
  function teamByName(name) {
    var n = RI.norm(name);
    if (!n) return null;
    for (var id in TEAMS) if (RI.norm(TEAMS[id].name) === n) return TEAMS[id];
    return null;
  }
  function importRows(read, mode) {
    // With no team chosen, a file whose rows all name the same team starts from that team (for its cap and rules).
    var teams = read.rows.map(function (r) { return r.team; }).filter(Boolean);
    var fileTeam = teams.length === read.rows.length && teams.every(function (t) { return RI.norm(t) === RI.norm(teams[0]); }) ? teamByName(teams[0]) : null;
    if (mode === 'replace') {
      if (!state.team && fileTeam) { state.team = fileTeam; $('rb-team').value = String(fileTeam.id); }
      state.entries = [];
      state.removed = [];
    }
    var match = RI.playerMatcher(D.players);
    var res = { matched: 0, hypothetical: 0, dupes: [], ambiguous: [], already: 0 };
    pending = [];
    read.rows.forEach(function (r) {
      var m = match(r, state.team ? state.team.id : null);
      if (m) {
        if (inModel(m.player.id)) { res.dupes.push(r.display); return; }
        state.removed = state.removed.filter(function (e) { return e.id !== m.player.id; });
        var s = state.team ? spotOn(m.player, state.team.id) : null;
        state.entries.push({ key: nextKey++, id: m.player.id, jersey: r.jersey || (s ? s[1] : ''), sub: r.sub, goalie: r.goalie || undefined, orig: !!s });
        if (m.others) res.ambiguous.push(r.display + ' → ' + m.player.n);
        res.matched++;
      } else if (r.pts != null || r.grade) {
        state.entries.push({ key: nextKey++, id: null, name: r.display, grade: r.grade ? r.grade.key : null, pts: r.pts != null ? r.pts : undefined, jersey: r.jersey, sub: r.sub, goalie: r.goalie || undefined, orig: false });
        res.hypothetical++;
      } else {
        pending.push(r);
      }
    });
    // In Replace mode, real players on the team who aren't in the file are listed as taken off.
    if (mode === 'replace' && state.team) {
      original(state.team.id).forEach(function (o) { if (!inModel(o.id)) state.removed.push(o); });
    }
    try { history.replaceState(null, '', state.team ? '/roster-builder?team=' + state.team.id : '/roster-builder'); } catch (e) { /* ignore */ }
    $('rb-restored').hidden = true;
    render();
    renderImport(read, res);
  }
  function gradeOptions() {
    return D.grades.map(function (g) { return '<option value="' + esc(g.key) + '"' + (g.key === 'C2:M' ? ' selected' : '') + '>' + esc(g.label) + ' (' + g.points + ')</option>'; }).join('');
  }
  function renderImport(read, res) {
    var parts = [];
    parts.push('<p class="alert alert-success">Imported ' + (res.matched + res.hypothetical) + ' player' + (res.matched + res.hypothetical === 1 ? '' : 's') + ': ' +
      res.matched + ' found in ' + esc(D.season) + (res.hypothetical ? ', ' + res.hypothetical + ' not listed (added as hypothetical players with the rating from the file)' : '') + '.</p>');
    var notes = [];
    if (res.ambiguous.length) notes.push('More than one listed player has the same name; picked: ' + res.ambiguous.map(esc).join('; ') + '.');
    if (res.dupes.length) notes.push('Already in the roster, skipped: ' + res.dupes.map(esc).join(', ') + '.');
    if (read.skipped.length) notes.push('Skipped rows marked as removed: ' + read.skipped.map(function (x) { return esc(x.name); }).join(', ') + '.');
    if (state.entries.length > 80) notes.push('Only the first 80 players are included in the CSV download.');
    if (notes.length) parts.push('<ul class="small">' + notes.map(function (n) { return '<li>' + n + '</li>'; }).join('') + '</ul>');
    if (pending.length) {
      parts.push('<div class="rb-pending"><p><strong>' + pending.length + ' player' + (pending.length === 1 ? ' isn\'t' : 's aren\'t') + ' listed</strong> and the file has no rating for them. Pick a rating to add each one as a hypothetical player, or leave them out.</p><ul class="rb-pending-list">' +
        pending.map(function (r, i) {
          return '<li><span>' + esc(r.display) + (r.jersey ? ' <span class="muted">#' + esc(r.jersey) + '</span>' : '') + (r.sub ? ' <span class="tag">Sub</span>' : '') + '</span>' +
            '<span class="rb-pending-actions"><label class="sr-hidden" for="rb-pg-' + i + '">Rating for ' + esc(r.display) + '</label><select id="rb-pg-' + i + '" data-pending-grade="' + i + '">' + gradeOptions() + '</select>' +
            '<button type="button" class="btn btn-small" data-pending-add="' + i + '">Add</button></span></li>';
        }).join('') + '</ul><p><button type="button" class="btn btn-small" data-pending-all>Add all with the chosen ratings</button> <button type="button" class="btn btn-small" data-pending-skip>Leave them out</button></p></div>');
    }
    $('rb-import-result').innerHTML = parts.join('');
  }
  function addPending(i) {
    var r = pending[i];
    if (!r) return;
    var sel = document.querySelector('[data-pending-grade="' + i + '"]');
    state.entries.push({ key: nextKey++, id: null, name: r.display, grade: sel ? sel.value : 'C2:M', jersey: r.jersey, sub: r.sub, goalie: r.goalie || undefined, orig: false });
    pending[i] = null;
    var li = sel && sel.closest('li');
    if (li) li.parentNode.removeChild(li);
    if (!pending.some(Boolean)) { var box = document.querySelector('.rb-pending'); if (box) box.parentNode.removeChild(box); }
  }
  if (RI) {
    $('rb-import-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var file = $('rb-file').files && $('rb-file').files[0];
      var out = $('rb-import-result');
      if (!file) { out.innerHTML = '<p class="alert alert-error">Choose a CSV file first.</p>'; return; }
      if (file.size > 1024 * 1024) { out.innerHTML = '<p class="alert alert-error">That file is over 1 MB; a roster CSV should be much smaller.</p>'; return; }
      var mode = (document.querySelector('input[name="rb-mode"]:checked') || {}).value || 'replace';
      var reader = new FileReader();
      reader.onload = function () {
        var read = RI.readRoster(RI.parseCsv(reader.result), D.grades, D.maxPoints);
        if (read.error) { out.innerHTML = '<p class="alert alert-error">' + esc(read.error) + '</p>'; return; }
        importRows(read, mode);
        $('rb-file').value = '';
      };
      reader.onerror = function () { out.innerHTML = '<p class="alert alert-error">The file couldn\'t be read.</p>'; };
      reader.readAsText(file);
    });
    $('rb-import-result').addEventListener('click', function (ev) {
      var t = ev.target;
      if (t.hasAttribute('data-pending-add')) { addPending(Number(t.getAttribute('data-pending-add'))); render(); }
      else if (t.hasAttribute('data-pending-all')) { pending.forEach(function (r, i) { if (r) addPending(i); }); render(); }
      else if (t.hasAttribute('data-pending-skip')) { pending = []; var box = document.querySelector('.rb-pending'); if (box) box.parentNode.removeChild(box); }
    });
  } else {
    $('rb-import').hidden = true;
  }

  if (!restore()) load(D.start);
})();
