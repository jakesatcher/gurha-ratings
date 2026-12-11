/* League insights (Analytics page). Draws the latest analytics snapshot embedded in the page as
   <script type="application/json" id="data">. Adapted from the GURHA league-insights page: leagues,
   level bands and the points scale now come from the data instead of being fixed. */
(function () {
  'use strict';
  var el = document.getElementById('data');
  var view = document.getElementById('view');
  if (!el || !view) return;
  var D = JSON.parse(el.textContent);
  var M = D.meta;
  var MAX = M.maxPoints;
  var LG = M.order;
  var SEASON = M.season;

  var LEVEL_COL = { BEG: 'var(--mute)', D2: 'var(--orng)', D1: 'var(--teal)', C2: 'var(--blue)', 'C1/B2': 'var(--red)', 'B1/A2': 'var(--both)', A: 'var(--gold)', none: 'var(--line)' };
  var SPARE = ['var(--orng)', 'var(--teal)', 'var(--blue)', 'var(--red)', 'var(--gold)', 'var(--mute)'];
  var NAME = {}, SLUG = {}, COL = {};
  LG.forEach(function (l, i) {
    var lg = D.leagues[l];
    NAME[l] = lg.name;
    SLUG[l] = lg.slug;
    COL[l] = (lg.level && LEVEL_COL[lg.level]) || SPARE[i % SPARE.length];
  });
  var LV = M.levels;
  var LVN = { BEG: 'Beginner', none: 'Not yet rated' };
  var lvc = function (l) { return LEVEL_COL[l] || 'var(--line)'; };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var f2 = function (v) { return v == null ? '–' : Number(v).toFixed(2); };
  var pct = function (a, b) { return b ? Math.round(a / b * 100) + '%' : '–'; };
  var tag = function (l) { return '<span class="tag" style="--k:' + COL[l] + '">' + esc(NAME[l]) + '</span>'; };
  var pair = function (a, b) { return D.pairs[a + '|' + b] || D.pairs[b + '|' + a] || 0; };
  var maxOf = function (arr, dflt) { return arr.length ? Math.max.apply(null, arr) : dflt; };
  var mix = function (lv, big) {
    var keys = LV.filter(function (k) { return lv[k]; });
    var t = LV.reduce(function (a, k) { return a + (lv[k] || 0); }, 0);
    return '<div class="mix' + (big ? ' big' : '') + '" role="img" aria-label="' + esc(keys.map(function (k) { return (LVN[k] || k) + ' ' + lv[k]; }).join(', ')) + '">' +
      keys.map(function (k) { return '<i class="' + (k === 'none' ? 'nr' : '') + '" style="flex:' + lv[k] + ';background:' + lvc(k) + '" title="' + esc(LVN[k] || k) + ': ' + lv[k] + '">' + (big && lv[k] / t > 0.06 ? lv[k] : '') + '</i>'; }).join('') + '</div>';
  };
  var mixKey = function (lv) {
    return '<div class="key">' + LV.filter(function (k) { return !lv || lv[k]; }).map(function (k) { return '<span><i style="background:' + lvc(k) + '"></i>' + esc(LVN[k] || k) + (lv ? ' · ' + lv[k] : '') + '</span>'; }).join('') + '</div>';
  };
  var wmean = function (ps) {
    var r = ps.filter(function (p) { return p.a != null; });
    var n = r.reduce(function (s, p) { return s + p.c; }, 0);
    return {
      wavg: n ? r.reduce(function (s, p) { return s + p.a * p.c; }, 0) / n : null,
      avg: r.length ? r.reduce(function (s, p) { return s + p.a; }, 0) / r.length : null,
      ratings: n, rated: r.length,
    };
  };
  var fig = function (v, t, k) { return '<div class="fig"' + (k ? ' style="border-color:' + k + '"' : '') + '><b' + (k ? ' style="color:' + k + '"' : '') + '>' + v + '</b><span>' + t + '</span></div>'; };

  function teamTable(teams, grouped) {
    var h = '<div class="scroll"><table class="stack"><thead><tr><th>Team</th><th class="num">Players</th><th class="num">Crossover</th><th class="num">Weighted avg</th><th class="num">Simple avg</th><th class="num">Ratings</th><th>Level mix</th></tr></thead><tbody>';
    (grouped ? LG : [null]).forEach(function (l) {
      var ts = teams.filter(function (t) { return !l || t.league === l; }).sort(function (a, b) { return (b.wavg || 0) - (a.wavg || 0); });
      if (l) h += '<tr class="grp" style="--k:' + COL[l] + '"><td colspan="7">' + esc(NAME[l]) + ' league · ' + ts.length + ' team' + (ts.length === 1 ? '' : 's') + '</td></tr>';
      h += ts.map(function (t) {
        return '<tr><td class="nm" data-l="Team">' + esc(t.name) + (t.subs ? '<small>incl. ' + t.subs + ' sub' + (t.subs > 1 ? 's' : '') + '</small>' : '') + '</td><td class="num" data-l="Players">' + t.players + '</td><td class="num" data-l="Crossover">' + t.x + '</td><td class="num" data-l="Weighted avg"><b>' + f2(t.wavg) + '</b></td><td class="num sm" data-l="Simple avg">' + f2(t.avg) + '</td><td class="num sm" data-l="Ratings">' + t.ratings + '</td><td data-l="Level mix">' + mix(t.levels) + '</td></tr>';
      }).join('');
    });
    return h + '</tbody></table></div>';
  }

  function matrix() {
    var m = '<div></div>' + LG.map(function (l) { return '<div class="h" style="color:' + COL[l] + '">' + esc(NAME[l]) + '</div>'; }).join('');
    LG.forEach(function (a) {
      m += '<div class="rh" style="color:' + COL[a] + '">' + esc(NAME[a]) + '</div>';
      LG.forEach(function (b) {
        if (a === b) { m += '<div class="dg"><b>' + D.leagues[a].players + '</b><small>players</small></div>'; return; }
        var n = pair(a, b), small = Math.min(D.leagues[a].players, D.leagues[b].players), p = small ? n / small : 0;
        m += '<div style="background:color-mix(in srgb,var(--both) ' + (Math.round(Math.min(p / 0.25, 1) * 85) + 4) + '%,var(--panel));color:' + (p > 0.13 ? '#fff' : 'var(--ink)') + '"><b>' + n + '</b><small>' + Math.round(p * 100) + '%</small></div>';
      });
    });
    return '<div class="scroll"><div class="mx" style="grid-template-columns:5em repeat(' + LG.length + ',minmax(0,1fr))" role="img" aria-label="Matrix of players shared between each pair of leagues">' + m + '</div></div>';
  }

  function venn(l, o) {
    var A = D.leagues[l].players, B = D.leagues[o].players, S = pair(l, o);
    var k = 150 / Math.sqrt(Math.max(A, B, 1)), r1 = Math.max(Math.sqrt(A) * k, 70), r2 = Math.max(Math.sqrt(B) * k, 70);
    var ov = Math.max(56, Math.min(r1, r2) * 2 * Math.min(S / Math.max(1, Math.min(A, B)) * 2.2, 0.9));
    var W = 560, c1 = 40 + r1 + (W - 80 - (r1 + r2 + r1 + r2 - ov)) / 2, c2 = c1 + r1 + r2 - ov, mid = (c2 - r2 + c1 + r1) / 2;
    var lx = (c1 - r1 + c2 - r2) / 2, rx = (c1 + r1 + c2 + r2) / 2;
    return '<svg viewBox="0 0 ' + W + ' 380" role="img" aria-label="' + esc(NAME[l]) + ' ' + (A - S) + ' only, ' + S + ' shared, ' + esc(NAME[o]) + ' ' + (B - S) + ' only">' +
      '<circle cx="' + c1 + '" cy="210" r="' + r1 + '" fill="color-mix(in srgb,' + COL[l] + ' 12%,transparent)" stroke="' + COL[l] + '" stroke-width="4"/>' +
      '<circle cx="' + c2 + '" cy="210" r="' + r2 + '" fill="color-mix(in srgb,' + COL[o] + ' 12%,transparent)" stroke="' + COL[o] + '" stroke-width="4"/>' +
      '<text x="' + (c1 - r1 * 0.35) + '" y="' + (210 - r1 - 14) + '" text-anchor="middle" font-size="24" font-weight="700" fill="' + COL[l] + '">' + esc(NAME[l]) + ' · ' + A + '</text>' +
      '<text x="' + (c2 + r2 * 0.35) + '" y="' + (210 - r2 - 14) + '" text-anchor="middle" font-size="24" font-weight="700" fill="' + COL[o] + '">' + esc(NAME[o]) + ' · ' + B + '</text>' +
      '<text x="' + lx + '" y="222" text-anchor="middle" font-size="52" font-weight="700" fill="var(--ink)">' + (A - S) + '</text>' +
      '<text x="' + lx + '" y="246" text-anchor="middle" font-size="17" fill="var(--mute)">' + esc(NAME[l]) + ' only</text>' +
      '<text x="' + mid + '" y="222" text-anchor="middle" font-size="52" font-weight="700" fill="var(--both)">' + S + '</text>' +
      '<text x="' + mid + '" y="246" text-anchor="middle" font-size="17" fill="var(--mute)">both</text>' +
      '<text x="' + rx + '" y="222" text-anchor="middle" font-size="52" font-weight="700" fill="var(--ink)">' + (B - S) + '</text>' +
      '<text x="' + rx + '" y="246" text-anchor="middle" font-size="17" fill="var(--mute)">' + esc(NAME[o]) + ' only</text></svg>';
  }

  // Smoothed distribution of player averages (Gaussian kernel density). Null with fewer than 2 players.
  function kde(sc) {
    var n = sc.length;
    if (n < 2) return null;
    var m = sc.reduce(function (a, b) { return a + b; }, 0) / n;
    var sd = Math.sqrt(sc.reduce(function (a, b) { return a + (b - m) * (b - m); }, 0) / (n - 1));
    var bw = Math.max(1.06 * sd * Math.pow(n, -0.2), 0.45);
    var xs = [];
    for (var x = 0; x <= MAX + 0.001; x += 0.1) xs.push(x);
    var ys = xs.map(function (x) { return sc.reduce(function (a, v) { return a + Math.exp(-Math.pow((x - v) / bw, 2) / 2); }, 0) / (n * bw * Math.sqrt(2 * Math.PI)); });
    var s2 = sc.slice().sort(function (a, b) { return a - b; });
    var med = n % 2 ? s2[(n - 1) / 2] : (s2[n / 2 - 1] + s2[n / 2]) / 2;
    return { xs: xs, ys: ys, m: m, sd: sd, med: med, n: n };
  }
  var noCurve = function (n) { return '<div class="bell"><p>' + (n ? n + ' rated player' + (n === 1 ? '' : 's') + ': too few to draw a curve.' : 'No rated players yet.') + '</p></div>'; };

  function bell(l, K, ymax, o) {
    o = o || {};
    if (!K) return noCurve(o.n || 0);
    var W = o.W || 300, H = o.H || 96, fs = o.fs || 15;
    var px = function (x) { return 6 + x / MAX * (W - 12); }, py = function (y) { return H - y / ymax * (H - fs - 2); };
    var line = function (k) { return k.xs.map(function (x, i) { return px(x).toFixed(1) + ',' + py(k.ys[i]).toFixed(1); }).join(' '); };
    var pts = line(K), c = COL[l];
    var ticks = o.ticks || [0, 5, 10, 15, MAX].filter(function (t, i, a) { return t <= MAX && a.indexOf(t) === i; });
    var s = '<div class="bell"' + (o.flat ? ' style="border:0;margin:0;padding:0"' : '') + '><svg viewBox="0 0 ' + W + ' ' + (H + fs * 2 + 2) + '" role="img" aria-label="Distribution of ' + K.n + ' ' + esc(o.who || NAME[l] + ' player') + ' averages: mean ' + f2(K.m) + ', standard deviation ' + K.sd.toFixed(2) + '" style="font-size:' + fs + 'px">' +
      '<rect x="' + px(Math.max(0, K.m - K.sd)) + '" y="4" width="' + (px(Math.min(MAX, K.m + K.sd)) - px(Math.max(0, K.m - K.sd))) + '" height="' + (H - 4) + '" fill="color-mix(in srgb,' + c + ' 8%,transparent)"/>' +
      '<polygon points="' + px(0) + ',' + H + ' ' + pts + ' ' + px(MAX) + ',' + H + '" fill="color-mix(in srgb,' + c + ' 28%,transparent)"/>';
    if (o.ghost) s += '<polyline points="' + line(o.ghost) + '" fill="none" stroke="var(--mute)" stroke-width="1.5" stroke-dasharray="2 3" stroke-linejoin="round"/>';
    s += '<polyline points="' + pts + '" fill="none" stroke="' + c + '" stroke-width="2.2" stroke-linejoin="round"/>';
    if (o.ghost) {
      var G = o.ghost, right = K.m >= G.m;
      s += '<line x1="' + px(G.m) + '" x2="' + px(G.m) + '" y1="2" y2="' + H + '" stroke="var(--mute)" stroke-width="1.6" stroke-dasharray="2 3"/>' +
        '<line x1="' + px(K.m) + '" x2="' + px(K.m) + '" y1="2" y2="' + H + '" stroke="' + c + '" stroke-width="2"/>' +
        '<text x="' + (px(K.m) + (right ? 4 : -4)) + '" y="' + (fs - 1) + '" text-anchor="' + (right ? 'start' : 'end') + '" style="fill:' + c + ';font-weight:600;font-size:inherit">' + f2(K.m) + '</text>' +
        '<text x="' + (px(G.m) + (right ? -4 : 4)) + '" y="' + (fs - 1) + '" text-anchor="' + (right ? 'end' : 'start') + '" style="font-size:inherit">' + f2(G.m) + '</text>';
    } else {
      var late = K.m > MAX * 0.73;
      s += '<line x1="' + px(K.m) + '" x2="' + px(K.m) + '" y1="2" y2="' + H + '" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="4 3"/>' +
        '<text x="' + (px(K.m) + (late ? -4 : 4)) + '" y="' + (fs - 1) + '" text-anchor="' + (late ? 'end' : 'start') + '" style="fill:var(--ink);font-weight:600;font-size:inherit">mean ' + f2(K.m) + '</text>';
    }
    if (o.pts) {
      var st = {}, r = 4.3;
      s += o.pts.map(function (pv) {
        var v = pv[0], lv = pv[1], k = Math.round(v / 0.25);
        st[k] = (st[k] || 0) + 1;
        return '<circle cx="' + px(v).toFixed(1) + '" cy="' + (H - r - 1 - (st[k] - 1) * (r * 2 + 0.6)) + '" r="' + r + '" fill="' + lvc(lv || 'none') + '" stroke="var(--panel)" stroke-width="1.2"><title>' + f2(v) + ' · ' + esc(lv) + '</title></circle>';
      }).join('');
    }
    s += M.bands.map(function (b) { return '<rect x="' + px(b[0]) + '" y="' + (H + 3) + '" width="' + Math.max(0, px(b[1]) - px(b[0]) - 1) + '" height="' + Math.round(fs / 3) + '" fill="' + lvc(b[2]) + '"/>'; }).join('');
    s += ticks.map(function (t) { return '<text x="' + px(t) + '" y="' + (H + fs * 1.7) + '" style="font-size:inherit" text-anchor="' + (t === 0 ? 'start' : t === MAX ? 'end' : 'middle') + '">' + t + '</text>'; }).join('');
    s += '</svg>' + (o.cap === false ? '' : '<p>' + K.n + ' rated players · SD ' + K.sd.toFixed(2) + ' · median ' + f2(K.med) + '.' + (o.cap || ' Shaded band is ±1 SD.') + '</p>') + '</div>';
    return s;
  }

  // "Each league steps up about two points on average": the mean gap between neighbouring leagues'
  // weighted averages, lowest league first. Falls back to a plain heading when it can't be worked out.
  function stepHeadline() {
    var avgs = LG.map(function (l) { return D.leagues[l].wavg; }).filter(function (v) { return v != null; });
    if (avgs.length < 2) return 'How the leagues compare';
    var step = (avgs[avgs.length - 1] - avgs[0]) / (avgs.length - 1);
    if (!(step > 0.25)) return 'How the leagues compare';
    var half = Math.round(step * 2) / 2;
    var WORDS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    var said = half === Math.floor(half) && WORDS[half] ? WORDS[half] : (half < 1 ? 'half a' : String(half));
    return 'Each league steps up about ' + said + ' point' + (half === 1 || half < 1 ? '' : 's') + ' on average';
  }

  function allView() {
    var KD = {};
    LG.forEach(function (l) { KD[l] = kde(D.leagues[l].scores); });
    var ymax = maxOf([].concat.apply([], LG.map(function (l) { return KD[l] ? KD[l].ys : []; })), 1) * 1.08;
    var O = D.overall;
    var bestPair = null;
    Object.keys(D.pairs).forEach(function (k) { if (!bestPair || D.pairs[k] > D.pairs[bestPair]) bestPair = k; });
    var pairText = bestPair ? ' Crossover is concentrated between ' + esc(NAME[bestPair.split('|')[0]]) + ' and ' + esc(NAME[bestPair.split('|')[1]]) + ', which share ' + D.pairs[bestPair] + ' players.' : '';
    var byShare = LG.slice().sort(function (a, b) { return D.leagues[b].x.players / (D.leagues[b].players || 1) - D.leagues[a].x.players / (D.leagues[a].players || 1); });
    var maxShare = maxOf(LG.map(function (l) { return D.leagues[l].x.players / (D.leagues[l].players || 1); }), 0) || 1;
    return '<section class="band"><div class="wrap hero"><div><p class="kicker">All leagues · ' + esc(SEASON) + '</p>' +
      '<h1>' + O.players + ' players on ' + O.teams + ' teams, and ' + O.multi + ' of them skate in more than one league</h1>' +
      '<p class="lede">' + O.rated + ' players have at least one rating, from ' + O.ratings + ' ratings in all.' + pairText + '</p>' +
      '<div class="figs">' + fig(O.players, 'players') + fig(O.teams, 'teams in ' + LG.length + ' league' + (LG.length === 1 ? '' : 's')) + fig(O.ratings, 'ratings on ' + O.rated + ' players') + fig(f2(O.wavg), 'weighted avg · ' + f2(O.avg) + ' simple') + fig(O.multi, 'in 2+ leagues (' + pct(O.multi, O.players) + ')', 'var(--both)') + '</div></div>' +
      '<div class="box"><h3>Every player by level</h3><p class="sub" style="margin-bottom:12px">Assigned level from each player’s ' + esc(SEASON) + ' average.</p>' + mix(O.levels, true) + mixKey(O.levels) + '</div></div></section>' +

      '<section class="band alt"><div class="wrap"><h2>' + stepHeadline() + '</h2>' +
      '<p class="sub">Open a league for its teams and crossover players. Averages are out of ' + MAX + '. Each curve shows how that league’s player averages spread across the 0 to ' + MAX + ' scale, on the same axis so the leagues line up; the strip under it marks each level’s range.</p>' +
      '<div class="lc">' + LG.map(function (l) {
        var s = D.leagues[l];
        return '<a href="#' + SLUG[l] + '" style="--k:' + COL[l] + '"><h3>' + esc(NAME[l]) + '</h3><dl><dt>Players</dt><dd>' + s.players + '</dd><dt>Teams</dt><dd>' + s.teams.length + '</dd><dt>Weighted avg</dt><dd>' + f2(s.wavg) + '</dd><dt>Simple avg</dt><dd>' + f2(s.avg) + '</dd><dt>Also play elsewhere</dt><dd>' + s.x.players + ' (' + pct(s.x.players, s.players) + ')</dd></dl>' + mix(s.levels) + bell(l, KD[l], ymax, { n: s.rated }) + '</a>';
      }).join('') + '</div>' + mixKey() + '</div></section>' +

      '<section class="band"><div class="wrap"><h2>Team ratings by league</h2><p class="sub">Every team, ranked within its league by weighted average. Crossover counts players on the team who also play in another league.</p>' + teamTable(D.teams, true) + '</div></section>' +

      (LG.length > 1 ? '<section class="band alt"><div class="wrap"><div class="two">' +
        '<div><h2>Players shared by each pair of leagues</h2><p class="sub">Shading shows the share of the smaller league’s players. The diagonal is each league’s total.</p><div class="box">' + matrix() + '</div></div><div>' +
        '<h3>Share of each league’s players who play elsewhere</h3><p class="sub">At least one other league.</p>' +
        byShare.map(function (l) { var s = D.leagues[l]; return '<div class="bar" style="--k:' + COL[l] + '"><div class="lab">' + tag(l) + '<span>' + s.x.players + ' of ' + s.players + ' players</span></div><div class="track"><div class="fill" style="width:' + (s.players ? s.x.players / s.players / maxShare * 100 : 0) + '%"></div></div><div class="n">' + pct(s.x.players, s.players) + '</div></div>'; }).join('') +
        '<h3 style="margin-top:28px">Every crossover combination</h3><p class="sub">Players in exactly these leagues and no others. ' +
        Object.keys(O.bycount).filter(function (k) { return k > 1; }).map(function (k) { return O.bycount[k] + ' play in ' + k; }).join(', ') + '.</p>' +
        (D.combos.length ? D.combos.map(function (c) { return '<div class="bar" style="--k:var(--both)"><div class="lab dots">' + LG.map(function (l) { return '<span class="' + (c[0].indexOf(l) >= 0 ? 'on' : '') + '" style="--k:' + COL[l] + '">' + esc(NAME[l]) + '</span>'; }).join('') + '</div><div class="track"><div class="fill" style="width:' + (c[1] / D.combos[0][1] * 100) + '%;background:var(--ink)"></div></div><div class="n">' + c[1] + '</div></div>'; }).join('') : '<p class="sub">No players are in more than one league.</p>') +
        '</div></div></div></section>' : '');
  }

  function leagueView(l) {
    var s = D.leagues[l];
    var teams = D.teams.filter(function (t) { return t.league === l; });
    var xs = D.xplayers.filter(function (p) { return p.tm.some(function (t) { return t[1] === l; }); });
    var partnerKeys = Object.keys(s.partners).sort(function (a, b) { return s.partners[b] - s.partners[a]; });
    var partner = partnerKeys[0] || null;
    var best = teams.slice().sort(function (a, b) { return (b.wavg || 0) - (a.wavg || 0); })[0];
    var pairs = {};
    xs.forEach(function (p) {
      var here = p.tm.filter(function (t) { return t[1] === l; }), there = p.tm.filter(function (t) { return t[1] !== l; });
      here.forEach(function (h) { there.forEach(function (t) { var k = h[0] + '|' + t[0]; (pairs[k] = pairs[k] || { h: h[0], t: t[0], ol: t[1], ps: [] }).ps.push(p); }); });
    });
    var PL = Object.keys(pairs).map(function (k) { var x = pairs[k], w = wmean(x.ps); return { h: x.h, t: x.t, ol: x.ol, ps: x.ps, wavg: w.wavg, avg: w.avg, ratings: w.ratings }; })
      .sort(function (a, b) { return b.ps.length - a.ps.length || (b.wavg || 0) - (a.wavg || 0); });
    var pmax = maxOf(PL.map(function (x) { return x.ps.length; }), 1);
    var xl = xs.reduce(function (a, p) { a[p.lv || 'none'] = (a[p.lv || 'none'] || 0) + 1; return a; }, {});
    var ranked = xs.slice().sort(function (a, b) { return (b.a == null ? -1 : b.a) - (a.a == null ? -1 : a.a) || a.n.localeCompare(b.n); });
    var rk = 0, prev;
    var tl = function (ts) { return ts.map(function (t) { return esc(t[0]) + (t[2] ? ' <small style="display:inline">(sub)</small>' : ''); }).join(', '); };
    var rows = ranked.map(function (p, i) {
      if (p.a !== prev) { rk = i + 1; prev = p.a; }
      var here = p.tm.filter(function (t) { return t[1] === l; }), there = p.tm.filter(function (t) { return t[1] !== l; });
      return '<tr><td class="rk" data-l="Rank">' + (p.a == null ? '–' : rk) + '</td><td class="nm" data-l="Player">' + esc(p.n) + '<small>' + [p.j ? '#' + esc(p.j) : '', esc(p.pos)].filter(Boolean).join(' · ') + '</small></td><td data-l="' + esc(NAME[l]) + ' team">' + tl(here) + '</td><td data-l="Also plays">' +
        there.map(function (t) { return tag(t[1]) + ' ' + esc(t[0]) + (t[2] ? ' <small style="display:inline">(sub)</small>' : ''); }).join('<br>') + '</td><td data-l="Level">' +
        (p.lv ? '<span class="tag" style="--k:' + lvc(p.lv) + '">' + esc(p.lv) + '</span>' : '<span class="sm">Not yet rated</span>') + '</td><td class="num" data-l="Avg"><b>' + f2(p.a) + '</b></td><td class="num sm" data-l="Ratings">' + p.c + '</td></tr>';
    }).join('');
    var xw = wmean(xs);
    var LK = kde(s.scores);
    var TK = teams.slice().sort(function (a, b) { return (b.wavg || 0) - (a.wavg || 0); }).map(function (t) { return [t, kde(t.scores)]; });
    var tymax = maxOf([].concat.apply(LK ? LK.ys : [], TK.map(function (x) { return x[1] ? x[1].ys : []; })), 1) * 1.08;
    // Ticks where each level starts (and the ends), skipping any too close to the previous one.
    var bandTicks = [0].concat(M.bands.slice(1).map(function (b) { return b[0]; })).concat([MAX])
      .filter(function (t, i, a) { return a.indexOf(t) === i; })
      .filter(function (t, i, a) { return i === 0 || t - a[i - 1] >= MAX / 25 || t === MAX; })
      .filter(function (t, i, a) { return t !== MAX || i === 0 || MAX - a[i - 1] >= MAX / 25; });
    var partnerMax = maxOf(partnerKeys.map(function (o) { return s.partners[o]; }), 1);

    return '<section class="band"><div class="wrap"><div><p class="kicker" style="color:' + COL[l] + '">' + esc(NAME[l]) + ' league · ' + esc(SEASON) + '</p>' +
      '<h1>' + s.x.players + ' of ' + esc(NAME[l]) + '’s ' + s.players + ' players also skate in another league</h1>' +
      '<p class="lede">' + esc(NAME[l]) + ' has ' + teams.length + ' team' + (teams.length === 1 ? '' : 's') + '.' +
      (partner ? ' Its closest link is ' + esc(NAME[partner]) + ', which shares ' + s.partners[partner] + ' players.' : '') +
      (best && best.wavg != null ? ' ' + esc(best.name) + ' has the league’s highest weighted average at ' + f2(best.wavg) + '.' : '') + '</p>' +
      '<div class="figs">' + fig(s.players, 'players, incl. subs') + fig(teams.length, 'teams') + fig(s.ratings, 'ratings on ' + s.rated + ' players') + fig(f2(s.wavg), 'weighted avg · ' + f2(s.avg) + ' simple', COL[l]) + fig(s.x.players, 'play elsewhere (' + pct(s.x.players, s.players) + ')', 'var(--both)') + '</div></div></div></section>' +

      '<section class="band alt"><div class="wrap"><h2>How ratings spread across ' + esc(NAME[l]) + '</h2>' +
      '<p class="sub">Player averages from 0 to ' + MAX + ', each rated player counted once. The strip under each axis marks the level ranges.</p>' +
      '<div class="box">' + bell(l, LK, LK ? maxOf(LK.ys, 1) * 1.08 : 1, { W: 900, H: 170, fs: 13, flat: 1, ticks: bandTicks, n: s.rated, cap: ' Shaded band is ±1 SD; ticks mark where each level starts.' }) + '</div>' +
      '<h3 style="margin-top:32px">By team</h3><p class="sub" style="margin-bottom:0">Same scale for every team, ranked by weighted average. Each chart shows the team’s curve and mean against the whole league’s, and the numbers at the top are the two means. Each dot is one rated player at their average, colored by their assigned level.</p>' +
      '<div class="lg"><span><i style="border-color:' + COL[l] + '"></i>Team curve and mean</span><span><i style="border-color:var(--mute);border-top-style:dotted"></i>' + esc(NAME[l]) + ' league curve and mean (' + f2(LK ? LK.m : null) + ')</span><span><i style="width:10px;height:10px;border:0;border-radius:50%;background:var(--mute);vertical-align:-1px"></i>Player, colored by level</span></div>' +
      '<div class="tg">' + TK.map(function (x) {
        var t = x[0], k = x[1];
        return '<div><h4>' + esc(t.name) + '</h4><p class="m"><b>' + f2(t.wavg) + '</b> weighted · ' + f2(t.avg) + ' simple · ' + t.rated + ' rated' + (t.subs ? ' (incl. ' + t.subs + ' sub' + (t.subs > 1 ? 's' : '') + ')' : '') + '</p>' +
          bell(l, k, tymax, { flat: 1, ghost: LK, pts: t.pts, who: t.name + ' player', cap: false, n: t.rated }) + (k ? '<p class="m" style="margin:4px 0 0">SD ' + k.sd.toFixed(2) + ' · median ' + f2(k.med) + '</p>' : '') + '</div>';
      }).join('') + '</div></div></section>' +

      (partner ? '<section class="band"><div class="wrap two" style="align-items:center"><div class="box venn"><h3>' + esc(NAME[l]) + ' and ' + esc(NAME[partner]) + '</h3><p class="sub" style="margin:0">Its biggest overlap. Circles are roughly sized by players.</p>' + venn(l, partner) + '</div>' +
        '<div><h2>Where ' + esc(NAME[l]) + '’s crossover players also play</h2><p class="sub">' + s.x.players + ' players. Someone in three leagues counts once in each.</p>' +
        partnerKeys.map(function (o) { var n = s.partners[o]; return '<div class="bar" style="--k:' + COL[o] + '"><div class="lab">' + tag(o) + '<span>' + pct(n, s.players) + ' of ' + esc(NAME[l]) + '</span></div><div class="track"><div class="fill" style="width:' + (n / partnerMax * 100) + '%"></div></div><div class="n">' + n + '</div></div>'; }).join('') +
        '</div></div></section>' : '') +

      '<section class="band alt"><div class="wrap"><h2>' + esc(NAME[l]) + ' teams</h2><p class="sub">Ranked by weighted average, out of ' + MAX + '. Crossover counts players on the team who also play in another league.</p>' + teamTable(teams, false) +
      '<div class="two" style="margin-top:28px"><div><h3>League level mix</h3><p class="sub" style="margin-bottom:12px">Assigned level of all ' + s.players + ' ' + esc(NAME[l]) + ' players.</p>' + mix(s.levels, true) + mixKey(s.levels) + '</div><div></div></div></div></section>' +

      (xs.length ? '<section class="band"><div class="wrap two"><div><h2>Crossover vs the rest</h2><h3 style="margin-top:14px">Average rating, crossover vs not</h3><p class="sub">Weighted, with the simple average beside it.</p>' +
        '<div class="sl"><div>' + esc(NAME[l]) + ' only<small>' + s.solo.rated + ' rated</small></div><div class="track"><div class="fill" style="width:' + ((s.solo.wavg || 0) / MAX * 100) + '%;background:' + COL[l] + '"></div></div><div class="n">' + f2(s.solo.wavg) + ' <em>· ' + f2(s.solo.avg) + '</em></div></div>' +
        '<div class="sl"><div>Also elsewhere<small>' + s.x.rated + ' rated</small></div><div class="track"><div class="fill" style="width:' + ((s.x.wavg || 0) / MAX * 100) + '%;background:var(--both)"></div></div><div class="n">' + f2(s.x.wavg) + ' <em>· ' + f2(s.x.avg) + '</em></div></div>' +
        '<h3 style="margin-top:28px">Crossover players by level</h3>' + mix(xl, true) + mixKey(xl) + '</div>' +
        '<div><h2>Team pairings</h2><p class="sub">A ' + esc(NAME[l]) + ' team and another league’s team that share players. Averages weight each player by their number of ratings.</p>' +
        PL.map(function (x) { return '<div class="bar" style="--k:' + COL[x.ol] + '"><div class="lab"><span>' + esc(x.h) + '</span><span style="color:var(--mute)">+</span>' + tag(x.ol) + '<span>' + esc(x.t) + '</span><span class="wavg">' + (x.wavg == null ? 'No ratings yet' : '<b>' + f2(x.wavg) + '</b> · ' + f2(x.avg) + ' simple · ' + x.ratings + ' rating' + (x.ratings === 1 ? '' : 's')) + '</span></div><div class="track"><div class="fill" style="width:' + (x.ps.length / pmax * 100) + '%"></div></div><div class="n">' + x.ps.length + '</div></div>'; }).join('') +
        '</div></div></section>' +

        '<section class="band alt"><div class="wrap"><h2>' + esc(NAME[l]) + ' players who also play elsewhere</h2><p class="sub">' + xs.length + ' players, ranked by ' + esc(SEASON) + ' average out of ' + MAX + '; ties share a rank. Together: ' + f2(xw.wavg) + ' weighted, ' + f2(xw.avg) + ' simple, across ' + xw.ratings + ' ratings.</p>' +
        '<div class="scroll"><table class="stack"><thead><tr><th>Rank</th><th>Player</th><th>' + esc(NAME[l]) + ' team</th><th>Also plays</th><th>Level</th><th class="num">Avg</th><th class="num">Ratings</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<p class="note">A player’s level usually comes from rounding their average, but the rating committee can set a final level, so a few levels, such as some goalies’, don’t match the average.</p></div></section>' : '');
  }

  var tabs = document.getElementById('tabs');
  if (tabs) {
    tabs.innerHTML = '<a href="#all">All Leagues</a>' + LG.map(function (l) { return '<a href="#' + SLUG[l] + '" style="--k:' + COL[l] + '">' + esc(NAME[l]) + '</a>'; }).join('');
  }
  function route() {
    var h = location.hash.slice(1).toLowerCase();
    var l = LG.filter(function (x) { return SLUG[x] === h; })[0];
    view.innerHTML = l ? leagueView(l) : allView();
    if (tabs) {
      tabs.querySelectorAll('a').forEach(function (a) {
        if (a.getAttribute('href') === '#' + (l ? SLUG[l] : 'all')) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      });
    }
    document.title = (l ? NAME[l] + ' · ' : '') + 'League insights · GURHA Ratings · Credit: Andrew Motter';
  }
  window.addEventListener('hashchange', function () { route(); window.scrollTo(0, 0); });
  route();
})();
