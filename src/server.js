'use strict';

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');

const db = require('./db');
const oauth = require('./oauth');
const media = require('./media');
const tenants = require('./tenants');
const scheduler = require('./scheduler');
const tztime = require('./tztime');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Migrate any legacy single-tenant data into the first tenant on boot.
tenants.migrateLegacyIfNeeded();

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.SECURE_COOKIE === '1') app.set('trust proxy', 1);

// Content-Security-Policy (scoped to this app; self + Google Fonts + our inline style/script).
app.use((req, res, next) => {
  res.set('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'", "frame-ancestors 'none'",
    "img-src 'self' data:", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "script-src 'self' 'unsafe-inline'",
    "connect-src 'self'", "form-action 'self'",
  ].join('; '));
  next();
});

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ── Simple in-memory login rate limiter (per IP+slug; 10 fails / 15 min → 429) ─
const loginHits = new Map();
const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_MAX = 10;
function loginKey(req) { return `${req.ip}:${req.params.slug || ''}`; }
function loginBlocked(req) {
  const now = Date.now();
  const rec = loginHits.get(loginKey(req));
  if (!rec || now > rec.resetAt) return false;
  return rec.count >= LOGIN_MAX;
}
function loginFail(req) {
  const now = Date.now();
  const key = loginKey(req);
  let rec = loginHits.get(key);
  if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + LOGIN_WINDOW }; loginHits.set(key, rec); }
  rec.count += 1;
  if (loginHits.size > 5000) for (const [k, v] of loginHits) if (now > v.resetAt) loginHits.delete(k); // prune
}
function loginOk(req) { loginHits.delete(loginKey(req)); }
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.SECURE_COOKIE === '1' },
}));

// ── Multer (creative uploads → per-tenant dir) ────────────────────────────────
const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.mp4', '.mov', '.m4v', '.webm']);
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(media.MEDIA_DIR, String(req.tenant ? req.tenant.id : 'misc'));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${Math.round(Math.random() * 1e6)}_${safe}`);
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(ALLOWED_EXT.has(ext) ? null : new Error(`unsupported file type: ${ext}`), ALLOWED_EXT.has(ext));
  },
});
// Media paths are stored relative to MEDIA_DIR, e.g. "12/169..._img.png".
const relMedia = (req, abs) => path.relative(media.MEDIA_DIR, abs);

function fmt(ms) { return ms ? new Date(ms).toLocaleString('en-GB') : '—'; }

// ── Global routes (no tenant) ─────────────────────────────────────────────────
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.get('/', (req, res) => res.status(200).send(landingHtml()));
app.get('/favicon.ico', (req, res) => res.redirect('/static/favicon.svg'));
app.use('/static', express.static(PUBLIC_DIR));

// One global LinkedIn callback for every tenant; tenant carried in the session.
app.get('/oauth/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(`${req.query.error}: ${req.query.error_description || ''}`);
    const tId = req.session.oauthTenant;
    if (!req.query.state || req.query.state !== req.session.oauthState || !tId) throw new Error('state mismatch');
    const data = await oauth.exchangeCode(req.query.code);
    tenants.saveToken(tId, data);
    const t = db.getTenantById(tId);
    res.redirect(`/${t.slug}/`);
  } catch (e) {
    res.status(400).send(`OAuth failed: ${e.message}. <a href="/">home</a>`);
  }
});

// ── Tenant router (mounted at /:slug) ─────────────────────────────────────────
const tr = express.Router({ mergeParams: true });

tr.use((req, res, next) => {
  const t = db.getTenantBySlug(req.params.slug);
  if (!t || t.status === 'suspended') return res.status(404).send('Not found');
  req.tenant = t;
  res.locals.base = `/${t.slug}`;
  next();
});

// Static + PWA assets (open, no auth) — base path = /:slug
tr.use('/static', express.static(PUBLIC_DIR));
tr.get('/manifest.webmanifest', (req, res) => {
  const base = `/${req.tenant.slug}`;
  res.type('application/manifest+json').json({
    name: 'LinkedIn Poster', short_name: 'Poster',
    description: 'Schedule and post to LinkedIn.',
    start_url: `${base}/`, scope: `${base}/`, display: 'standalone',
    background_color: '#0a0a0a', theme_color: '#0a0a0a',
    icons: [
      { src: `${base}/static/icon-192.png`, sizes: '192x192', type: 'image/png' },
      { src: `${base}/static/icon-512.png`, sizes: '512x512', type: 'image/png' },
      { src: `${base}/static/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
});
tr.get('/sw.js', (req, res) => {
  const base = `/${req.tenant.slug}`;
  res.set('Service-Worker-Allowed', `${base}/`);
  res.type('application/javascript').send(`
const CACHE='alp-${req.tenant.slug}-v1';
const ASSETS=['${base}/static/icon-192.png','${base}/static/favicon.svg'];
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)).catch(()=>{}));});
self.addEventListener('activate',e=>{e.waitUntil(self.clients.claim());});
self.addEventListener('fetch',e=>{ if(e.request.method!=='GET')return; e.respondWith(fetch(e.request).catch(()=>caches.match(e.request))); });
`);
});

