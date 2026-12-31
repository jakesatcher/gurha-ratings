'use strict';

const path = require('path');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const helmet = require('helmet');

const config = require('./config');
const db = require('./db');
const { csrf, flash } = require('./middleware/security');
const { loadUser, requirePasswordUpdate } = require('./middleware/auth');
const { loadSeason } = require('./lib/roster');
const levels = require('./lib/levels');
const ads = require('./lib/ads');
const passwordPolicy = require('../public/js/password-policy');

function createApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1); // Railway terminates TLS at its proxy
  app.disable('x-powered-by');

  // Keep the whole site out of search engines: every response (pages, exports, files, redirects from
  // old hostnames) says noindex, and robots.txt asks crawlers not to crawl at all.
  app.use((req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
    next();
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').set('Cache-Control', 'public, max-age=86400').send('User-agent: *\nDisallow: /\n');
  });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'blob:'], // blob: previews a scan before it's uploaded
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          fontSrc: ["'self'"],
          styleSrcAttr: ["'unsafe-inline'"], // numeric bar widths only
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.isProd ? [] : null,
        },
      },
    })
  );

  // Old hostnames (REDIRECT_HOSTS) forward to the site's address (APP_URL), keeping the path, so old
  // links and bookmarks keep working. Health checks and provider webhooks are answered where they land.
  app.use((req, res, next) => {
    if (!config.redirectHosts.length || req.path === '/healthz' || req.path.startsWith('/webhooks/')) return next();
    const host = String(req.hostname || '').toLowerCase();
    if (!config.redirectHosts.includes(host)) return next();
    // 301 for page loads; 308 keeps the method and body for anything else (e.g. a form post)
    res.redirect(['GET', 'HEAD'].includes(req.method) ? 301 : 308, `${config.appUrl}${req.originalUrl}`);
  });

  app.get('/healthz', async (req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // Signed provider webhooks need the raw body, so they're mounted before the body parsers and CSRF.
  app.use(require('./routes/webhooks'));

  // Asset URLs carry a hash of the file, so browsers fetch new JS/CSS as soon as a deploy changes it
  // (the files are otherwise cached for a week).
  const publicDir = path.join(__dirname, '..', 'public');
  const assetHashes = new Map();
  const asset = (file) => {
    if (!assetHashes.has(file)) {
      let v = '';
      try {
        v = require('crypto').createHash('sha256').update(require('fs').readFileSync(path.join(publicDir, file))).digest('hex').slice(0, 10);
      } catch {
        // missing file: serve the bare URL
      }
      assetHashes.set(file, v ? `/static/${file}?v=${v}` : `/static/${file}`);
    }
    return assetHashes.get(file);
  };

  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: config.isProd ? '7d' : 0 }));
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/static/favicon.svg'));

  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.use(
    session({
      store: new PgStore({ pool: db.pool, tableName: 'user_sessions', createTableIfMissing: false }),
      name: 'gurha.sid',
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
      },
    })
  );

  app.use((req, res, next) => {
    res.locals.appName = config.appName;
    res.locals.asset = asset;
    res.locals.path = req.path;
    res.locals.url = req.originalUrl;
    res.locals.levels = levels;
    res.locals.rosterSize = require('./lib/teamscore').ROSTER_SIZE;
    res.locals.title = null;
    res.locals.tz = config.timeZone;
    res.locals.ads = ads;
    res.locals.passwordPolicy = passwordPolicy;
    res.locals.currentUser = null;
    res.locals.csrfToken = '';
    res.locals.flash = [];
    // What the signed-in user may do with a player's spot on a team, wherever the player is listed:
    // change the position (admins, raters, the team's captain), set exceptions (admins), and edit.
    res.locals.spotAccess = (teamId, playerId, back) => {
      const u = res.locals.currentUser;
      if (!u || !teamId) return { canPos: false, canEx: false, canCap: false, editHref: null };
      const admin = u.role === 'admin';
      const captain = Boolean(u.isCaptain && u.captain_team_id === teamId);
      const q = back ? `?back=${encodeURIComponent(back)}` : '';
      return {
        canPos: admin || Boolean(u.canRate) || captain,
        canEx: admin,
        canCap: admin || Boolean(u.canRate),
        editHref: admin ? `/admin/players/${playerId}/edit${q}` : captain ? `/teams/${teamId}/roster/${playerId}/edit${q}` : null,
      };
    };
    // Locals for the spot-controls partial.
    res.locals.spotFor = (teamId, p, { position = null, isSub = false, exception = null, back, label = null, captain } = {}) => ({
      ...res.locals.spotAccess(teamId, p.id, back), teamId, p, position: position || null, isSub: Boolean(isSub),
      // captain: the spot's mark ('C', 'A' or null); undefined = not known here, so no captain buttons.
      captain: captain === undefined ? undefined : captain || null,
      exception: exception || null, back: back || res.locals.url, label,
    });
    res.locals.fmt = (n, d = 2) => (n === null || n === undefined ? '—' : Number(n).toFixed(d));
    // Age from date of birth when known, otherwise the manually entered age.
    res.locals.ageOf = (p) => {
      if (!p || !p.birth_date) return p && p.age ? p.age : null;
      const b = new Date(p.birth_date);
      const now = new Date();
      let age = now.getUTCFullYear() - b.getUTCFullYear();
      if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) age--;
      return age;
    };
    // Date-only values ('YYYY-MM-DD') are shown as-is; timestamps in the league's time zone.
    res.locals.fmtDate = (d) => {
      if (!d) return '';
      const dateOnly = typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
      return new Date(d).toLocaleDateString('en-US', {
        year: 'numeric', month: 'short', day: 'numeric', timeZone: dateOnly ? 'UTC' : config.timeZone,
      });
    };
    res.locals.fmtDateTime = (d) => (d ? new Date(d).toLocaleString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: config.timeZone,
    }) : '');
    next();
  });

  app.use(flash);
  app.use(csrf);
  app.use(loadUser);
  app.use(requirePasswordUpdate);
  app.use(loadSeason);
  app.use(require('./middleware/archived').hideArchived);
  app.use(require('./middleware/archived').lockArchived);

  // Pages show live data: don't let browsers (or the back button) show a stale copy after a change.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(require('./routes/public'));
  app.use(require('./routes/auth'));
  app.use(require('./routes/account'));
  app.use(require('./routes/players'));
  app.use(require('./routes/reviews'));
  app.use(require('./routes/captains'));
  app.use(require('./routes/analytics'));
  app.use(require('./routes/roster-builder'));
  app.use(require('./routes/feedback'));
  app.use('/admin', require('./routes/admin'));


  app.use((req, res) => {
    res.status(404).render('error', { title: 'Not found', message: "That page doesn't exist." });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    const status = err.status || err.statusCode || 500;
    res.status(status).render('error', {
      title: status === 413 ? 'File too large' : 'Something went wrong',
      message: status === 413 ? 'That upload is too large.' : 'An unexpected error occurred. Please try again.',
    });
  });

  return app;
}

module.exports = { createApp };
