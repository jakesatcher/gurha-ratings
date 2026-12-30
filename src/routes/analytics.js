'use strict';

// Analytics: the league-insights page for signed-in users, plus a small API. Each admin update saves a
// snapshot; a season can have many, and `?update=<id>` names one of them.
//   GET  /analytics?update=<id>     the page for that update
//   GET  /analytics[?season=<id>]   redirects to the season's latest update (or says there is none yet)
//   GET  /api/analytics             an update as JSON (signed-in users; ?update=<id>, else the latest for
//                                   ?season=<id> or the selected season)
//   GET  /api/analytics/updates     the season's updates, newest first (?season=<id>)
//   POST /api/analytics/refresh     recompute from live ratings and save a new update (admins only;
//                                   CSRF token in the `_csrf` field or the `X-CSRF-Token` header)
const express = require('express');
const db = require('../db');
const analytics = require('../lib/analytics');
const { audit } = require('../lib/audit');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

async function seasonFor(req) {
  const id = Number(req.query.season || (req.body && req.body.season_id));
  if (Number.isInteger(id) && id > 0) {
    const s = await db.one('SELECT id, name, archived_at FROM seasons WHERE id = $1', [id]);
    // Archived seasons are for admins only.
    if (s && (!s.archived_at || (req.user && req.user.role === 'admin'))) return s;
  }
  return req.season || null;
}

const { jsonForScript } = require('../lib/json-script');

const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// The update named by ?update=<id> (with its season), or the latest one for the season.
// Returns { season, snap, notFound }.
async function resolve(req) {
  const updateId = req.query.update !== undefined ? posInt(req.query.update) : undefined;
  if (updateId !== undefined) {
    const snap = updateId ? await analytics.byId(updateId) : null;
    if (!snap) return { notFound: true };
    const season = await db.one('SELECT id, name FROM seasons WHERE id = $1', [snap.season_id]);
    return { season, snap };
  }
  const season = await seasonFor(req);
  return { season, snap: season ? await analytics.latest(season.id) : null };
}

router.get('/analytics', requireAuth, async (req, res) => {
  const { season, snap, notFound } = await resolve(req);
  if (notFound) {
    req.flash('error', 'That analytics update doesn’t exist. Showing the latest instead.');
    return res.redirect('/analytics');
  }
  // Keep the address pointing at one specific update, so it can be bookmarked or shared.
  if (snap && req.query.update === undefined) return res.redirect(`/analytics?update=${snap.id}`);
  const updates = season ? await analytics.list(season.id) : [];
  res.render('analytics/index', {
    title: 'Analytics',
    viewSeason: season,
    snap,
    updates,
    isLatest: !!snap && updates.length > 0 && updates[0].id === snap.id,
    dataJson: snap ? jsonForScript(snap.data) : null,
  });
});

router.get('/api/analytics', requireAuth, async (req, res) => {
  const { season, snap, notFound } = await resolve(req);
  if (notFound) return res.status(404).json({ error: 'No such analytics update.' });
  if (!season) return res.status(404).json({ error: 'No season.' });
  if (!snap) return res.status(404).json({ error: `No analytics yet for ${season.name}. An admin can create them with POST /api/analytics/refresh.` });
  res.json({ update: snap.id, season: { id: season.id, name: season.name }, updatedAt: snap.created_at, updatedBy: snap.created_by_name, data: snap.data });
});

router.get('/api/analytics/updates', requireAuth, async (req, res) => {
  const season = await seasonFor(req);
  if (!season) return res.status(404).json({ error: 'No season.' });
  const rows = await analytics.list(season.id);
  res.json({ season: { id: season.id, name: season.name }, updates: rows.map((u) => ({ update: u.id, updatedAt: u.created_at, updatedBy: u.created_by_name })) });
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
    return res.json({ ok: true, update: snap.id, season: { id: season.id, name: season.name }, updatedAt: snap.created_at, ms: Date.now() - started, summary: { players: o.players, rated: o.rated, ratings: o.ratings, teams: o.teams } });
  }
  req.flash('success', `Analytics updated for ${season.name}: ${o.players} players, ${o.ratings} ratings.`);
  res.redirect(`/analytics?update=${snap.id}`);
});

module.exports = router;