// Login (open)
tr.get('/login', (req, res) => res.render('login', { error: null }));
tr.post('/login', (req, res) => {
  if (loginBlocked(req)) return res.status(429).render('login', { error: 'Too many attempts. Try again in a few minutes.' });
  if (tenants.passwordMatches(req.tenant, req.body.password)) {
    loginOk(req);
    req.session.authedTenant = req.tenant.id;
    return res.redirect(`/${req.tenant.slug}/`);
  }
  loginFail(req);
  return res.status(401).render('login', { error: 'Wrong password.' });
});

// Auth gate (session must be bound to THIS tenant)
tr.use((req, res, next) => {
  if (req.session && req.session.authedTenant === req.tenant.id) return next();
  return res.redirect(`/${req.tenant.slug}/login`);
});

tr.get('/logout', (req, res) => { delete req.session.authedTenant; res.redirect(`/${req.tenant.slug}/login`); });

// Account / password
function settingsView(req, res, opts = {}) {
  return res.render('settings', {
    hasPassword: tenants.hasOwnPassword(req.tenant),
    timezones: tztime.zones(),
    currentTz: req.tenant.timezone || '',
    error: null, ok: null, ...opts,
  });
}
tr.get('/settings', (req, res) => settingsView(req, res));
tr.post('/settings/password', (req, res) => {
  const { current, next, confirm } = req.body;
  if (!tenants.passwordMatches(req.tenant, current)) return res.status(401), settingsView(req, res, { error: 'Current password is incorrect.' });
  if (!next || next.length < 6) return settingsView(req, res, { error: 'New password must be at least 6 characters.' });
  if (next !== confirm) return settingsView(req, res, { error: 'New passwords do not match.' });
  tenants.setPassword(req.tenant.id, next);
  req.tenant = db.getTenantById(req.tenant.id);
  return settingsView(req, res, { ok: 'Password updated. Use it next time you sign in.' });
});
tr.post('/settings/timezone', (req, res) => {
  const tz = req.body.timezone;
  if (!tztime.zones().includes(tz)) return settingsView(req, res, { error: 'Please choose a valid timezone.' });
  db.updateTenant(req.tenant.id, { timezone: tz });
  req.tenant = db.getTenantById(req.tenant.id);
  return settingsView(req, res, { ok: `Timezone set to ${tz}. Schedules now use your local time.` });
});

// LinkedIn connect
tr.get('/auth/login', (req, res) => {
  const state = crypto.randomUUID();
  req.session.oauthState = state;
  req.session.oauthTenant = req.tenant.id;
  res.redirect(oauth.authorizationUrl(state));
});
tr.post('/auth/disconnect', (req, res) => { tenants.clearToken(req.tenant.id); res.redirect(`/${req.tenant.slug}/`); });

