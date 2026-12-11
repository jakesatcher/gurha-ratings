'use strict';

// Analytics: the league-insights page for signed-in users, plus a small API.
//   GET  /analytics                 the page (latest snapshot for the selected season)
//   GET  /api/analytics             latest snapshot as JSON (signed-in users; ?season=<id>)
//   POST /api/analytics/refresh     recompute from live ratings and save a new snapshot (admins only;
//                                   CSRF token in the `_csrf` field or the `X-CSRF-Token` header)
const express = require('express');
const db = require('../db');
const analytics = require('../lib/analytics');
const { audit } = require('../lib/audit');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

async function seasonFor(req) {
  const id = Number(req.query.season || (req.body && req.body.season_id));
  if (Number.isInteger(id) && id > 0) return db.one('SELECT id, name FROM seasons WHERE id = $1', [id]);
  return req.season || null;
}

// JSON inside <script type="application/json">: escape "<" so the data can never close the tag.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').split(LS).join('\\u2028').split(PS).join('\\u2029');

router.get('/analytics', requireAuth, async (req, res) => {
  const season = await seasonFor(req);
  const snap = season ? await analytics.latest(season.id) : null;
  res.render('analytics/index', {
    title: 'Analytics',
    viewSeason: season,
    snap,
    dataJson: snap ? jsonForScript(snap.data) : null,
  });
});

router.get('/api/analytics', requireAuth, async (req, res) => {
  const season = await seasonFor(req);
  if (!season) return res.status(404).json({ error: 'No season.' });
  const snap = await analytics.latest(season.id);
  if (!snap) return res.status(404).json({ error: `No analytics yet for ${season.name}. An admin can create them with POST /api/analytics/refresh.` });
  res.json({ season: { id: season.id, name: season.name }, updatedAt: snap.created_at, updatedBy: snap.created_by_name, data: snap.data });
});

router.post('/api/analytics/refresh', requireAdmin, async (req, res) => {
  const season = await seasonFor(req);
  const wantsJson = req.is('application/json') || (req.get('accept') || '').includes('application/json');
  if (!season) {
    if (wantsJson) return res.status(404).json({ error: 'No season.' });
    req.flash('error', 'Create a season first.');
    return res.redirect('/analytics');
  }
  const started = Date.now();
  const snap = await analytics.refresh(season.id, req.user.id);
  const o = snap.data.overall;
  await audit(req.user.id, 'analytics_refreshed', 'season', season.id, { snapshot_id: snap.id, players: o.players, ratings: o.ratings });
  if (wantsJson) {
    return res.json({ ok: true, season: { id: season.id, name: season.name }, updatedAt: snap.created_at, ms: Date.now() - started, summary: { players: o.players, rated: o.rated, ratings: o.ratings, teams: o.teams } });
  }
  req.flash('success', `Analytics updated for ${season.name}: ${o.players} players, ${o.ratings} ratings.`);
  res.redirect(`/analytics?season=${season.id}`);
});

module.exports = router;