// Dashboard
tr.get('/', (req, res) => {
  const tz = req.tenant.timezone || 'UTC';
  res.render('dashboard', {
    conn: tenants.connStatus(req.tenant),
    posts: db.listPosts(req.tenant.id),
    hasPassword: tenants.hasOwnPassword(req.tenant),
    needsTz: !req.tenant.timezone,
    fmt: (ms) => tztime.formatInTz(ms, tz),
  });
});
tr.get('/compose', (req, res) => res.render('compose', { conn: tenants.connStatus(req.tenant), error: null, tz: req.tenant.timezone || 'UTC' }));
tr.get('/tutorial', (req, res) => res.render('tutorial', {}));

tr.post('/compose', upload.array('media', 20), async (req, res) => {
  try {
    const caption = (req.body.caption || '').trim();
    const files = (req.files || []).map((f) => relMedia(req, f.path));
    // Interpret the wall-clock schedule in the tenant's own timezone.
    const scheduledAt = req.body.scheduled_at
      ? tztime.zonedToUtcMs(req.body.scheduled_at, req.tenant.timezone || 'UTC')
      : null;
    const recurrence = req.body.recurrence || null;
    if (!caption && files.length === 0) throw new Error('add a caption and/or a creative');

    let mediaType = 'text';
    if (files.length) {
      const kinds = [...new Set(files.map(media.classify))];
      if (kinds.includes('unknown')) throw new Error('unsupported file type');
      if (kinds.length > 1) throw new Error('use a single media type per post');
      mediaType = kinds[0] === 'image' && files.length > 1 ? 'multi-image' : kinds[0];
    }

    const future = scheduledAt && scheduledAt > Date.now() + 5000;
    const post = db.createPost(req.tenant.id, {
      caption, media_paths: files, media_type: mediaType,
      status: 'queued', scheduled_at: scheduledAt || Date.now(), recurrence,
    }, Date.now());

    // No schedule (or due now) → publish immediately so it's instant.
    if (!future) await scheduler.publishOne(post);
    res.redirect(`/${req.tenant.slug}/`);
  } catch (e) {
    res.status(400).render('compose', { conn: tenants.connStatus(req.tenant), error: e.message });
  }
});

// Post actions — all scoped to the tenant
function ownPost(req) {
  const p = db.getPost(Number(req.params.id));
  return p && p.tenant_id === req.tenant.id ? p : null;
}
tr.post('/posts/:id/post-now', async (req, res) => {
  const p = ownPost(req);
  if (p) { try { await scheduler.publishNow(p.id); } catch (e) { console.error('post-now', e.message); } }
  res.redirect(`/${req.tenant.slug}/`);
});
tr.post('/posts/:id/retry', (req, res) => {
  const p = ownPost(req);
  if (p && p.status === 'failed') db.updatePost(p.id, { status: 'queued', error: null, retry_count: 0 }, Date.now());
  res.redirect(`/${req.tenant.slug}/`);
});
tr.post('/posts/:id/delete', (req, res) => {
  const p = ownPost(req);
  if (p) {
    try { for (const m of JSON.parse(p.media_paths || '[]')) fs.rmSync(path.join(media.MEDIA_DIR, m), { force: true }); } catch { /* */ }
    db.deletePost(p.id);
  }
  res.redirect(`/${req.tenant.slug}/`);
});

app.use('/:slug', tr);

function landingHtml() {
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
  <title>LinkedIn Poster</title>
  <body style="margin:0;background:#0a0a0a;color:#f5f5f0;font-family:system-ui;display:grid;place-items:center;height:100vh;text-align:center">
  <div><div style="font:italic 700 2.4rem Georgia,serif;color:#e8ff47">in</div>
  <h1 style="font-weight:600">LinkedIn Poster</h1>
  <p style="color:#888880">Access is by invite. Open your personal link to sign in.</p></div></body>`;
}

async function boot() {
  scheduler.start();
  app.listen(PORT, () => console.log(`linkedin-saas listening on :${PORT}`));
}
if (require.main === module) boot();

module.exports = { app };
