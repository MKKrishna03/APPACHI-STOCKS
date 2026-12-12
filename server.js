require('dotenv').config();
const express  = require('express');
const session  = require('express-session');
const bcrypt   = require('bcryptjs');
const { createClient } = require('@libsql/client');
const rateLimit = require('express-rate-limit');
const {
  EMAIL_RE, PIN_RE, ADMIN_EMP_IDS, ALWAYS_AUTOFILL_EMP_IDS, STOCK_ENTRY_ACCESS_IDS, computeRole, hasStockEntryAccess, hasReorderAccess, generateInviteCode,
  REORDER_ACCESS_IDS, PAGE_KEYS, setGrants, setEmpGrants, pagesOf, tickedOf, hasPage, setDesignations,
  isGenderEligible, hasTimingOverlap, citiesConflict, isGiveUpOnCooldown, hasWaitedAtLeastAsLong,
} = require('./helpers');

const app = express();
app.set('trust proxy', 1); // required for Render.com reverse proxy
// gzip pages, scripts and API answers (dashboard.html is large) — faster app loads on mobile data.
// /billing is a Next.js app that handles its own.
const gzip = require('compression')();
app.use((req, res, next) => (/^\/billing(\/|$)/.test(req.path) ? next() : gzip(req, res, next)));
// Skip body parsing for /billing — that's a Next.js app mounted below, and it
// reads request bodies from the raw stream itself. Parsing here first would
// drain the stream and leave every Billing POST/PATCH with an empty body.
const jsonBodyParser = express.json();
// /billing (Next drains the stream itself) and /purchase (its own 20mb limit for
// bill-photo uploads) bring their own body parsing, so skip the global one.
// /api/tag-reports also skips it: a Tagging upload (~2k rows) is bigger than
// the default 100kb limit, so that route parses with its own larger one.
// Same for /api/restock/upload and /api/restock/auto-fill (Restocking page).
app.use((req, res, next) => (/^\/(billing|purchase|purchase-pro)(\/|$)|^\/api\/tag-reports$|^\/api\/restock\/(upload|auto-fill|tidy)$|^\/api\/staff\/\d+\/file\/(photo|aadhaar)$/.test(req.path) ? next() : jsonBodyParser(req, res, next)));

const db = createClient({
  url:       process.env.TURSO_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// Sessions never expire on their own — only /api/logout ends one. Login sets
// cookie.maxAge to this so both the cookie and the store row live effectively forever.
const SESSION_MAX_AGE = 10 * 365 * 24 * 60 * 60 * 1000;

// ─── Persistent session store (Turso-backed) ──────────────────────────────────
// Every request (each page, script, image) reads the session. A page loads 15+ files, so the
// session is remembered in memory for 30 s (one server process) and "touch" writes the new expiry
// at most once an hour instead of on every request. set / destroy update the memory copy at once.
const SESSION_CACHE_MS = 30 * 1000, TOUCH_EVERY_MS = 60 * 60 * 1000;
const sessionCache = new Map(); // sid → { data, at }
const sessionTouched = new Map(); // sid → last touch time
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessionCache) if (now - v.at > SESSION_CACHE_MS) sessionCache.delete(k);
  for (const [k, v] of sessionTouched) if (now - v > TOUCH_EVERY_MS) sessionTouched.delete(k);
}, 5 * 60 * 1000).unref();
class TursoSessionStore extends session.Store {
  async get(sid, cb) {
    try {
      const hit = sessionCache.get(sid);
      if (hit && Date.now() - hit.at < SESSION_CACHE_MS) return cb(null, hit.data ? JSON.parse(hit.data) : null);
      const r = await db.execute({ sql: 'SELECT data FROM sessions WHERE sid = ? AND expires > ?', args: [sid, Date.now()] });
      const data = r.rows.length ? r.rows[0].data : null;
      sessionCache.set(sid, { data, at: Date.now() });
      cb(null, data ? JSON.parse(data) : null);
    } catch (e) { cb(e); }
  }
  async set(sid, sess, cb) {
    try {
      sessionCache.set(sid, { data: JSON.stringify(sess), at: Date.now() });
      sessionTouched.set(sid, Date.now());
      const exp = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + SESSION_MAX_AGE;
      await db.execute({
        sql:  'INSERT OR REPLACE INTO sessions (sid, data, expires) VALUES (?, ?, ?)',
        args: [sid, JSON.stringify(sess), exp],
      });
      cb(null);
    } catch (e) { cb(e); }
  }
  async destroy(sid, cb) {
    sessionCache.delete(sid); sessionTouched.delete(sid);
    try { await db.execute({ sql: 'DELETE FROM sessions WHERE sid = ?', args: [sid] }); cb(null); }
    catch (e) { cb(e); }
  }
  async touch(sid, sess, cb) {
    const last = sessionTouched.get(sid) || 0;
    if (Date.now() - last < TOUCH_EVERY_MS) return cb(null); // expiry is years away; no need to write it every request
    sessionTouched.set(sid, Date.now());
    try {
      const exp = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + SESSION_MAX_AGE;
      await db.execute({ sql: 'UPDATE sessions SET expires = ? WHERE sid = ?', args: [exp, sid] });
      cb(null);
    } catch (e) { cb(e); }
  }
}

if (!process.env.SESSION_SECRET) {
  console.warn('⚠️  SESSION_SECRET not set — falling back to a secret baked into the public repo. Sessions can be forged. Set SESSION_SECRET in the environment.');
}

app.use(session({
  secret: process.env.SESSION_SECRET || 'appachi-change-me',
  resave: false,
  saveUninitialized: false,
  store: new TursoSessionStore(),
  cookie: { httpOnly: true, maxAge: SESSION_MAX_AGE }, // sessions persist until manual logout
}));

// ─── Desktop idle logout ──────────────────────────────────────────────────────
// Desktop browsers: signed out after 30 minutes with no use. The Android app
// (WebView, UA has "; wv)") and phone browsers keep the never-expiring session.
// "Use" = opening a page, saving anything, or the /api/activity ping that
// idle.js sends while someone is moving the mouse / typing. Background GET
// polls to /api/* (dashboard refreshes every 20 s etc.) do NOT count, or an
// open tab would keep itself signed in forever.
const IDLE_LIMIT_MS = Number(process.env.IDLE_LIMIT_MS) || 30 * 60 * 1000;   // env override only for testing
const isDesktopWeb = (req) => {
  const ua = req.get('user-agent') || '';
  return !/; wv\)|Android|iPhone|iPad|iPod|Mobile/i.test(ua);
};
app.use((req, res, next) => {
  const s = req.session;
  if (!s || !s.userId || !isDesktopWeb(req)) return next();
  const now = Date.now();
  if (s.lastActive && now - s.lastActive > IDLE_LIMIT_MS) {
    const { pushEndpoint } = s;
    if (pushEndpoint) db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [pushEndpoint] }).catch(() => {});
    return s.destroy(() => { delete req.session; next(); });   // the page / API gates then see "not signed in"
  }
  const background = (req.method === 'GET' || req.method === 'HEAD') && req.path.startsWith('/api/');
  // Write at most once a minute (each change is a session-store write)
  if (!s.lastActive || (!background && now - s.lastActive > 60 * 1000)) s.lastActive = now;
  next();
});
// idle.js calls this while the user is active on a page (the middleware above records it)
app.post('/api/activity', (req, res) => {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ ok: true, idleLimitMs: IDLE_LIMIT_MS });
});
// HTML pages: serve cached version instantly, revalidate in background
// (no-store caused blank white screen in Capacitor WebView on cold Render starts)
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path === '/') {
    res.setHeader('Cache-Control', 'no-cache, stale-while-revalidate=3600');
  }
  next();
});
// API responses are always live data — explicitly forbid caching so a
// browser/WebView disk cache or an intermediary CDN never serves a stale
// GET response for something like /api/stocks-last-done (which has no
// query string to vary on, so it's an easy target for exactly that). This
// was previously unset, meaning it was up to whatever caching heuristics
// the client/CDN happened to apply.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ─── Billing (Next.js app in ./billing, served under /billing) ────────────────
// Runs inside this same Node process so one hosted service covers both apps.
// Must be registered BEFORE express.static below, or /billing/... would be
// answered by the static handler (serving the raw source files) instead.
// Billing has no login of its own, so it rides on this app's session:
// owner-only, same as the Billing nav entry always was.
// In-process key so this server's own proxies (/api/salary, /api/rate-board,
// /api/payroll-roster) can call the owner-only Billing/Payroll routes for
// non-owner staff (those routes do their own checks).
const INTERNAL_KEY = require('crypto').randomBytes(24).toString('hex');
function billingGate(req, res, next) {
  if (req.get('x-internal-key') === INTERNAL_KEY) return next();
  const isApi = req.path.startsWith('/billing/api/');
  if (!req.session || !req.session.userId) {
    return isApi ? res.status(401).json({ error: 'Not authenticated' }) : res.redirect('/login.html');
  }
  if (!hasPage(req.session.userId, req.session.role, 'billing')) {
    return isApi ? res.status(403).json({ error: 'No Billing access' }) : res.redirect('/home.html');
  }
  next();
}

(function mountBilling() {
  const billingPath = require('path');
  const billingFs   = require('fs');
  const billingDir  = billingPath.join(__dirname, 'billing');
  // If Billing hasn't been built (e.g. a deploy whose build step didn't run
  // `npm run build:billing`), leave /billing disabled instead of crashing the
  // whole Stocks server at startup.
  if (!billingFs.existsSync(billingPath.join(billingDir, '.next', 'BUILD_ID'))) {
    console.warn('⚠️  billing/.next not built — /billing disabled (run: npm run build:billing)');
    return;
  }
  if (!process.env.DATABASE_URL) {
    console.warn('⚠️  DATABASE_URL not set — /billing pages will load but its data calls will fail');
  }
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  const nextApp = require('next')({ dev: false, dir: billingDir });
  const nextHandler = nextApp.getRequestHandler();
  const nextReady = nextApp.prepare();
  nextReady.then(() => console.log('✅ Billing mounted at /billing'))
           .catch(err => console.error('❌ Billing failed to start:', err.message));
  // app.all (not app.use) so req.url keeps its /billing prefix, which is what
  // Next's basePath handling expects to see and strip itself.
  app.all(['/billing', '/billing/*splat'], billingGate, async (req, res) => {
    try { await nextReady; nextHandler(req, res); }
    catch { res.status(503).send('Billing is unavailable'); }
  });
})();

// ─── Payroll (merged in from the standalone Payroll app) ────────────────────
// Its own Router + its own Postgres (PAYROLL_PG* env vars); nothing here
// touches Turso or Billing's DATABASE_URL. Owner-only for browsers; the
// INTERNAL_KEY (defined above billingGate) lets this server's own proxies
// call it for non-owner staff.
function payrollGate(req, res, next) {
  if (req.get('x-internal-key') === INTERNAL_KEY) return next();
  const isApi = req.path.startsWith('/api/');
  if (!req.session || !req.session.userId) return isApi ? res.status(401).json({ error: 'Not authenticated' }) : res.redirect('/login.html');
  // Monthly Incentive APIs live under /payroll but have their own tick on the Home access list
  if (req.path.startsWith('/api/incentive/') && hasPage(req.session.userId, req.session.role, 'incentive')) return next();
  if (!hasPage(req.session.userId, req.session.role, 'payroll')) return isApi ? res.status(403).json({ error: 'No Payroll access' }) : res.redirect('/home.html');
  next();
}
// Sales pages: same shape, its own tick on the Home page access list
function salesGate(req, res, next) {
  if (req.get('x-internal-key') === INTERNAL_KEY) return next();
  const isApi = req.originalUrl.startsWith('/sales/api/');
  if (!req.session || !req.session.userId) return isApi ? res.status(401).json({ error: 'Not authenticated' }) : res.redirect('/login.html');
  if (!hasPage(req.session.userId, req.session.role, 'sales')) return isApi ? res.status(403).json({ error: 'No Sales access' }) : res.redirect('/home.html');
  next();
}
(function mountPayroll() {
  if (!process.env.PAYROLL_PGHOST) {
    console.warn('⚠️  PAYROLL_PGHOST not set — /payroll disabled');
    return;
  }
  const payrollRouter = require('./payroll/server');
  // Its pages link to each other relatively, so the bare /payroll must
  // become /payroll/ or they'd resolve against the site root.
  // (Express matches /payroll/ here too, so only redirect the exact bare path.)
  app.get('/payroll', payrollGate, (req, res, next) => {
    const [p, q] = req.originalUrl.split('?');
    if (p !== '/payroll') return next();
    res.redirect('/payroll/' + (q ? '?' + q : ''));
  });
  app.use('/payroll', payrollGate, payrollRouter);
  console.log('✅ Payroll mounted at /payroll');
})();

// ─── Purchase (merged in from the standalone Purchase app) ──────────────────
// Signs in from the Home session (/purchase/api/auth/sso → its JWT cookie) and keeps its OWN Postgres
// database(s) — PURCHASE_DATABASE_URL / PURCHASE_NEW_DATABASE_URL — so it is
// deliberately NOT behind this app's session gate. Its mobile-upload page is
// public by design (phones scan a QR code), so a blanket gate would break it.
(function mountPurchase() {
  if (!process.env.PURCHASE_DATABASE_URL) {
    console.warn('⚠️  PURCHASE_DATABASE_URL not set — /purchase disabled');
    return;
  }
  if (!process.env.JWT_SECRET) {
    console.warn('⚠️  JWT_SECRET not set — /purchase disabled');
    return;
  }
  const purchase = require('./purchase/server');
  // No separate Purchase login: the Home session signs the user in here.
  // Its login page calls this and gets a Purchase JWT for whoever is signed in to Home.
  app.get('/purchase/api/auth/sso', (req, res) => {
    if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not signed in', login: '/login.html' });
    if (!hasPage(req.session.userId, req.session.role, 'purchase')) return res.status(403).json({ error: 'No Purchase access', home: '/home.html' });
    const user = {
      user_id: String(req.session.userId),
      name: req.session.name || String(req.session.userId),
      can_delete: req.session.role === 'OWNER' || !!req.session.isAdmin,
    };
    const { signToken } = require('./purchase/middleware/auth');
    res.cookie('auth_jwt', signToken(user), { httpOnly: true, maxAge: 3 * 24 * 60 * 60 * 1000, sameSite: 'lax', secure: req.secure || req.get('x-forwarded-proto') === 'https', path: '/' });
    res.set('Cache-Control', 'no-store').json({ status: 'SUCCESS', user: { id: user.user_id, name: user.name, can_delete: user.can_delete } });
  });
  app.use('/purchase', purchase.router);
  // QR codes made before the merge pointed at /upload/<token> — forward them.
  app.get('/upload/:token', (req, res) => res.redirect('/purchase/upload/' + encodeURIComponent(req.params.token)));
  purchase.start();
  console.log('✅ Purchase mounted at /purchase');
})();

// ─── Purchase Pro (the rebuilt Purchase, /purchase-pro) ─────────────────────
// Separate from the old /purchase above, which it never writes to. Uses this
// app's own login session; OWNER plus PURCHASE_ACCESS_IDS (helpers.js) only.
(function mountPurchasePro() {
  // Still being built — only mounts where the purchase-pro folder exists
  if (!require('fs').existsSync(require('path').join(__dirname, 'purchase-pro', 'api.js'))) {
    console.warn('⚠️  purchase-pro/ not present — /purchase-pro disabled');
    return;
  }
  const { hasPurchaseAccess } = require('./helpers');
  const gate = (req, res, next) => {
    const isApi = req.path.startsWith('/api/');
    if (!req.session || !req.session.userId) return isApi ? res.status(401).json({ error: 'Not signed in' }) : res.redirect('/login.html');
    if (!hasPurchaseAccess(req.session.userId, req.session.role)) return isApi ? res.status(403).json({ error: 'No Purchase access' }) : res.redirect('/home.html');
    next();
  };
  const { createPurchasePro } = require('./purchase-pro/api');
  // Delete PINs go to the owner's phone (pushToOwner, below)
  const notifyOwner = (msg) => pushToOwner({ ...msg, url: '/purchase-pro/' });
  const pp = createPurchasePro({ db, gate, notifyOwner });
  app.get('/purchase-pro', (req, res, next) => {
    const [p, q] = req.originalUrl.split('?');
    if (p !== '/purchase-pro') return next();
    res.redirect('/purchase-pro/' + (q ? '?' + q : ''));
  });
  app.use('/purchase-pro', pp.router);
  app.locals.purchasePro = pp; // /api/widget reads the to-collect list
  pp.init().catch(err => console.error('❌ Purchase Pro init failed:', err.message));
})();

// ─── App version ─────────────────────────────────────────────────────────
// app-version.json = the newest Android app. When it is higher than the installed one,
// the app shows a "New app version · Update" banner that downloads it from url.
app.get('/api/app-version', (req, res) => {
  try { res.set('Cache-Control', 'no-store').json(JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'app-version.json'), 'utf8'))); }
  catch { res.json({}); }
});

// ─── App home-screen widget ────────────────────────────────────────────────
// The Android widget is only a viewer: it shows whatever this returns, so what it
// lists can change here with no app reinstall. Shape:
//   { title, open, empty, rows: [{ id, title, meta, value, value_color, meta_color,
//     button: { label, post, body } | null }] }
// "open" = page the app opens when the title is tapped; button.post = URL the widget
// POSTs (with body) when that row's button is tapped, then it refreshes.
// The widget can't rely on the app's login cookie, so the app gives it its own key:
// the app asks for /api/widget/token while signed in and hands it to the widget.
let widgetTableReady = null;
const widgetTable = () => widgetTableReady || (widgetTableReady = db.execute(
  'CREATE TABLE IF NOT EXISTS widget_tokens (token TEXT PRIMARY KEY, emp_id INTEGER NOT NULL, role TEXT, name TEXT, created_at TEXT NOT NULL)'));
async function widgetUser(req) {
  if (req.session && req.session.userId) return { id: req.session.userId, role: req.session.role, name: req.session.name };
  const m = /^Bearers+([a-f0-9]{48})$/i.exec(req.get('authorization') || '');
  if (!m) return null;
  await widgetTable();
  const r = await db.execute({ sql: 'SELECT emp_id, role, name FROM widget_tokens WHERE token = ?', args: [m[1].toLowerCase()] });
  const u = r.rows[0];
  if (!u) return null;
  // a staff member who has been disabled loses the widget too
  const e = await db.execute({ sql: 'SELECT is_active FROM employees WHERE id = ?', args: [u.emp_id] }).catch(() => ({ rows: [] }));
  if (e.rows[0] && Number(e.rows[0].is_active) === 0) return null;
  return { id: Number(u.emp_id), role: u.role, name: u.name };
}
app.post('/api/widget/token', async (req, res) => {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    await widgetTable();
    const ex = await db.execute({ sql: 'SELECT token FROM widget_tokens WHERE emp_id = ? ORDER BY created_at DESC LIMIT 1', args: [req.session.userId] });
    let token = ex.rows[0]?.token;
    if (!token) {
      token = require('crypto').randomBytes(24).toString('hex');
      await db.execute({ sql: 'INSERT INTO widget_tokens (token, emp_id, role, name, created_at) VALUES (?,?,?,?,?)', args: [token, req.session.userId, req.session.role || null, req.session.name || null, new Date().toISOString()] });
    }
    res.set('Cache-Control', 'no-store').json({ token });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/widget', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const u = await widgetUser(req);
    if (!u) return res.status(401).json({ title: 'APPACHI', empty: 'Open the app once to connect', rows: [] });
    const { hasPurchaseAccess } = require('./helpers');
    const pp = app.locals.purchasePro;
    if (pp && hasPurchaseAccess(u.id, u.role)) {
      const list = (await pp.collectList(2)).filter(i => !i.collected_at);
      const g = list.filter(i => i.metal === 'GOLD').reduce((t, i) => t + i.remaining, 0);
      const sv = list.filter(i => i.metal === 'SILVER').reduce((t, i) => t + i.remaining, 0);
      return res.json({
        title: `To collect · ${list.length}${g ? ` · ${g.toFixed(1)} g gold` : ''}${sv ? ` · ${sv.toFixed(1)} g silver` : ''}`,
        open: '/purchase-pro/capture.html?tab=collect',
        empty: 'Nothing to collect 👍',
        rows: list.map(i => ({
          // issue date (dd/mm/yyyy) instead of "15 days"; colour still warns when it is old
          id: i.id, title: i.party_name, meta: `${i.issue_no} · ${String(i.issue_date || '').slice(0, 10).split('-').reverse().join('/')}`,
          value: `${i.remaining.toFixed(3)} g`, value_color: i.metal === 'SILVER' ? '#C9D1D9' : '#D4AF37',
          meta_color: i.days >= 15 ? '#FF6B63' : i.days >= 7 ? '#F0B429' : '#8B98A8',
          // no ✓ on the widget (too easy to tap by accident) — mark collected inside the app
          button: null,
        })),
      });
    }
    res.json({ title: 'APPACHI', open: '/home.html', empty: 'Nothing here for you yet', rows: [] });
  } catch (e) { res.status(500).json({ title: 'APPACHI · could not load', rows: [], error: e.message }); }
});
// A widget row's button: { act: "collect:<issue id>" }
app.post('/api/widget/act', async (req, res) => {
  try {
    const u = await widgetUser(req);
    if (!u) return res.status(401).json({ error: 'Open the app once to connect' });
    const [kind, arg] = String(req.body?.act || '').split(':');
    const { hasPurchaseAccess } = require('./helpers');
    if (kind === 'collect' && Number(arg) && app.locals.purchasePro && hasPurchaseAccess(u.id, u.role)) {
      await app.locals.purchasePro.collectMark(Number(arg), true, u);
      return res.json({ ok: true });
    }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Sales (merged in from the standalone Sales app) ────────────────────────
// Static report pages that read an exported spreadsheet entirely in the
// browser. Same owner gate as Billing/Payroll. Its one server call —
// "who's on full-day leave today" — now reads the leaves table directly
// instead of logging in to this app over the network.
app.get('/sales/api/leave-today', salesGate, async (req, res) => {
  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const r = await db.execute({
      sql:  "SELECT emp_alias FROM leaves WHERE date = ? AND COALESCE(leave_type,'FULL') = 'FULL' ORDER BY emp_alias",
      args: [today],
    });
    res.set('Cache-Control', 'no-store').json({ date: today, names: r.rows.map(x => x.emp_alias) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.get('/sales', salesGate, (req, res, next) => {
  const [p, q] = req.originalUrl.split('?');
  if (p !== '/sales') return next();
  res.redirect('/sales/' + (q ? '?' + q : ''));
});
app.get('/sales/', salesGate, (req, res) => res.sendFile(require('path').join(__dirname, 'sales', 'salesperson-activity.html')));
app.use('/sales', salesGate, express.static(require('path').join(__dirname, 'sales')));

// The merged apps' folders are only ever reachable through their own mounts
// above (which apply their own gates). If one is disabled, don't let the
// generic static handler below serve its raw files around that gate.
app.use((req, res, next) => (/^\/(payroll|purchase|purchase-pro|billing|sales)(\/|$)/.test(req.path) ? res.status(404).end() : next()));

// The Android app file, for the in-app "New app version · Update" banner (app-version.json).
// Public on purpose: the phone browser downloads it without the app's login.
app.get('/download/APPACHI.apk', (req, res) => {
  res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="APPACHI.apk"', 'Cache-Control': 'no-cache' });
  res.sendFile(require('path').join(__dirname, 'download', 'APPACHI.apk'));
});
// Browser tab icon for pages that don't name one (the company logo)
app.get('/favicon.ico', (req, res) => res.type('png').sendFile(require('path').join(__dirname, 'icons', 'favicon-32.png')));

// Tiny public "are you up" check — used by the keep-awake ping below
app.get('/healthz', (_req, res) => res.type('text').send('ok'));

// Phones keep images/fonts for a week and scripts/styles for 2 min (then use the
// kept copy while quietly checking for a new one) — far fewer round trips per page.
// Pages (.html) stay "always check" so a push shows up right away.
app.use(express.static(__dirname, {
  setHeaders(res, filePath) {
    if (/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp3|wav)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800');
    else if (/\.(js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=86400');
  },
}));

// Keep the Render server awake: a sleeping free-plan server makes the first app
// open take 10-30 s. Pings its own public address every 10 min.
if (process.env.RENDER_EXTERNAL_URL && typeof fetch === 'function') {
  setInterval(() => { fetch(process.env.RENDER_EXTERNAL_URL + '/healthz').catch(() => {}); }, 10 * 60 * 1000).unref();
}

// App/page errors (sent by auth.js) → client_errors table (owner sees them on errors.html).
// Same error + page is one row with a count; one write per error per minute at most.
const _clientErrSeen = new Map();
app.post('/api/client-error', (req, res) => {
  res.status(204).end();
  try {
    const b = req.body || {};
    const msg = String(b.msg || '').slice(0, 300), src = String(b.src || '').slice(0, 200), page = String(b.page || '').slice(0, 120);
    if (!msg) return;
    const key = msg + '|' + src + '|' + page;
    const now = Date.now();
    if (_clientErrSeen.get(key) > now - 60 * 1000) return;
    _clientErrSeen.set(key, now);
    if (_clientErrSeen.size > 500) _clientErrSeen.clear();
    const ua = String(req.get('user-agent') || '');
    const device = (b.app ? 'App' : 'Browser') + ' · ' + ((ua.match(/Android [\d.]+/) || [])[0] || (/iPhone|iPad/.test(ua) ? 'iPhone' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : 'Other'));
    const who = (req.session && req.session.name) || '';
    db.execute({
      sql: `INSERT INTO client_errors (msg, src, line, page, device, who, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now','localtime'), datetime('now','localtime'))
            ON CONFLICT(msg, src, page) DO UPDATE SET count = count + 1, last_at = excluded.last_at, device = excluded.device, who = excluded.who, line = excluded.line`,
      args: [msg, src, Number(b.line) || 0, page, device, who],
    }).catch(e => console.warn('[client-error]', e.message));
  } catch {}
});

// ─── Web Push (VAPID) — for PC browsers ───────────────────────────────────────
let webpush = null;
try {
  webpush = require('web-push');
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
      process.env.VAPID_EMAIL || 'mailto:admin@appachijewellery.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    console.log('✅ Web Push (VAPID) configured');
  } else {
    console.warn('⚠️  VAPID keys not set — web push disabled');
    webpush = null;
  }
} catch {
  console.warn('⚠️  web-push not installed — web push disabled');
}

// ─── Firebase Admin SDK — for native Android app (FCM) ────────────────────────
let firebaseAdmin = null;
try {
  const admin = require('firebase-admin');
  const svcRaw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (svcRaw) {
    const svc = JSON.parse(svcRaw);
    admin.initializeApp({ credential: admin.credential.cert(svc) });
    firebaseAdmin = admin;
    console.log('✅ Firebase Admin (FCM) configured');
  } else {
    console.warn('⚠️  FIREBASE_SERVICE_ACCOUNT not set — native push disabled');
  }
} catch (e) {
  console.warn('⚠️  Firebase Admin setup failed:', e.message);
}

// Helper: send push to all subscribers
async function broadcastPush(payload) {
  if (!webpush) return;
  try {
    const r = await db.execute('SELECT endpoint, p256dh, auth FROM push_subscriptions');
    const json = JSON.stringify(payload);
    const results = await Promise.allSettled(
      r.rows.map(sub =>
        webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          json
        )
      )
    );
    // Remove expired subscriptions (410 Gone or 404 Not Found)
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') {
        const code = results[i].reason?.statusCode;
        if (code === 410 || code === 404) {
          await db.execute({
            sql:  'DELETE FROM push_subscriptions WHERE endpoint = ?',
            args: [r.rows[i].endpoint],
          }).catch(() => {});
        }
      }
    }
    const sent = results.filter(r => r.status === 'fulfilled').length;
    console.log(`📨 Push sent to ${sent}/${r.rows.length} subscribers`);
  } catch (err) {
    console.error('Push broadcast error:', err.message);
  }
}

// ─── Stock Category Definitions ────────────────────────────────────────────────
const STOCK_CATEGORIES = [
  { id: 'cash',             label: 'CASH'                  },
  { id: 'steps',            label: 'STEPS'                 },
  { id: 'chittai',          label: 'CHITTAI'               },
  { id: 'collection',       label: 'COLLECTION'            },
  { id: 'chain_stock',      label: 'CHAIN STOCK'           },
  { id: 'drops_stock',      label: 'DROPS STOCK'           },
  { id: 'ring_stock',       label: 'RING STOCK'            },
  { id: 'metty_mookuthi',   label: 'METTY, MOOKUTHI STOCK' },
  { id: 'pathiram_stock',   label: 'PATHIRAM STOCK'        },
  { id: 'sl_stock',         label: 'SL STOCK'              },
  { id: 'kolusu_stock',     label: 'KOLUSU STOCK'          },
  { id: 'pathiram_sl_box',  label: 'PATHIRAM, SL BOX'      },
  { id: 'chain_arrange',    label: 'CHAIN ARRANGE'         },
  { id: 'drops_arrange',    label: 'DROPS ARRANGE'         },
  { id: 'tray_arrange',     label: 'TRAY ARRANGE'          },
  { id: 'silver_arrange',   label: 'SILVER ARRANGE'        },
  { id: 'morning_cleaning', label: 'MORNING CLEANING'      },
  { id: 'tea',              label: 'TEA'                   },
  { id: 'dustbin_cleaning', label: 'DUSTBIN CLEANING'      },
  { id: 'evening_cleaning', label: 'EVENING CLEANING'      },
  { id: 'dustbin_checking', label: 'DUSTBIN CHECKING'      },
  { id: 'shop_closing',     label: 'SHOP CLOSING'          },
  { id: 'shop_opening',     label: 'SHOP OPENING'          },
  { id: 'purse_bag_stock',  label: 'PURSE, BAG STOCK'      },
  { id: 'fan_cleaning',     label: 'FAN CLEANING'          },
  { id: 'maadi_cleaning',   label: 'MAADI CLEANING'        },
];
const VALID_IDS = new Set(STOCK_CATEGORIES.map(c => c.id));

// Stocks restricted to MALE employees only
const GENTS_STOCKS = new Set(['shop_opening', 'shop_closing']);

// Stocks where every slot must share the same city category (all IN_CITY or
// all OUT_OF_CITY) — never a mix — when auto-assign fills them.
const SAME_CITY_STOCKS = new Set(['tray_arrange', 'silver_arrange']);

// Which Assignment Rules toggle gates each same-city stock above.
const SAME_CITY_RULE_BY_STOCK = {
  tray_arrange: 'same_city_tray_arrange',
  silver_arrange: 'same_city_silver_arrange',
};

// Same-city stocks exempted from the check on manual ENTRY saves (the daily
// "what actually happened" page) — the rule still constrains AUTO-ASSIGN's
// own picks and the dashboard's auto-assign edit, just not manual entry.
const SAME_CITY_ENTRY_EXEMPT = new Set(['silver_arrange']);

// Stocks currently set inactive by owner (not shown in entry/auto-assign)
const INACTIVE_STOCKS = new Set();

// Stock conflict pairs — same person cannot be in both stocks on the same day
// { stock_id: Set<conflicting_stock_id> }  (stored bidirectionally)
const STOCK_CONFLICTS = {};

// ─── Assignment Rules — owner-toggleable on/off switches for the fixed rules
// below. Backed by the `assignment_rules` table; RULES_ENABLED is refreshed
// from it at boot and on every toggle. Each key here maps to a specific
// hard-coded behavior gated elsewhere in this file (search the id string).
const ASSIGNMENT_RULE_DEFS = [
  { id: 'same_city_tray_arrange',   label: 'TRAY ARRANGE: both slots must share one city category (In City or Out of City) — never mixed' },
  { id: 'same_city_silver_arrange', label: 'SILVER ARRANGE: both slots must share one city category (In City or Out of City) — never mixed' },
  { id: 'gents_only_shop',        label: 'SHOP OPENING & SHOP CLOSING: restricted to male staff only' },
  { id: 'forced_sunday_opener',   label: 'Every Sunday, PARIMANAM opens the shop first (if eligible and not on leave)' },
  { id: 'ladies_full_coverage',   label: 'Every day, make sure every active female staff member gets at least one stock (day-of-week rules always take priority)' },
  { id: 'auto_fill_cash',         label: 'CASH: auto-fill in Auto-Assign (whole-day duty — the cash person gets no other stock that day except MORNING CLEANING)' },
  { id: 'auto_fill_steps',        label: 'STEPS: auto-fill in Auto-Assign', defaultOn: false },
  { id: 'auto_fill_chittai',      label: 'CHITTAI: auto-fill in Auto-Assign', defaultOn: false },
];

// skip:true stocks (see STOCK_META) are left empty by Auto-Assign unless
// their auto-fill rule above is switched on.
const AUTO_FILL_RULE_BY_STOCK = { cash: 'auto_fill_cash', steps: 'auto_fill_steps', chittai: 'auto_fill_chittai' };
function autoFillEnabled(sid) {
  const ruleId = AUTO_FILL_RULE_BY_STOCK[sid];
  return !!ruleId && RULES_ENABLED[ruleId] === true;
}

// Whole-day stocks: whoever holds one can't hold any other stock that day,
// except the stocks in ALL_DAY_COMPATIBLE (done before the counter opens).
const ALL_DAY_STOCKS      = new Set(['cash']);
const ALL_DAY_COMPATIBLE  = new Set(['morning_cleaning']);
const RULES_ENABLED = {}; // id -> boolean, populated by loadAssignmentRules()

// Gated wrapper — each same-city stock's rule can be switched off individually
// from the Assignment Rules popup, in which case that stock is exempted.
function sameCityRuleActive(sid) {
  if (!SAME_CITY_STOCKS.has(sid)) return false;
  const ruleId = SAME_CITY_RULE_BY_STOCK[sid];
  return RULES_ENABLED[ruleId] !== false;
}

// ─── Stock metadata for auto-assignment ────────────────────────────────────────
// timing: time-slot keys used for conflict detection (24h HHMM strings, or 'any')
// group:  letter group — same person should not be in two stocks of same group (soft rule)
// days:   [day-of-week numbers] restriction — null = all days  (0=Sun,1=Mon,2=Tue…5=Fri,6=Sat)
// skip:   true = never auto-assign (CASH, STEPS)
const STOCK_META = {
  cash:             { timing: [],                group: null, days: null,   skip: true  },
  steps:            { timing: [],                group: null, days: null,   skip: true  },
  chittai:          { timing: [],                group: null, days: null,   skip: true  },
  collection:       { timing: ['1000'],          group: null, days: null,   skip: false },
  chain_stock:      { timing: ['1000','1700'],   group: 'T',  days: null,   skip: false },
  drops_stock:      { timing: ['1700'],          group: 'T',  days: null,   skip: false },
  ring_stock:       { timing: ['1700'],          group: 'T',  days: null,   skip: false },
  metty_mookuthi:   { timing: ['1000'],          group: 'T',  days: null,   skip: false },
  pathiram_stock:   { timing: ['1000'],          group: 'T',  days: [2, 5], skip: false },
  sl_stock:         { timing: ['1000'],          group: 'T',  days: [2, 5], skip: false },
  kolusu_stock:     { timing: ['1000'],          group: 'T',  days: [2, 5], skip: false },
  pathiram_sl_box:  { timing: ['1000'],          group: 'C',  days: [2, 5], skip: false },
  chain_arrange:    { timing: ['1000'],          group: 'D',  days: null,   skip: false },
  drops_arrange:    { timing: ['1100'],          group: 'D',  days: null,   skip: false },
  tray_arrange:     { timing: ['1930'],          group: null, days: null,   skip: false },
  silver_arrange:   { timing: ['1000'],          group: 'C',  days: null,   skip: false },
  morning_cleaning: { timing: ['0845'],          group: 'A',  days: null,   skip: false },
  tea:              { timing: ['1000','1600'],   group: null, days: null,   skip: false },
  dustbin_cleaning: { timing: ['1930'],          group: 'B',  days: null,   skip: false },
  evening_cleaning: { timing: ['1700'],          group: 'B',  days: null,   skip: false },
  dustbin_checking: { timing: ['1500'],          group: 'B',  days: null,   skip: false },
  shop_closing:     { timing: ['2130'],          group: null, days: null,   skip: false },
  shop_opening:     { timing: ['0845'],          group: null, days: null,   skip: false },
  purse_bag_stock:  { timing: ['any'],           group: null, days: null,   skip: false },
  fan_cleaning:     { timing: ['1000'],          group: 'A',  days: null,   skip: false },
  maadi_cleaning:   { timing: ['any'],           group: 'A',  days: null,   skip: false },
};

// ─── "Mark Done" window — earliest 24h HHMM a stock can be tapped done ────────
// (owner-defined, from the STOCK NAMES, STAFF & TIMING sheet). Window always
// runs through shop closing (9:30 PM). Marking before this time triggers a
// warning instead of recording it — see /api/done-marks below.
const MARK_DONE_WINDOW_START = {
  cash:             '0845',
  steps:            '0845',
  chittai:          '0845',
  collection:       '0940',
  chain_stock:      '0940',
  drops_stock:      '1640',
  ring_stock:       '1640',
  metty_mookuthi:   '0940',
  pathiram_stock:   '0940',
  sl_stock:         '0940',
  kolusu_stock:     '0940',
  pathiram_sl_box:  '0940',
  chain_arrange:    '0940',
  drops_arrange:    '0940',
  tray_arrange:     '1840',
  silver_arrange:   '0940',
  morning_cleaning: '0830',
  tea:              '0940',
  dustbin_cleaning: '1910',
  evening_cleaning: '1910',
  dustbin_checking: '1430',
  shop_closing:     '1845',
  shop_opening:     '0830',
  purse_bag_stock:  '0945',
  fan_cleaning:     '0945',
  maadi_cleaning:   '0945',
};

// Warning shown when someone tries to mark a stock done before its window
// opens. Tapping "Mark Done" again within 10s of seeing this confirms it
// anyway (see confirm flag in /api/done-marks).
const EARLY_MARK_DONE_MESSAGE = 'DO THE STOCK AND MARK DONE';

// Auto-assign: minimum days that must have passed since someone last did a
// stock before they're eligible for it again. Replaces the old "just not
// yesterday" rule, which was too easy to hit in practice — a small roster
// combined with other people getting siphoned off by an earlier-processed,
// same-time-slot stock could still land back on someone who'd done it only
// a couple of days before. Same safety valve as before: only falls back to
// re-picking someone within the gap if literally nobody else is eligible.
const MIN_REPEAT_GAP_DAYS = 3;

// Auto-assign's later fix-up passes (Load-Balance, Ladies Coverage) must not
// hand a stock back to someone who did it well short of a full rotation —
// a flat 3-day gap let e.g. a 26-person, 2-slot stock (≈13-day cycle) land
// on someone who'd done it only 4 days earlier. A full cycle is
// poolSize ÷ slotsPerDay days; we require at least this fraction of it,
// since real gaps naturally drift a little short of the ideal cycle.
// A stock that only runs on some weekdays (STOCK_META.days, e.g. COUNTER
// CLEANING on Thursdays) turns over once per run day, not once per calendar
// day, so its cycle is stretched by 7 ÷ run-days-per-week. Without that, a
// 26-person, 10-slot weekly stock got a 3-day gap and last week's doers
// always counted as "due" again — the same staff landed on it every week.
const CYCLE_GAP_FRACTION = 0.75;
function cycleGapDays(poolSize, slots, sid) {
  const runDays = STOCK_META[sid]?.days?.length || 7;
  return Math.max(MIN_REPEAT_GAP_DAYS,
    Math.floor((poolSize / Math.max(1, slots)) * (7 / runDays) * CYCLE_GAP_FRACTION));
}

// Full-rotation rule exception (owner's "Balanced" choice): a stock may pass
// to the next person in line, ahead of someone who has waited longer, only
// when that someone already holds at least this many stocks that day.
// Without it, strict rotation left the most-overdue person with 4–5 stocks
// while others got none.
const QUEUE_JUMP_MIN_LOAD = 3;

// Auto-assign Phase 1: soft cap of stocks per person per day. Someone at the
// cap is passed over only for a person who is properly due (cycleGapDays);
// otherwise they keep it, so the cap never hands a stock to a recent doer.
const DAILY_CAP = 2;

// Would `alias` be allowed to take on `takeOnStockId` on `date`, given they're
// simultaneously giving up `giveUpStockId` to `vacatingAlias` (the other side
// of the swap, who is leaving `takeOnStockId`)? Mirrors the checks already
// enforced ad-hoc in PUT /api/assignment/:date/:stock_id (timing overlap,
// STOCK_CONFLICTS, same-city), plus a gender check no existing save path
// performs server-side. Returns an error string, or null if allowed.
async function findSwapBlocker(date, alias, giveUpStockId, takeOnStockId, vacatingAlias) {
  const meta = STOCK_META[takeOnStockId];
  if (!meta) return 'Invalid stock';

  const leaveRes = await db.execute({ sql: 'SELECT 1 FROM leaves WHERE date = ? AND emp_alias = ?', args: [date, alias] });
  if (leaveRes.rows.length) {
    return `${alias} is on leave on ${date}.`;
  }

  if (GENTS_STOCKS.has(takeOnStockId)) {
    const g = await db.execute({ sql: 'SELECT gender FROM employees WHERE COALESCE(alias_name, name) = ?', args: [alias] });
    if (!isGenderEligible(g.rows[0]?.gender, true)) {
      const label = STOCK_CATEGORIES.find(c => c.id === takeOnStockId)?.label || takeOnStockId;
      return `${label} is restricted to male staff — ${alias} is not eligible.`;
    }
  }

  const otherRes = await db.execute({
    sql:  'SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND emp_alias = ? AND stock_id != ?',
    args: [date, alias, giveUpStockId],
  });
  for (const r of otherRes.rows) {
    const otherMeta = STOCK_META[r.stock_id];
    if (!otherMeta) continue;
    const otherLabel = STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id;
    if (hasTimingOverlap(meta.timing, otherMeta.timing)) {
      return `${alias} is already booked into a same-time stock today (${otherLabel}).`;
    }
    if (STOCK_CONFLICTS[takeOnStockId]?.has(r.stock_id)) {
      return `${alias} cannot be in both this stock and ${otherLabel} — they're set as conflicting stocks.`;
    }
  }

  if (sameCityRuleActive(takeOnStockId)) {
    const existingRes = await db.execute({
      sql:  'SELECT emp_alias FROM assignment WHERE date = ? AND stock_id = ? AND emp_alias != ? AND emp_alias != ?',
      args: [date, takeOnStockId, alias, vacatingAlias],
    });
    const otherAliases = existingRes.rows.map(r => r.emp_alias).filter(a => a !== undefined);
    if (otherAliases.length) {
      const allAliases = [alias, ...otherAliases];
      const cityRows = await db.execute({
        sql:  `SELECT COALESCE(alias_name, name) AS alias, COALESCE(city_category,'IN_CITY') AS city_category FROM employees WHERE COALESCE(alias_name, name) IN (${allAliases.map(() => '?').join(',')})`,
        args: allAliases,
      });
      const cityMap = {};
      cityRows.rows.forEach(r => { cityMap[r.alias] = r.city_category; });
      if (citiesConflict(allAliases.map(a => cityMap[a] || 'IN_CITY'))) {
        const label = STOCK_CATEGORIES.find(c => c.id === takeOnStockId)?.label || takeOnStockId;
        return `${label} cannot mix In City and Out of City staff — ${alias} isn't in the same city category as the others already on it.`;
      }
    }
  }

  return null;
}

// A stock someone gave up in an accepted swap can't be swapped away by them a
// second time until they've actually done it (marked it done) at least once
// since. Derived from swap_requests + done_marks history directly — no extra
// bookkeeping table needed. Returns an error string, or null if allowed.
async function findGiveUpCooldownBlocker(alias, stockId) {
  const last = await db.execute({
    sql: `SELECT resolved_at FROM swap_requests WHERE status = 'ACCEPTED' AND (
            (requester_alias = ? AND requester_stock_id = ?) OR (target_alias = ? AND target_stock_id = ?)
          ) ORDER BY resolved_at DESC LIMIT 1`,
    args: [alias, stockId, alias, stockId],
  });
  const lastGivenUp = last.rows[0]?.resolved_at;
  if (!lastGivenUp) return null;
  const doneSince = await db.execute({
    sql:  'SELECT 1 FROM done_marks WHERE alias = ? AND stock_id = ? AND marked_at > ? LIMIT 1',
    args: [alias, stockId, lastGivenUp],
  });
  if (!isGiveUpOnCooldown(lastGivenUp, doneSince.rows.length > 0)) return null;
  const label = STOCK_CATEGORIES.find(c => c.id === stockId)?.label || stockId;
  return `${alias} already swapped away ${label} and hasn't marked it done since — they need to do it at least once before swapping it away again.`;
}

const DAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

// Shared day-restriction check used by every write path (auto-assign generate,
// assignment save, entry-record add, entry submit) so a stock limited to
// specific weekdays (e.g. PATHIRAM STOCK on Tue/Fri) can't be saved for any
// other date through a different page than the one that originally enforced it.
function dayRestrictionError(stockId, date) {
  const meta = STOCK_META[stockId];
  if (!meta || !meta.days) return null;
  const dow = new Date(date + 'T12:00:00').getDay();
  if (meta.days.includes(dow)) return null;
  const label = STOCK_CATEGORIES.find(c => c.id === stockId)?.label || stockId;
  const allowed = meta.days.map(d => DAY_NAMES[d]).join('/');
  return `${label} can only be assigned on ${allowed} — ${date} is a ${DAY_NAMES[dow]}.`;
}

// Forced day-of-week assignments: { stock_id: { dow: alias } }  (0=Sun … 6=Sat)
// The named employee is always placed first for that stock on that day of week,
// provided they are eligible and not on leave (leave still takes priority).
const FORCED_DOW = {
  shop_opening: { 0: 'PARIMANAM' }, // Every Sunday: PARIMANAM opens the shop
};

// ─── Assignment seed data (from screenshot) ────────────────────────────────────
const T1 = ['tray_arrange','silver_arrange','morning_cleaning','tea','dustbin_cleaning','evening_cleaning','dustbin_checking','purse_bag_stock','fan_cleaning','maadi_cleaning','pathiram_sl_box'];
const T2 = [...T1, 'chain_arrange','drops_arrange'];
const T3 = [...T2, 'pathiram_stock','sl_stock','kolusu_stock'];
const T4 = [...T3, 'chain_stock','drops_stock','ring_stock','metty_mookuthi'];

const INITIAL_ASSIGNMENTS = [
  { alias: 'BHARATHI',     stocks: [...T4, 'collection'] },
  { alias: 'CHINNAMMAL',   stocks: [...T4]               },
  { alias: 'DEEPA',        stocks: [...T4, 'collection'] },
  { alias: 'DHANALAKSHMI', stocks: [...T4, 'cash']       },
  { alias: 'JEYANTHI',     stocks: [...T4]               },
  { alias: 'KAVYA',        stocks: [...T4, 'steps']      },
  { alias: 'MUTHUPRIYA',   stocks: [...T4, 'cash']       },
  { alias: 'NIVETHA',      stocks: [...T4]               },
  { alias: 'PANJU',        stocks: [...T1]               },
  { alias: 'PRIYANKA',     stocks: [...T4, 'steps']      },
  { alias: 'RAJI-1',       stocks: [...T4, 'collection'] },
  { alias: 'RAJI-2',       stocks: [...T4, 'collection'] },
  { alias: 'RANI',         stocks: [...T4]               },
  { alias: 'SAHANA',       stocks: [...T4, 'cash']       },
  { alias: 'SANTHIYA',     stocks: [...T4, 'steps']      },
  { alias: 'SHANTHI',      stocks: [...T4, 'steps']      },
  { alias: 'SUDHARSHINI',  stocks: [...T4, 'cash']       },
  { alias: 'TAMILSELVI',   stocks: [...T4, 'collection'] },
  { alias: 'VARSHINI',     stocks: [...T4, 'steps']      },
  { alias: 'VIDHYA',       stocks: [...T4, 'cash']       },
  { alias: 'VIJI-1',       stocks: [...T4]               },
  { alias: 'VIJI-2',       stocks: [...T4]               },
  { alias: 'VISHNUPRIYA',  stocks: [...T4]               },
  { alias: 'YAMUNA',       stocks: [...T4, 'cash']       },
  { alias: 'YOGAPRIYA',    stocks: [...T4, 'collection'] },
];

// ─── DB init ───────────────────────────────────────────────────────────────────
async function loadCustomStocks() {
  try {
    const rows = await db.execute('SELECT * FROM custom_stocks ORDER BY created_at');
    rows.rows.forEach(r => {
      const timingArr = r.timing ? r.timing.split(',') : ['any'];
      if (VALID_IDS.has(r.id)) {
        // Built-in stock — apply saved overrides (label, timing, slots, gents, days)
        const cat = STOCK_CATEGORIES.find(c => c.id === r.id);
        if (cat) cat.label = r.label;
        if (STOCK_META[r.id]) {
          STOCK_META[r.id].timing = timingArr;
          STOCK_META[r.id].days   = r.days ? r.days.split(',').map(Number) : null;
        }
        ENTRY_COUNTS[r.id] = r.slots || ENTRY_COUNTS[r.id];
        if (r.gents) GENTS_STOCKS.add(r.id); else GENTS_STOCKS.delete(r.id);
        return;
      }
      STOCK_CATEGORIES.push({ id: r.id, label: r.label, custom: true });
      VALID_IDS.add(r.id);
      STOCK_META[r.id]   = { timing: timingArr, group: r.grp || null, days: r.days ? r.days.split(',').map(Number) : null, skip: false };
      ENTRY_COUNTS[r.id] = r.slots || 1;
      if (r.gents) GENTS_STOCKS.add(r.id);
    });
    if (rows.rows.length) console.log(`✅ Loaded ${rows.rows.length} custom stock(s): ${rows.rows.map(r=>r.id).join(', ')}`);
  } catch (e) { console.error('loadCustomStocks:', e.message); }
}

async function loadStockStatus() {
  try {
    const rows = await db.execute('SELECT stock_id FROM stock_status WHERE is_active = 0');
    INACTIVE_STOCKS.clear();
    rows.rows.forEach(r => INACTIVE_STOCKS.add(r.stock_id));
    if (INACTIVE_STOCKS.size) console.log(`⏸️  Inactive stocks: ${[...INACTIVE_STOCKS].join(', ')}`);
  } catch (e) { console.error('loadStockStatus:', e.message); }
}

async function loadStockConflicts() {
  try {
    const rows = await db.execute('SELECT stock_a, stock_b FROM stock_conflicts');
    Object.keys(STOCK_CONFLICTS).forEach(k => delete STOCK_CONFLICTS[k]);
    rows.rows.forEach(r => {
      if (!STOCK_CONFLICTS[r.stock_a]) STOCK_CONFLICTS[r.stock_a] = new Set();
      STOCK_CONFLICTS[r.stock_a].add(r.stock_b);
    });
  } catch (_) {}
}

async function loadAssignmentRules() {
  try {
    const rows = await db.execute('SELECT id, enabled FROM assignment_rules');
    const byId = {};
    rows.rows.forEach(r => { byId[r.id] = !!r.enabled; });
    ASSIGNMENT_RULE_DEFS.forEach(def => { RULES_ENABLED[def.id] = byId[def.id] !== undefined ? byId[def.id] : def.defaultOn !== false; });
  } catch (e) { console.error('loadAssignmentRules:', e.message); }
}

async function initDB() {
  try {
    await db.execute('SELECT 1');
    console.log('✅ Connected to Turso database');

    try { await db.execute(`ALTER TABLE employees ADD COLUMN alias_name TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE custom_stocks ADD COLUMN days TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN designation TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN pin_hash TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN invite_code TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN email TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN password_hash TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN registered_at TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN pin_plain TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN password_plain TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN last_login TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN is_active INTEGER DEFAULT 1`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN city_category TEXT DEFAULT 'IN_CITY'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN last_seen_at TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN camera TEXT DEFAULT 'NOT ALLOWED'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN storage TEXT DEFAULT 'NOT ALLOWED'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE employees ADD COLUMN location TEXT DEFAULT 'NOT ALLOWED'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE leaves ADD COLUMN booked_by TEXT`); } catch (_) {}
    try { await db.execute(`ALTER TABLE leaves ADD COLUMN leave_type TEXT DEFAULT 'FULL'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE push_subscriptions ADD COLUMN emp_alias TEXT`); } catch (_) {}

    // Leave cancellation approval requests
    await db.execute(`
      CREATE TABLE IF NOT EXISTS leave_cancel_requests (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        leave_id     INTEGER NOT NULL UNIQUE,
        leave_date   TEXT NOT NULL,
        emp_alias    TEXT NOT NULL,
        requested_at TEXT DEFAULT (datetime('now','localtime')),
        status       TEXT DEFAULT 'PENDING'
      )
    `);

    // Staff feedback box — free-text notes from any employee straight to the developer
    await db.execute(`
      CREATE TABLE IF NOT EXISTS feedback (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        emp_alias  TEXT NOT NULL,
        message    TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        is_read    INTEGER DEFAULT 0
      )
    `);

    // Stock data tables
    for (const cat of STOCK_CATEGORIES) {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS stock_${cat.id} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL, stock TEXT, name TEXT, entry_by TEXT,
          created_at TEXT DEFAULT (datetime('now','localtime'))
        )
      `);
    }

    // Leaves table
    await db.execute(`
      CREATE TABLE IF NOT EXISTS leaves (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        emp_alias  TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        UNIQUE(date, emp_alias)
      )
    `);

    // Leave bookings metadata (who booked each leave: ADMIN or SELF)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS leave_bookings (
        date       TEXT NOT NULL,
        emp_alias  TEXT NOT NULL,
        booked_by  TEXT NOT NULL,
        booked_at  TEXT DEFAULT (datetime('now','localtime')),
        PRIMARY KEY(date, emp_alias)
      )
    `);

    // Log of every stock slot reassignSlotsForLeave() has touched — lets the
    // owner see who a stock moved from/to, and (for reason='LEAVE') offers
    // restoring it to the original person after a leave cancellation is
    // approved, since approving a cancellation otherwise has no effect on
    // the assignment it already caused.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS leave_reassignments (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        leave_date TEXT NOT NULL,
        emp_alias  TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        to_alias   TEXT,
        reason     TEXT DEFAULT 'LEAVE',
        restored   INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // Push subscriptions table
    await db.execute(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint   TEXT NOT NULL UNIQUE,
        p256dh     TEXT,
        auth       TEXT,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // Assignments table
    await db.execute(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid     TEXT PRIMARY KEY,
        data    TEXT NOT NULL,
        expires INTEGER NOT NULL
      )
    `);

    // Clean up expired sessions on startup
    await db.execute({ sql: 'DELETE FROM sessions WHERE expires <= ?', args: [Date.now()] }).catch(() => {});

    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_assignments (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        stock_id  TEXT NOT NULL,
        emp_alias TEXT NOT NULL,
        UNIQUE(stock_id, emp_alias)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS assignment (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        emp_alias  TEXT NOT NULL,
        entry_by   TEXT DEFAULT '',
        source     TEXT DEFAULT 'AUTO-ASSIGN',
        is_extra   INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(date, stock_id, emp_alias)
      )
    `);
    // is_extra: an owner-added "+" helper pick in auto-assign.html, beyond
    // the stock's normal slot count (ENTRY_COUNTS) — a real tracked
    // assignment like any other, just excluded from the slot-count cap.
    try { await db.execute(`ALTER TABLE assignment ADD COLUMN is_extra INTEGER DEFAULT 0`); } catch (_) {}

    // Entries table — stores actual work submitted by employees (separate from planned assignments)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS entries (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        emp_alias  TEXT NOT NULL,
        entry_by   TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(date, stock_id, emp_alias)
      )
    `);

    // Done marks — a staff member self-reporting they finished a stock they're
    // assigned to today. Powers the dashboard streak bar and pre-selects their
    // name (not a saved entry) in that stock's dropdown on the Entry page.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS done_marks (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        alias      TEXT NOT NULL,
        marked_at  TEXT DEFAULT (datetime('now')),
        UNIQUE(date, stock_id, alias)
      )
    `);

    // Stock swap requests — a staff member offering to trade their assigned
    // stock for another staff member's, today/tomorrow only. Must be accepted
    // by the target before the underlying `assignment` rows are touched.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS swap_requests (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        date               TEXT NOT NULL,
        requester_alias    TEXT NOT NULL,
        requester_stock_id TEXT NOT NULL,
        target_alias       TEXT NOT NULL,
        target_stock_id    TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'PENDING',
        requested_at       TEXT DEFAULT (datetime('now','localtime')),
        resolved_at        TEXT
      )
    `);
    try { await db.execute(`ALTER TABLE swap_requests ADD COLUMN stale_notified_at TEXT`); } catch (_) {}

    // Morning digest — tracks which staff already got today's "here's what
    // you're on today" push, so checkMorningDigest() never double-sends.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS morning_digest_sent (
        date  TEXT NOT NULL,
        alias TEXT NOT NULL,
        UNIQUE(date, alias)
      )
    `);
    // App/page errors reported by phones and browsers (errors.html)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS client_errors (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        msg      TEXT NOT NULL,
        src      TEXT NOT NULL DEFAULT '',
        line     INTEGER DEFAULT 0,
        page     TEXT NOT NULL DEFAULT '',
        device   TEXT,
        who      TEXT,
        count    INTEGER DEFAULT 1,
        first_at TEXT,
        last_at  TEXT,
        UNIQUE(msg, src, page)
      )
    `);
    // Notice banner the owner sets on notice.html (one notice; shows on the dashboard from date_from to date_to)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS app_notice (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        top_line   TEXT,
        heading    TEXT,
        body       TEXT,
        date_from  TEXT,
        date_to    TEXT,
        updated_at TEXT
      )
    `);
    // today's notice (was written into the page before this tool existed)
    await db.execute({
      sql: "INSERT OR IGNORE INTO app_notice (id, top_line, heading, body, date_from, date_to, updated_at) VALUES (1, ?, ?, ?, '2026-11-28', '2026-11-28', '2026-11-28 v2')",
      args: ['அப்பச்சி ஜூவல்லரி பணியாளர்கள் அனைவருக்கும்', 'அறிவிப்பு',
        'ஏற்கனவே நடைமுறையில் இருந்த காலை 9:46 மணிக்கு மேல் வருபவர்கள் அரை நாள் விடுப்பாகக் கருதப்படும் விதிமுறையில் மாற்றம் செய்யப்பட்டு, 01/12/2026 முதல் காலை 9:51 மணிக்கு மேல் பணிக்கு வருபவர்கள் அரை நாள் விடுப்பாகக் கருதப்படுவார்கள்.'],
    });
    // Evening preview — one "tomorrow's stocks" push per person per day (date = tomorrow)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS evening_preview_sent (
        date  TEXT NOT NULL,
        alias TEXT NOT NULL,
        UNIQUE(date, alias)
      )
    `);
    // Leave reminder — one "your leave is tomorrow" push per leave day (date = the leave day)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS leave_reminder_sent (
        date  TEXT NOT NULL,
        alias TEXT NOT NULL,
        UNIQUE(date, alias)
      )
    `);

    // Stock Entry reminder — tracks which owner already got today's 8:00 PM
    // "Time for the Stock Entry" nudge, so checkStockEntryReminder() never
    // double-sends. Same idempotency shape as morning_digest_sent.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_entry_reminder_sent (
        date  TEXT NOT NULL,
        alias TEXT NOT NULL,
        UNIQUE(date, alias)
      )
    `);

    // Manual Stock Entry picks — a row per (date, stock, alias) the owner
    // hand-typed into a Stock Entry dropdown rather than the staff member
    // actually tapping Mark Done (or a gents stock autofilling from the
    // roster). Just a log now (no monthly cap enforced against it) —
    // stock-entry.html tags which picks were manual client-side and sends
    // them as `manualPicks`; other callers of that endpoint (entry.html,
    // AUTO-ASSIGN saves) never send that field, so nothing here applies to
    // them.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS manual_entry_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        alias      TEXT NOT NULL,
        entry_by   TEXT,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_manual_entry_log_month_alias ON manual_entry_log (alias, date)`);

    // Stock reminders — tracks the "10 minutes before due" push sent to a
    // staff member for a stock they're assigned today, so checkStockReminders()
    // never double-sends and POST /api/done-marks can find + cancel the
    // matching pinned notification once they actually mark it done.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_reminders (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        date         TEXT NOT NULL,
        stock_id     TEXT NOT NULL,
        alias        TEXT NOT NULL,
        timing       TEXT NOT NULL,
        sent_at      TEXT DEFAULT (datetime('now','localtime')),
        cancelled_at TEXT,
        UNIQUE(date, stock_id, alias, timing)
      )
    `);

    // FCM tokens table — native Android push (one token per device)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS fcm_tokens (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        emp_alias  TEXT NOT NULL,
        token      TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);

    // Custom stocks created by admin at runtime
    await db.execute(`
      CREATE TABLE IF NOT EXISTS custom_stocks (
        id         TEXT PRIMARY KEY,
        label      TEXT NOT NULL,
        timing     TEXT NOT NULL DEFAULT 'any',
        grp        TEXT,
        days       TEXT,
        slots      INTEGER NOT NULL DEFAULT 1,
        gents      INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // Active/inactive status per stock (row present = overridden; default is active)
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_status (
        stock_id  TEXT PRIMARY KEY,
        is_active INTEGER NOT NULL DEFAULT 1
      )
    `);

    // Conflict pairs — same person cannot be in both stocks on the same day
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_conflicts (
        stock_a TEXT NOT NULL,
        stock_b TEXT NOT NULL,
        PRIMARY KEY (stock_a, stock_b)
      )
    `);

    // Owner-toggleable on/off switches for the fixed assignment rules listed
    // in ASSIGNMENT_RULE_DEFS above (shown as checkboxes in the Assignment
    // Rules popup on the Auto-Assign page).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS assignment_rules (
        id         TEXT PRIMARY KEY,
        enabled    INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);
    for (const def of ASSIGNMENT_RULE_DEFS) {
      await db.execute({ sql: 'INSERT OR IGNORE INTO assignment_rules (id, enabled) VALUES (?, ?)', args: [def.id, def.defaultOn === false ? 0 : 1] });
    }

    // Temporary rotation-priority nudges from the owner's free-text Workload
    // Directive box (e.g. "increase work for X slightly for 1 week") — a soft
    // bias applied to auto-assign's sort, never to hard rules (leave/conflict/
    // day-restriction). Parsed locally, no external API involved.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS workload_bias (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        emp_alias     TEXT NOT NULL,
        direction     TEXT NOT NULL,
        intensity     INTEGER NOT NULL,
        duration_days INTEGER NOT NULL,
        raw_text      TEXT,
        created_by    TEXT,
        created_at    TEXT DEFAULT (datetime('now','localtime')),
        expires_at    TEXT NOT NULL
      )
    `);

    // Pin directives from the same free-text Workload Directive box (e.g. "put
    // Raji-2 in Ring Stock for the next 10 days") — forces that person into
    // that stock in Auto-Assign for the stated period, same soft-precedence
    // as FORCED_DOW: only applies when they're already eligible for the stock
    // and free (never overrides leave/conflicts/day-restriction).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS pin_directives (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        emp_alias   TEXT NOT NULL,
        stock_id    TEXT NOT NULL,
        raw_text    TEXT,
        created_by  TEXT,
        created_at  TEXT DEFAULT (datetime('now','localtime')),
        expires_at  TEXT NOT NULL
      )
    `);

    // Tracks who currently occupies each "next to attend" queue slot (computed
    // client-side from the Sales app's Firestore data, synced here so we can
    // tell who's genuinely new to the queue and only notify them once, even
    // though every viewer's dashboard re-submits the same ranking on load.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS next_to_attend (
        staff_type TEXT NOT NULL,
        rank       INTEGER NOT NULL,
        alias      TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now','localtime')),
        PRIMARY KEY (staff_type, rank)
      )
    `);

    // ─── Mark Done streak / stock-duty-free reward ─────────────────────────
    // streak_state: one row per in-scope employee, tracks their rolling
    // Mark Done completion streak (as a 0-100 percent, see rollForwardStreak)
    // and how many earned rewards are banked but not yet released (round-robin
    // fairness gate — see the release pass in /api/auto-assign).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS streak_state (
        alias              TEXT PRIMARY KEY,
        first_active_date  TEXT,
        progress_percent   REAL NOT NULL DEFAULT 0,
        required_count     INTEGER NOT NULL DEFAULT 14,
        pending_rewards    INTEGER NOT NULL DEFAULT 0,
        last_evaluated     TEXT,
        updated_at         TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // stock_claims: "claim a stock for today" — one per person per day (UNIQUE).
    // from_alias = the teammate it was taken from ('' = an open slot).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_claims (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        date       TEXT NOT NULL,
        alias      TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        from_alias TEXT DEFAULT '',
        claimed_at TEXT DEFAULT (datetime('now','localtime')),
        UNIQUE(date, alias)
      )
    `);

    // device_prefs: what each staff member's phone is set to (companion animation,
    // theme) — reported by the dashboard on open / change; owner-only report.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS device_prefs (
        alias      TEXT PRIMARY KEY,
        companion  TEXT,
        theme      TEXT,
        device     TEXT,
        updated_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // reward_days: a released (dated) stock-duty-free reward — auto-assign
    // treats a row here exactly like an on-leave/disabled exclusion for that
    // alias+date. Only ever inserted once the round-robin gate releases it.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS reward_days (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        alias       TEXT NOT NULL,
        reward_date TEXT NOT NULL,
        granted_at  TEXT DEFAULT (datetime('now','localtime')),
        UNIQUE(alias, reward_date)
      )
    `);

    // streak_log: one row per evaluated day that actually did something to
    // the streak (neutral days — nothing assigned, or on leave — are never
    // logged, there's nothing worth showing). Powers the "history roll"
    // opened by tapping the streak badge. event is one of COMPLETED /
    // INCOMPLETE / MISMATCH / REWARD_EARNED — see rollForwardStreak.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS streak_log (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        alias     TEXT NOT NULL,
        date      TEXT NOT NULL,
        event     TEXT NOT NULL,
        delta     REAL NOT NULL DEFAULT 0,
        detail    TEXT,
        logged_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);

    // ─── Streak reward: skip tickets (replaces the old stock-duty-free day) ──
    // streak_reward_grants: at most one alias may cross 100% streak on any
    // given calendar date — `date` is the primary key, so whichever alias's
    // rollForwardStreak reaches the crossing first for that date wins the
    // INSERT; everyone else that day is held at 99% and re-attempts later
    // (see rollForwardStreak). This is the "not more than 1 staff to 100%
    // per day" rule.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS streak_reward_grants (
        date  TEXT PRIMARY KEY,
        alias TEXT NOT NULL
      )
    `);

    // staff_tickets: one row per alias, holding at most 1 ticket at a time
    // (count is 0 or 1 by construction — see grantTicket / redeem-ticket).
    // expiry_date is 7 days after granted_date; checked lazily on read/use,
    // same no-cron pattern as the streak itself.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS staff_tickets (
        alias        TEXT PRIMARY KEY,
        count        INTEGER NOT NULL DEFAULT 0,
        granted_date TEXT,
        expiry_date  TEXT
      )
    `);

    // ticket_skips: an alias spending their ticket to skip one stock category
    // going forward. Stays active — excluded from auto-assign for that stock
    // — until every OTHER staff member currently on that stock's roster has
    // been assigned it at least once since (see ticket_skip_progress), at
    // which point it's deactivated and the stock becomes assignable to this
    // alias again. Progress is only ever recorded against real SAVED
    // assignments (PUT /api/assignment/:date/:stock_id), never previews.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS ticket_skips (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        alias      TEXT NOT NULL,
        stock_id   TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        active     INTEGER NOT NULL DEFAULT 1
      )
    `);
    await db.execute(`
      CREATE TABLE IF NOT EXISTS ticket_skip_progress (
        skip_id INTEGER NOT NULL,
        alias   TEXT NOT NULL,
        PRIMARY KEY (skip_id, alias)
      )
    `);

    // tag_reports: one row per Tagging Excel uploaded on the Availability Checking page.
    // items is a JSON array of [tagNo, productGroup, product, qty, weight, tagDate, supplier].
    await db.execute(`
      CREATE TABLE IF NOT EXISTS tag_reports (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        file_name   TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        uploaded_by TEXT,
        item_count  INTEGER NOT NULL,
        total_wt    REAL NOT NULL,
        items       TEXT NOT NULL
      )
    `);

    // Restocking page. restock_stock: latest Tagging data per counter + product group —
    // a new upload replaces only the groups present in that file, so groups can
    // be uploaded one file at a time. items is a JSON array of
    // [tagNo, product, printName, qty, weight, sold(0/1), soldOn, tagDate, supplier, size?].
    await db.execute(`
      CREATE TABLE IF NOT EXISTS restock_stock (
        group_name  TEXT PRIMARY KEY,
        file_name   TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        uploaded_by TEXT,
        items       TEXT NOT NULL
      )
    `);
    // restock_targets: the owner's fixed weight ranges per product, each with a qty.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS restock_targets (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        group_name TEXT NOT NULL,
        product    TEXT NOT NULL,
        min_wt     REAL NOT NULL,
        max_wt     REAL NOT NULL,
        qty        INTEGER NOT NULL
      )
    `);
    // Products whose ranges were auto-calculated once — so ranges the owner
    // deleted on purpose aren't auto-filled again on the next load/upload.
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_auto_done (product TEXT PRIMARY KEY)`);
    // …kept per counter + product (rows from before counters are KOLUSU)
    const autoCols = await db.execute(`PRAGMA table_info(restock_auto_done)`);
    if (!autoCols.rows.some(c => c.name === 'counter')) {
      await db.batch([
        `CREATE TABLE restock_auto_done_new (counter TEXT NOT NULL, product TEXT NOT NULL, PRIMARY KEY (counter, product))`,
        `INSERT INTO restock_auto_done_new (counter, product) SELECT 'KOLUSU', product FROM restock_auto_done`,
        `DROP TABLE restock_auto_done`,
        `ALTER TABLE restock_auto_done_new RENAME TO restock_auto_done`,
      ], 'write');
    }
    // Products with no target that the owner marked "Not needed" — kept out of the Unfixed list.
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_skipped (product TEXT PRIMARY KEY, skipped_at TEXT, skipped_by TEXT)`);
    // A short note per product (e.g. "ask for thinner design") — shown on the page and in the supplier's Excel sheet
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_notes (counter TEXT NOT NULL, product TEXT NOT NULL, note TEXT NOT NULL, updated_at TEXT, updated_by TEXT, PRIMARY KEY (counter, product))`);
    // What changed in each group between its last two imports: data = { [product]: [soldN, soldWt, newN, newWt] }
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_import_diff (counter TEXT NOT NULL, group_name TEXT NOT NULL, prev_at TEXT, at TEXT, data TEXT NOT NULL, PRIMARY KEY (counter, group_name))`);
    // Supplier merges: Tagging supplier name `alias` is treated as `main` everywhere on the Restocking pages.
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_supplier_merge (alias TEXT PRIMARY KEY, main TEXT NOT NULL)`);
    // Saved filter presets on the Restocking page (named views)
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_presets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, data TEXT NOT NULL, created_by TEXT, created_at TEXT)`);
    // Order status per counter + product. tags = JSON list of the tag numbers in stock when it was
    // marked Ordered — the page clears the status once a new tag (fresh stock) shows up.
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_status (counter TEXT NOT NULL, product TEXT NOT NULL, status TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', set_at TEXT, set_by TEXT, PRIMARY KEY (counter, product))`);
    // Ordered → ARRIVED (kept, not deleted) once new stock shows up; arrived_at = when that was seen
    const statusCols = await db.execute(`PRAGMA table_info(restock_status)`);
    if (!statusCols.rows.some(c => c.name === 'arrived_at')) await db.execute(`ALTER TABLE restock_status ADD COLUMN arrived_at TEXT`);
    // Not required: NULL = until the next stock import, 'NEVER' = until changed by hand, 'YYYY-MM-DD' = until the end of that day
    if (!statusCols.rows.some(c => c.name === 'until_at')) await db.execute(`ALTER TABLE restock_status ADD COLUMN until_at TEXT`);
    // Counters (KOLUSU, SL): stock is kept per counter + group, and SL targets are per Product Size too.
    // Everything saved before counters existed was KOLUSU.
    const stockCols = await db.execute(`PRAGMA table_info(restock_stock)`);
    if (!stockCols.rows.some(c => c.name === 'counter')) {
      await db.batch([
        `CREATE TABLE restock_stock_new (
          counter     TEXT NOT NULL,
          group_name  TEXT NOT NULL,
          file_name   TEXT NOT NULL,
          uploaded_at TEXT NOT NULL,
          uploaded_by TEXT,
          items       TEXT NOT NULL,
          PRIMARY KEY (counter, group_name)
        )`,
        `INSERT INTO restock_stock_new (counter, group_name, file_name, uploaded_at, uploaded_by, items)
           SELECT 'KOLUSU', group_name, file_name, uploaded_at, uploaded_by, items FROM restock_stock`,
        `DROP TABLE restock_stock`,
        `ALTER TABLE restock_stock_new RENAME TO restock_stock`,
      ], 'write');
    }
    try { await db.execute(`ALTER TABLE restock_targets ADD COLUMN counter TEXT NOT NULL DEFAULT 'KOLUSU'`); } catch (_) {}
    try { await db.execute(`ALTER TABLE restock_targets ADD COLUMN size TEXT NOT NULL DEFAULT ''`); } catch (_) {}
    // Last supplier each product was tagged from (raw Tagging name) — remembered so a product that sells out
    // still shows who to reorder from. tag_ms = Tag Date of that piece; only a newer tag replaces it.
    await db.execute(`CREATE TABLE IF NOT EXISTS restock_last_supplier (counter TEXT NOT NULL, product TEXT NOT NULL, supplier TEXT NOT NULL, tag_ms INTEGER NOT NULL DEFAULT -1, seen_at TEXT, PRIMARY KEY (counter, product))`);
    const lsAny = await db.execute(`SELECT 1 FROM restock_last_supplier LIMIT 1`);
    if (!lsAny.rows.length) {
      const st = await db.execute(`SELECT counter, group_name, items FROM restock_stock`);
      // Older Availability Checking uploads (items: [tag, group, product, qty, wt, tagDate, supplier]) have no counter →
      // saved under '*', used only when the product's own counter has nothing remembered
      const tr = await db.execute(`SELECT items FROM tag_reports`);
      const old = tr.rows.map(r => ['*', '', JSON.parse(r.items).map(x => [x[0], x[2], '', x[3], x[4], '', '', x[5], x[6], ''])]);
      await rememberSuppliers(old.concat(st.rows.map(r => [r.counter, r.group_name, JSON.parse(r.items)])), new Date().toISOString());
    }
    // Typos (SQL_SPELL_FIXES) corrected in what is already saved — uploads are corrected as they come in. Runs each start; a no-op once clean.
    // Where both spellings exist the correct one is kept (targets of the wrong one are dropped, not doubled).
    const FIX = c => SQL_SPELL_FIXES.reduce((s, [a, b]) => `REPLACE(${s}, '${a}', '${b}')`, c);
    const BAD = c => `${c} <> ${FIX(c)}`;
    const stockFix = [];
    for (const r of (await db.execute(`SELECT counter, group_name, items FROM restock_stock`)).rows) {
      const items = r.items, fixed = JSON.stringify(JSON.parse(items).map(fixRestockItem));
      if (fixed !== items) stockFix.push({ sql: 'UPDATE restock_stock SET items = ? WHERE counter = ? AND group_name = ?', args: [fixed, r.counter, r.group_name] });
    }
    for (const r of (await db.execute(`SELECT id, items FROM tag_reports`)).rows) {
      const items = r.items, fixed = JSON.stringify(JSON.parse(items).map(it => { const o = it.map(fixSpelling); o[2] = fixProduct(o[2]); return o; }));
      if (fixed !== items) stockFix.push({ sql: 'UPDATE tag_reports SET items = ? WHERE id = ?', args: [fixed, r.id] });
    }
    // Target sizes cleaned the same way ("16 IN" → "16"). A range that then matches another of the same product exactly
    // (same size + weights) is merged into it, keeping the bigger qty. Order statuses with the old size follow it.
    {
      const tg = (await db.execute(`SELECT id, counter, product, size, min_wt, max_wt, qty FROM restock_targets WHERE size IS NOT NULL AND size <> ''`)).rows;
      const keep = new Map();
      for (const t of tg) if (fixSize(t.size) === t.size) keep.set([t.counter, t.product, t.size, t.min_wt, t.max_wt].join('\u001F'), t);
      for (const t of tg) {
        const ns = fixSize(t.size);
        if (ns === t.size) continue;
        const k = [t.counter, t.product, ns, t.min_wt, t.max_wt].join('\u001F'), same = keep.get(k);
        if (same) {
          stockFix.push({ sql: 'DELETE FROM restock_targets WHERE id = ?', args: [t.id] });
          if (Number(t.qty) > Number(same.qty)) { same.qty = t.qty; stockFix.push({ sql: 'UPDATE restock_targets SET qty = ? WHERE id = ?', args: [t.qty, same.id] }); }
        } else {
          keep.set(k, { ...t, size: ns });
          stockFix.push({ sql: 'UPDATE restock_targets SET size = ? WHERE id = ?', args: [ns, t.id] });
        }
        // status key = product␟size␟min␟max
        const sep = '\u001F', oldKey = [t.product, String(t.size).trim(), Number(t.min_wt), Number(t.max_wt)].join(sep);
        const newKey = [t.product, ns, Number(t.min_wt), Number(t.max_wt)].join(sep);
        stockFix.push({ sql: 'UPDATE OR IGNORE restock_status SET product = ? WHERE counter = ? AND product = ?', args: [newKey, t.counter, oldKey] },
                      { sql: 'DELETE FROM restock_status WHERE counter = ? AND product = ?', args: [t.counter, oldKey] });
      }
    }
    await db.batch([
      ...stockFix,
      `UPDATE OR IGNORE restock_stock SET group_name = ${FIX('group_name')} WHERE ${BAD('group_name')}`,
      `DELETE FROM restock_targets WHERE ${BAD('product')} AND EXISTS (SELECT 1 FROM restock_targets t2 WHERE t2.counter = restock_targets.counter AND t2.product = ${FIX('restock_targets.product')})`,
      `UPDATE restock_targets SET product = ${FIX('product')}, group_name = ${FIX('group_name')} WHERE ${BAD('product')} OR ${BAD('group_name')}`,
      ...['restock_status', 'restock_notes', 'restock_last_supplier', 'restock_auto_done'].flatMap(t => [
        `UPDATE OR IGNORE ${t} SET product = ${FIX('product')} WHERE ${BAD('product')}`,
        `DELETE FROM ${t} WHERE ${BAD('product')}`,
      ]),
      `UPDATE OR IGNORE restock_skipped SET product = ${FIX('product')} WHERE ${BAD('product')}`,
      `DELETE FROM restock_skipped WHERE ${BAD('product')}`,
      `UPDATE restock_import_diff SET data = ${FIX('data')} WHERE ${BAD('data')}`,
    ], 'write');

    // Page access per staff member — ticked by the owner on the Home page.
    // First run only: staff already signed up keep what they had before
    // (Stocks for all, Leaves for COMPUTER, the old ID grants). Anyone who
    // signs up after this starts with nothing until the owner ticks pages.
    await db.execute(`CREATE TABLE IF NOT EXISTS page_access (emp_id INTEGER NOT NULL, page TEXT NOT NULL, set_at TEXT, set_by TEXT, PRIMARY KEY (emp_id, page))`);
    const seeded = await db.execute(`SELECT 1 FROM page_access WHERE emp_id = 0 AND page = '__seeded'`);
    if (!seeded.rows.length) {
      const emps = await db.execute(`SELECT id, designation FROM employees WHERE registered_at IS NOT NULL`);
      const now = new Date().toISOString();
      const stmts = [{ sql: `INSERT OR IGNORE INTO page_access (emp_id, page, set_at, set_by) VALUES (0, '__seeded', ?, 'system')`, args: [now] }];
      for (const e of emps.rows) {
        const id = Number(e.id);
        const pages = ['stocks'];
        if (STOCK_ENTRY_ACCESS_IDS.has(id)) pages.push('stock_entry');
        if (REORDER_ACCESS_IDS.has(id)) pages.push('reorder', 'restock');
        for (const p of pages) stmts.push({ sql: `INSERT OR IGNORE INTO page_access (emp_id, page, set_at, set_by) VALUES (?, ?, ?, 'system')`, args: [id, p, now] });
      }
      await db.batch(stmts, 'write');
    }
    // Staff Master: common details kept on the employee row, plus photo and
    // Aadhaar files kept here in the DB (private — only the owner can fetch them)
    for (const col of ['phone TEXT', 'address TEXT', 'joining_date TEXT', 'leaving_date TEXT']) {
      try { await db.execute(`ALTER TABLE employees ADD COLUMN ${col}`); } catch (_) {}
    }
    await db.execute(`CREATE TABLE IF NOT EXISTS employee_files (emp_id INTEGER NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, name TEXT, data TEXT NOT NULL, uploaded_at TEXT, uploaded_by TEXT, PRIMARY KEY (emp_id, kind))`);

    // Leaves left the tick list — it follows its own rule (OWNER + COMPUTER)
    await db.execute(`DELETE FROM page_access WHERE page = 'leaves'`);
    await seedMobileTabs();
    await loadPageAccess();

    // One-time migration: move old source='ENTRY' rows from assignment → entries
    await db.execute(`
      INSERT OR IGNORE INTO entries (date, stock_id, emp_alias, entry_by, created_at)
      SELECT date, stock_id, emp_alias, COALESCE(entry_by,''), COALESCE(created_at, datetime('now'))
      FROM assignment WHERE source = 'ENTRY'
    `);
    await db.execute(`DELETE FROM assignment WHERE source = 'ENTRY'`);

    // Seed if empty
    const row = await db.execute('SELECT COUNT(*) as n FROM stock_assignments');
    if (Number(row.rows[0].n) === 0) {
      let total = 0;
      for (const emp of INITIAL_ASSIGNMENTS) {
        for (const sid of emp.stocks) {
          await db.execute({
            sql: 'INSERT OR IGNORE INTO stock_assignments (stock_id, emp_alias) VALUES (?, ?)',
            args: [sid, emp.alias],
          });
          total++;
        }
      }
      console.log(`✅ Seeded ${total} assignments`);
    }
    // Bootstrap: pre-generate invite code for admin employee (ID 74) if not yet registered
    try {
      const adminRow = await db.execute({ sql: 'SELECT invite_code, registered_at FROM employees WHERE id = 74', args: [] });
      if (adminRow.rows.length && !adminRow.rows[0].registered_at && !adminRow.rows[0].invite_code) {
        const code = generateInviteCode();
        await db.execute({ sql: 'UPDATE employees SET invite_code = ? WHERE id = 74', args: [code] });
        console.log(`\n🔑 ADMIN SIGNUP CODE (Employee ID 74 — MUTHUKUMAR): ${code}\n`);
      }
    } catch (_) {}

    console.log('✅ DB ready');
    await loadCustomStocks();
    await loadStockStatus();
    await loadStockConflicts();
    await loadAssignmentRules();
  } catch (err) {
    console.error('❌ DB init failed:', err.message);
  }
}

// ─── Auth helpers ──────────────────────────────────────────────────────────────
// Throttled "last seen" tracking — updates employees.last_seen_at at most once
// per minute per user (fire-and-forget, never blocks the request) so the Staff
// Activity view can tell who's actually active right now vs just logged in once
// long ago and never logged out (sessions persist for years — see SESSION_MAX_AGE).
const lastSeenThrottle = new Map(); // empId -> last DB-write timestamp (ms)
function touchLastSeen(empId) {
  if (!Number.isInteger(Number(empId))) return; // skip the special 'admin' session id
  const now = Date.now();
  if (now - (lastSeenThrottle.get(empId) || 0) < 60000) return;
  lastSeenThrottle.set(empId, now);
  // Store as an unambiguous UTC ISO string (not SQLite's datetime('now','localtime'),
  // whose "local" is the DB host's timezone, not IST — the client then misreads the
  // naive string as local time and the displayed "time ago" comes out hours wrong).
  db.execute({ sql: `UPDATE employees SET last_seen_at = ? WHERE id = ?`, args: [new Date().toISOString(), empId] }).catch(() => {});
}

function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    touchLastSeen(req.session.userId);
    return next();
  }
  res.status(401).json({ error: 'Not authenticated' });
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  res.status(403).json({ error: 'Admin access required' });
}

// Kicks out any currently-logged-in session belonging to this employee — used when an
// employee is removed or temporarily disabled, so access is revoked immediately rather
// than only on their next login attempt.
async function killEmployeeSessions(empId) {
  try {
    const r = await db.execute('SELECT sid, data FROM sessions');
    for (const row of r.rows) {
      let data;
      try { data = JSON.parse(row.data); } catch (_) { continue; }
      if (String(data.userId) === String(empId)) {
        sessionCache.delete(row.sid); sessionTouched.delete(row.sid); // revoke at once, not after the 30 s memory copy
        await db.execute({ sql: 'DELETE FROM sessions WHERE sid = ?', args: [row.sid] });
      }
    }
  } catch (_) {}
}

// ─── Auth API (public — no requireAuth) ───────────────────────────────────────
// Login/signup/reset are unauthenticated and guessable (4-6 digit PIN, 6-char invite
// code) — throttle by IP so they can't be brute-forced by script.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

app.post('/api/login', authLimiter, async (req, res) => {
  const { employee_id, pin, email, password } = req.body;

  // Developer/superadmin fallback account
  if (employee_id && String(employee_id).toLowerCase() === 'admin') {
    const adminHash = process.env.ADMIN_PASSWORD_HASH;
    if (!adminHash || !(await bcrypt.compare(String(pin || password || ''), adminHash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    req.session.userId  = 'admin';
    req.session.isAdmin = true;
    req.session.role    = 'OWNER';
    req.session.name    = 'Admin';
    return res.json({ ok: true, isAdmin: true, role: 'OWNER', name: 'Admin', id: 'admin' });
  }

  try {
    // Email + Password login
    if (email && password) {
      const r = await db.execute({
        sql:  'SELECT id, name, alias_name, password_hash, designation, COALESCE(is_active,1) AS is_active FROM employees WHERE email = ?',
        args: [String(email).toLowerCase().trim()],
      });
      if (!r.rows.length || !r.rows[0].password_hash) return res.status(401).json({ error: 'Invalid credentials' });
      const emp = r.rows[0];
      if (!(await bcrypt.compare(String(password), emp.password_hash))) return res.status(401).json({ error: 'Invalid credentials' });
      if (!emp.is_active) return res.status(403).json({ error: 'This account has been temporarily disabled. Contact the owner.' });
      req.session.userId  = emp.id;
      req.session.isAdmin = ADMIN_EMP_IDS.has(Number(emp.id));
      req.session.role    = computeRole(emp.id, emp.designation);
      req.session.name    = emp.alias_name || emp.name;
        await db.execute({ sql: `UPDATE employees SET last_login = ?, last_seen_at = ? WHERE id = ?`, args: [new Date().toISOString(), new Date().toISOString(), emp.id] });
      return res.json({ ok: true, isAdmin: req.session.isAdmin, role: req.session.role, name: req.session.name, id: emp.id });
    }

    // Employee ID + PIN login
    if (employee_id && pin) {
      const empId = Number(employee_id);
      if (!Number.isInteger(empId) || empId <= 0) return res.status(401).json({ error: 'Invalid credentials' });
      const r = await db.execute({
        sql:  'SELECT id, name, alias_name, pin_hash, registered_at, designation, COALESCE(is_active,1) AS is_active FROM employees WHERE id = ?',
        args: [empId],
      });
      if (!r.rows.length) return res.status(401).json({ error: 'Invalid credentials' });
      const emp = r.rows[0];
      if (!emp.registered_at) return res.status(401).json({ error: 'Account not set up yet. Please sign up first.' });
      if (!emp.pin_hash || !(await bcrypt.compare(String(pin), emp.pin_hash))) return res.status(401).json({ error: 'Invalid credentials' });
      if (!emp.is_active) return res.status(403).json({ error: 'This account has been temporarily disabled. Contact the owner.' });
      req.session.userId  = emp.id;
      req.session.isAdmin = ADMIN_EMP_IDS.has(empId);
      req.session.role    = computeRole(empId, emp.designation);
      req.session.name    = emp.alias_name || emp.name;
        await db.execute({ sql: `UPDATE employees SET last_login = ?, last_seen_at = ? WHERE id = ?`, args: [new Date().toISOString(), new Date().toISOString(), emp.id] });
      return res.json({ ok: true, isAdmin: req.session.isAdmin, role: req.session.role, name: req.session.name, id: emp.id });
    }

    return res.status(400).json({ error: 'Provide email + password or employee_id + pin' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Signup — requires invite code issued by admin
app.post('/api/signup', authLimiter, async (req, res) => {
  const { employee_id, invite_code, email, password, pin } = req.body;
  if (!employee_id || !invite_code || !email || !password || !pin)
    return res.status(400).json({ error: 'All fields are required' });
  const empId = Number(employee_id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(400).json({ error: 'Invalid employee ID' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Invalid email address' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (!PIN_RE.test(String(pin))) return res.status(400).json({ error: 'PIN must be 4–6 digits' });

  try {
    const r = await db.execute({ sql: 'SELECT id, name, alias_name, invite_code, email FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee ID not found. Check your ID or contact admin.' });
    const emp = r.rows[0];

    if (emp.email) return res.status(400).json({ error: 'Already registered. Use the Reset page to update your credentials.' });
    if (!emp.invite_code || emp.invite_code.toUpperCase() !== String(invite_code).toUpperCase().trim())
      return res.status(401).json({ error: 'Invalid invite code. Ask your admin for a code.' });

    const emailCheck = await db.execute({ sql: 'SELECT id FROM employees WHERE email = ?', args: [email.toLowerCase()] });
    if (emailCheck.rows.length) return res.status(400).json({ error: 'Email already in use by another account' });

    const passwordHash = await bcrypt.hash(String(password), 10);
    const pinHash      = await bcrypt.hash(String(pin), 10);
    await db.execute({
      sql:  'UPDATE employees SET email = ?, password_hash = ?, password_plain = ?, pin_hash = ?, pin_plain = ?, invite_code = NULL, registered_at = ? WHERE id = ?',
      args: [email.toLowerCase(), passwordHash, String(password), pinHash, String(pin), new Date().toISOString(), empId],
    });

    req.session.userId  = empId;
    req.session.isAdmin = ADMIN_EMP_IDS.has(empId);
    req.session.role    = computeRole(empId, emp.designation);
    req.session.name    = emp.alias_name || emp.name;
    res.json({ ok: true, isAdmin: req.session.isAdmin, role: req.session.role, name: req.session.name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reset account — requires a fresh invite code from admin
app.post('/api/reset-account', authLimiter, async (req, res) => {
  const { employee_id, invite_code, email, password, pin } = req.body;
  if (!employee_id || !invite_code || !password)
    return res.status(400).json({ error: 'employee_id, invite_code and new password are required' });
  const empId = Number(employee_id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(400).json({ error: 'Invalid employee ID' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

  try {
    const r = await db.execute({ sql: 'SELECT id, name, alias_name, invite_code FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee ID not found' });
    const emp = r.rows[0];

    if (!emp.invite_code || emp.invite_code.toUpperCase() !== String(invite_code).toUpperCase().trim())
      return res.status(401).json({ error: 'Invalid invite code. Ask your admin for a new code.' });

    const setClauses = ['password_hash = ?', 'password_plain = ?', 'invite_code = NULL'];
    const args       = [await bcrypt.hash(String(password), 10), String(password)];

    if (email && email.trim()) {
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Invalid email address' });
      const ec = await db.execute({ sql: 'SELECT id FROM employees WHERE email = ? AND id != ?', args: [email.toLowerCase(), empId] });
      if (ec.rows.length) return res.status(400).json({ error: 'Email already in use' });
      setClauses.push('email = ?'); args.push(email.toLowerCase());
    }
    if (pin && String(pin).trim()) {
      if (!PIN_RE.test(String(pin))) return res.status(400).json({ error: 'PIN must be 4–6 digits' });
      setClauses.push('pin_hash = ?'); args.push(await bcrypt.hash(String(pin), 10));
      setClauses.push('pin_plain = ?'); args.push(String(pin));
    }
    args.push(empId);

    await db.execute({ sql: `UPDATE employees SET ${setClauses.join(', ')} WHERE id = ?`, args });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/logout', async (req, res) => {
  // Server-side authoritative cleanup — don't rely on the client's push.unsubscribe()
  // call landing before the page navigates away. Only removes *this* device's own
  // subscription/token (tracked on the session when it was registered), not every
  // device signed in as this employee.
  const { pushEndpoint, fcmToken } = req.session || {};
  await Promise.all([
    pushEndpoint ? db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [pushEndpoint] }).catch(() => {}) : null,
    fcmToken     ? db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [fcmToken] }).catch(() => {})               : null,
  ]);
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  // Every page calls this on load (see auth.js), making it the single most
  // reliable "the app was just opened" signal — touch it here directly since
  // this route sits before the requireAuth middleware below and wouldn't
  // otherwise trigger the last-seen tracking at all.
  touchLastSeen(req.session.userId);
  const role = req.session.role || 'STAFF';
  res.json({
    id: req.session.userId, name: req.session.name, isAdmin: req.session.isAdmin || false, role,
    // Narrow extra grant for a couple of named employees (see
    // STOCK_ENTRY_ACCESS_IDS) — Stock Entry access without full OWNER role.
    // Always true for OWNER too, so auth.js can check this flag alone.
    stockEntryAccess: hasStockEntryAccess(req.session.userId, role),
    // True ONLY for the STOCK_ENTRY_ACCESS_IDS grant, never for the real
    // OWNER — even when one of these two is otherwise COMPUTER-designated
    // (which is what actually let them reach the shared /leaves.html admin
    // page), auth.js uses this to still give them the plain staff "My
    // Leave" experience instead, since the Stock Entry grant was never
    // meant to carry every other COMPUTER-role privilege along with it.
    isStockEntryOnlyGrant: STOCK_ENTRY_ACCESS_IDS.has(Number(req.session.userId)) && role !== 'OWNER',
    // OWNER + REORDER_ACCESS_IDS — the Reorder section only.
    reorderAccess: hasReorderAccess(req.session.userId, role),
    // Pages ticked for this person on the Home page (OWNER: all of them)
    pages: pagesOf(req.session.userId, role),
    waiting: role !== 'OWNER' && !tickedOf(req.session.userId).length,
  });
});

// ─── All remaining /api/* routes require a valid session ───────────────────────
app.use('/api', requireAuth);

// ─── Page access (the owner's tick list on the Home page) ─────────────────────
async function loadPageAccess() {
  const r = await db.execute(`SELECT emp_id, page FROM page_access WHERE emp_id > 0`);
  const d = await db.execute(`SELECT id, designation FROM employees`);
  setDesignations(d.rows);
  setGrants(r.rows);
}
// Payroll mobile + Sales mobile (own Salary / Sales tab) start ticked for every
// active staff member who has Stocks — once per person (marker row '__me'), so
// when the owner unticks them later they stay unticked.
async function seedMobileTabs(onlyId) {
  const r = await db.execute({
    sql: `SELECT DISTINCT pa.emp_id FROM page_access pa JOIN employees e ON e.id = pa.emp_id
          WHERE pa.page = 'stocks' AND COALESCE(e.is_active,1) = 1 ${onlyId ? 'AND pa.emp_id = ?' : ''}
            AND pa.emp_id NOT IN (SELECT emp_id FROM page_access WHERE page = '__me')`,
    args: onlyId ? [onlyId] : [],
  });
  if (!r.rows.length) return false;
  const now = new Date().toISOString(), stmts = [];
  for (const { emp_id } of r.rows) for (const p of ['payroll_me', 'sales_me', '__me']) {
    stmts.push({ sql: `INSERT OR IGNORE INTO page_access (emp_id, page, set_at, set_by) VALUES (?, ?, ?, 'system')`, args: [emp_id, p, now] });
  }
  await db.batch(stmts, 'write');
  return true;
}
// Staff with no pages ticked yet (just signed up) can only reach their own
// account basics until the owner gives them something.
const PENDING_OK_RE = /^\/(me(\/|$)|logout$|activity$|feedback$|push\/)/;
app.use('/api', (req, res, next) => {
  const { userId, role } = req.session;
  if (role === 'OWNER' || PENDING_OK_RE.test(req.path) || tickedOf(userId).length) return next();
  res.status(403).json({ error: 'Waiting for the owner to give you page access' });
});
// Reorder section and Restocking: only for people ticked for them
app.use('/api/tag-reports', (req, res, next) => {
  const { userId, role } = req.session;
  if (hasPage(userId, role, 'reorder') || hasPage(userId, role, 'restock')) return next();
  res.status(403).json({ error: 'No Reorder access' });
});
app.use('/api/restock', (req, res, next) => {
  if (hasPage(req.session.userId, req.session.role, 'restock')) return next();
  res.status(403).json({ error: 'No Restocking access' });
});
app.get('/api/access', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const emps = await db.execute(`SELECT id, name, alias_name, designation, registered_at, invite_code, COALESCE(is_active,1) AS is_active FROM employees ORDER BY COALESCE(alias_name, name)`);
    const rows = emps.rows
      .filter(e => !ADMIN_EMP_IDS.has(Number(e.id)))
      .map(e => ({
        id: Number(e.id), name: e.alias_name || e.name, designation: e.designation || '',
        registered: !!e.registered_at, registered_at: e.registered_at || null, active: !!Number(e.is_active), invite_code: e.invite_code || null,
        pages: tickedOf(e.id),
      }));
    res.json({ pages: PAGE_KEYS, employees: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Staff Master (owner only) — one place for each person's common details ──
// Stocks' employee row holds the common fields; Payroll keeps its own pay
// fields and is updated by the Staff page through Payroll's own API.
const staffOwner = (req, res, next) => (req.session.role === 'OWNER' ? next() : res.status(403).json({ error: 'Owner only' }));
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

app.get('/api/staff', staffOwner, async (req, res) => {
  try {
    const r = await db.execute(`SELECT id, name, alias_name, gender, designation, COALESCE(city_category,'IN_CITY') AS city_category,
      phone, address, joining_date, leaving_date, invite_code, registered_at, last_login, COALESCE(is_active,1) AS is_active FROM employees ORDER BY id`);
    const f = await db.execute(`SELECT emp_id, kind, mime, name, uploaded_at FROM employee_files`);
    const files = {};
    for (const x of f.rows) (files[x.emp_id] ||= {})[x.kind] = { mime: x.mime, name: x.name, uploaded_at: x.uploaded_at };
    res.json({ pages: PAGE_KEYS, staff: r.rows.map(e => ({
      id: Number(e.id), name: e.name, alias_name: e.alias_name, gender: e.gender, designation: e.designation,
      city_category: e.city_category, phone: e.phone, address: e.address, joining_date: e.joining_date, leaving_date: e.leaving_date,
      invite_code: e.invite_code, registered: !!e.registered_at, last_login: e.last_login, active: !!Number(e.is_active),
      owner: ADMIN_EMP_IDS.has(Number(e.id)), pages: tickedOf(e.id), files: files[e.id] || {},
    })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/staff/:id', staffOwner, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const gender = String(b.gender || '').toUpperCase();
  if (!['MALE', 'FEMALE'].includes(gender)) return res.status(400).json({ error: 'Gender must be MALE or FEMALE' });
  const city = String(b.city_category || 'IN_CITY').toUpperCase();
  if (!['IN_CITY', 'OUT_OF_CITY'].includes(city)) return res.status(400).json({ error: 'Pick In city or Out of city' });
  const phone = String(b.phone || '').replace(/[^\d+]/g, '');
  if (phone && !/^\+?\d{10,13}$/.test(phone)) return res.status(400).json({ error: 'Phone number should be 10 digits' });
  const jd = b.joining_date || null, ld = b.leaving_date || null;
  if ((jd && !DATE_RE.test(jd)) || (ld && !DATE_RE.test(ld))) return res.status(400).json({ error: 'Invalid date' });
  try {
    const r = await db.execute({
      sql: `UPDATE employees SET name = ?, gender = ?, designation = ?, city_category = ?, phone = ?, address = ?, joining_date = ?, leaving_date = ? WHERE id = ?`,
      args: [name, gender, String(b.designation || '').trim() || null, city, phone || null, String(b.address || '').trim() || null, jd, ld, id],
    });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Employee not found' });
    const d = await db.execute(`SELECT id, designation FROM employees`);
    setDesignations(d.rows);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Staff status in one call: WORKING (login on), HOLD (login off, still paid),
// LEFT (login off + leaving date). Payroll's own status is set by the Staff page.
app.put('/api/staff/:id/status', staffOwner, async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '').toUpperCase();
  const ld = req.body?.leaving_date || null;
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
  if (!['WORKING', 'HOLD', 'LEFT'].includes(status)) return res.status(400).json({ error: 'Unknown status' });
  if (status === 'LEFT' && !(ld && DATE_RE.test(ld))) return res.status(400).json({ error: 'Pick the last working day' });
  if (String(req.session.userId) === String(id)) return res.status(400).json({ error: 'Cannot change your own status' });
  try {
    const out = await setEmpActive(id, status === 'WORKING');
    await db.execute({ sql: 'UPDATE employees SET leaving_date = ? WHERE id = ?', args: [status === 'LEFT' ? ld : null, id] });
    res.json({ ...out, status });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Rename a short name everywhere it is stored (stock history, assignments, leaves, swaps, streaks, "done by" columns…)
// in one transaction, so their history stays theirs. body: { alias }
// Columns are found from the live schema, so stock tables added later are covered too.
const RENAME_SKIP_TABLES = new Set(['employees', 'sessions', 'restock_supplier_merge', 'employee_files', 'restock_presets', 'custom_stocks']);
app.put('/api/staff/:id/alias', staffOwner, async (req, res) => {
  const id = Number(req.params.id);
  const to = String(req.body?.alias || '').trim().replace(/\s+/g, ' ').toUpperCase().slice(0, 40);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
  if (!to) return res.status(400).json({ error: 'Enter the new short name' });
  try {
    const e = (await db.execute({ sql: 'SELECT name, alias_name FROM employees WHERE id = ?', args: [id] })).rows[0];
    if (!e) return res.status(404).json({ error: 'Employee not found' });
    const from = e.alias_name || e.name;
    if (from === to) return res.json({ ok: true, from, to, rows: 0 });
    const clash = await db.execute({ sql: 'SELECT id FROM employees WHERE id <> ? AND (UPPER(alias_name) = ? OR (alias_name IS NULL AND UPPER(name) = ?))', args: [id, to, to] });
    if (clash.rows.length) return res.status(400).json({ error: `Short name "${to}" is already used (ID ${clash.rows[0].id})` });
    const inUse = await db.execute({ sql: 'SELECT 1 FROM assignment WHERE emp_alias = ? UNION SELECT 1 FROM stock_assignments WHERE emp_alias = ? LIMIT 1', args: [to, to] });
    if (inUse.rows.length) return res.status(400).json({ error: `"${to}" is already in the stock history — pick another short name` });

    const tabs = (await db.execute(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)).rows.map(r => r.name);
    const stmts = [];
    for (const t of tabs) {
      if (RENAME_SKIP_TABLES.has(t)) continue;
      const cols = (await db.execute(`PRAGMA table_info("${t}")`)).rows.map(c => c.name);
      const isStockLog = /^stock_/.test(t) && ['date', 'stock', 'name', 'entry_by'].every(c => cols.includes(c));
      const hit = cols.filter(c =>
        (/alias/i.test(c) && !(t === 'pp_parties' && c === 'alias')) ||
        /(_by|_by_name|^by_name|^user_name)$/i.test(c) ||
        (isStockLog && (c === 'stock' || c === 'name')) ||
        (t === 'widget_tokens' && c === 'name'));
      hit.forEach(c => stmts.push({ sql: `UPDATE "${t}" SET "${c}" = ? WHERE "${c}" = ?`, args: [to, from] }));
    }
    stmts.push({ sql: 'UPDATE employees SET alias_name = ? WHERE id = ?', args: [to, id] });
    const out = await db.batch(stmts, 'write');
    const rows = out.reduce((n, r) => n + (r.rowsAffected || 0), 0) - 1;

    // Signed-in sessions carry the name → update them so the person stays signed in under the new name
    const ss = await db.execute('SELECT sid, data FROM sessions');
    for (const s of ss.rows) {
      let d; try { d = JSON.parse(s.data); } catch (_) { continue; }
      if (String(d.userId) !== String(id) || d.name !== from) continue;
      d.name = to;
      await db.execute({ sql: 'UPDATE sessions SET data = ? WHERE sid = ?', args: [JSON.stringify(d), s.sid] });
      sessionCache.delete(s.sid);
    }
    res.json({ ok: true, from, to, rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const FILE_MIME = { photo: ['image/jpeg', 'image/png', 'image/webp'], aadhaar: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] };
app.get('/api/staff/:id/file/:kind', staffOwner, async (req, res) => {
  try {
    const r = await db.execute({ sql: `SELECT mime, name, data FROM employee_files WHERE emp_id = ? AND kind = ?`, args: [Number(req.params.id), req.params.kind] });
    if (!r.rows.length) return res.status(404).json({ error: 'No file' });
    const f = r.rows[0];
    res.set('Content-Type', f.mime).set('Cache-Control', 'private, no-store');
    if (req.query.download) res.set('Content-Disposition', `attachment; filename="${String(f.name || req.params.kind).replace(/[^\w.\- ]/g, '_')}"`);
    res.send(Buffer.from(f.data, 'base64'));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.put('/api/staff/:id/file/:kind', staffOwner, express.json({ limit: '8mb' }), async (req, res) => {
  const id = Number(req.params.id), kind = req.params.kind;
  if (!FILE_MIME[kind]) return res.status(400).json({ error: 'Unknown file type' });
  const { mime, name, data } = req.body || {};
  if (!FILE_MIME[kind].includes(mime)) return res.status(400).json({ error: kind === 'photo' ? 'Photo must be an image' : 'Aadhaar must be an image or PDF' });
  if (typeof data !== 'string' || !data.length || data.length > 7 * 1024 * 1024) return res.status(400).json({ error: 'File is too big (max 5 MB)' });
  try {
    await db.execute({
      sql: `INSERT INTO employee_files (emp_id, kind, mime, name, data, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (emp_id, kind) DO UPDATE SET mime = excluded.mime, name = excluded.name, data = excluded.data, uploaded_at = excluded.uploaded_at, uploaded_by = excluded.uploaded_by`,
      args: [id, kind, mime, String(name || kind).slice(0, 120), data, new Date().toISOString(), req.session.name || 'Owner'],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/staff/:id/file/:kind', staffOwner, async (req, res) => {
  try {
    await db.execute({ sql: `DELETE FROM employee_files WHERE emp_id = ? AND kind = ?`, args: [Number(req.params.id), req.params.kind] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/access/:id', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || ADMIN_EMP_IDS.has(id)) return res.status(400).json({ error: 'Invalid employee' });
  const pages = Array.isArray(req.body?.pages) ? [...new Set(req.body.pages.map(String))].filter(p => PAGE_KEYS.includes(p)) : null;
  if (!pages) return res.status(400).json({ error: 'pages[] required' });
  try {
    const now = new Date().toISOString(), by = req.session.name || 'Owner';
    await db.batch([
      { sql: `DELETE FROM page_access WHERE emp_id = ? AND substr(page, 1, 2) <> '__'`, args: [id] }, // keep marker rows (__me)
      ...pages.map(p => ({ sql: `INSERT INTO page_access (emp_id, page, set_at, set_by) VALUES (?, ?, ?, ?)`, args: [id, p, now, by] })),
    ], 'write');
    setEmpGrants(id, pages);
    // first time this person gets Stocks: Payroll mobile + Sales mobile come ticked too
    if (await seedMobileTabs(id)) await loadPageAccess();
    res.json({ ok: true, pages: tickedOf(id) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin-only routes
app.use('/api/admin', requireAdmin);

// ─── Salary (Payroll app integration) ──────────────────────────────────────────
// Server-side proxy to the separate Payroll app's staff-data endpoint. That
// endpoint has no authentication of its own, so identity is enforced entirely
// here, not there: a non-owner can only ever request their OWN employee ID
// (taken from their session), never one supplied by the client — an OWNER can
// look up anyone, matching what the Payroll app's own Staff Data page allows.
// Payroll now lives in this same process (see mountPayroll above) — call it
// over loopback with the internal key instead of the old public Render URL.
const PAYROLL_BASE_URL = `http://127.0.0.1:${process.env.PORT || 3000}/payroll`;
const PAYROLL_HEADERS = { 'x-internal-key': INTERNAL_KEY };

// My Money (/money.html) — employee 74's personal salary, incentive, expenses, savings, reminders (/api/admin/money/*)
require('./my-money').registerMoney({ app, db, fetchPayroll, PAYROLL_BASE_URL, pushToAlias, nowISTParts })
  .init().catch(err => console.error('❌ My Money init failed:', err.message));

// GET /api/salary-wake — fired the instant the Salary tab is opened, before
// we know which employee to load. Free-tier Render dynos spin down when
// idle, so this kicks the Payroll app's dyno awake in the background (not
// awaited) and responds immediately — same effect as this app itself waking
// up simply because a browser opened it. Gives the dyno a head start before
// the real /api/salary/:employeeId request needs actual data back.
app.get('/api/salary-wake', (_req, res) => {
  res.json({ ok: true }); // in-process now — nothing to wake
});

// The reactive wake-up above only helps if the Payroll dyno was already
// warm or fast enough to beat the real data request that fires right after
// it — in practice it's simultaneous, so the full 30-50s cold start still
// gets felt on the first open. Ping it proactively on a timer instead, as
// long as this server process itself is up, so it's rarely asleep by the
// time anyone actually opens the Salary tab. Render's free tier sleeps
// after ~15 minutes idle, so 10 minutes keeps it comfortably ahead of that.
// setInterval alone wouldn't fire until 10 minutes after *this* server just
// started (e.g. right after a deploy), leaving Payroll cold for that whole
// window, so ping once immediately too.
// (No pingPayroll any more: Payroll shares this process, so it can't sleep
// on its own.)

// Fetch with a single automatic retry on 429 (Too Many Requests) from the
// Payroll app's own rate limiter — this tends to be transient (e.g. right
// after its dyno wakes from sleep and catches up on a burst of requests),
// so retrying once server-side means staff don't have to hit Retry
// themselves for what's usually a one-off hiccup. Respects Retry-After if
// the response sends one, else waits a flat 2s.
async function fetchPayroll(url, opts) {
  opts = { ...opts, headers: { ...PAYROLL_HEADERS, ...(opts && opts.headers) } };
  let r = await fetch(url, opts);
  if (r.status === 429) {
    const retryAfterSec = Number(r.headers.get('retry-after'));
    await new Promise(resolve => setTimeout(resolve, retryAfterSec > 0 ? retryAfterSec * 1000 : 2000));
    r = await fetch(url, opts);
  }
  return r;
}

// GET /api/payroll-roster — the dashboard Sales tab's staff list. Payroll's
// own /api/employees is owner-only, so any logged-in staff member gets it
// through here, trimmed to the fields the Sales tab actually uses.
app.get('/api/payroll-roster', requireAuth, async (_req, res) => {
  try {
    const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/employees`, { signal: AbortSignal.timeout(25000) });
    if (!r.ok) return res.status(502).json({ error: `Payroll error (HTTP ${r.status})` });
    const rows = await r.json();
    res.json(rows.map(e => ({
      employee_id: e.employee_id, employee_name: e.employee_name, alias_name: e.alias_name,
      gender: e.gender, designation: e.designation, status: e.status, type: e.type,
    })));
  } catch (err) {
    res.status(502).json({ error: 'Could not load the staff roster' });
  }
});

// ─── Rate Board (Billing app integration) ──────────────────────────────────
// Today's gold/silver rate for the mobile header badge, sourced from the
// in-process Billing app's /billing/api/rates. That route is owner-only for
// browsers, so every logged-in staff member goes through this proxy instead.
const BILLING_BASE_URL = `http://127.0.0.1:${process.env.PORT || 3000}/billing`;

app.get('/api/rate-board', requireAuth, async (_req, res) => {
  try {
    const r = await fetch(`${BILLING_BASE_URL}/api/rates`, { headers: { 'x-internal-key': INTERNAL_KEY }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) return res.status(502).json({ error: `Billing service error (HTTP ${r.status})` });
    const data = await r.json();
    const cur = data.current || {};
    res.json({ gold_rate: cur.gold_rate, silver_rate: cur.silver_rate, rate_date: cur.rate_date, session: cur.session });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach the billing service — it may be waking up.' });
  }
});

app.get('/api/salary/:employeeId', async (req, res) => {
  const targetId = String(req.params.employeeId).trim();
  const isOwner  = req.session.role === 'OWNER';
  if (!isOwner && targetId !== String(req.session.userId)) {
    return res.status(403).json({ error: 'You can only view your own salary data' });
  }
  if (!isOwner && !hasPage(req.session.userId, req.session.role, 'payroll_me') && !hasPage(req.session.userId, req.session.role, 'payroll')) {
    return res.status(403).json({ error: 'No Payroll access' });
  }
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const month = todayIST.slice(0, 7);
  try {
    const url = `${PAYROLL_BASE_URL}/api/staff-data?month=${month}&employee_id=${encodeURIComponent(targetId)}`;
    // 55s, not 25s — free-tier Render dynos can take 30-50s to cold-start,
    // and this is often the request that has to wait it out.
    const r = await fetchPayroll(url, { signal: AbortSignal.timeout(55000) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: data.error || `Payroll service error (HTTP ${r.status})` });

    // Leave dates for the month — from the Payroll app's Attendance page data.
    // That endpoint returns every employee for the month in one call (day is
    // unpivoted to a status/remark pair: L/H = full/half day, Reserved/
    // Unreserved), so filter down to this employee and drop present days.
    let leaveDates = [];
    try {
      const attR = await fetchPayroll(`${PAYROLL_BASE_URL}/api/attendance/daily?month=${month}`, { signal: AbortSignal.timeout(25000) });
      if (attR.ok) {
        const attRows = await attR.json();
        leaveDates = attRows
          .filter(row => String(row.employee_id) === targetId && row.status !== 'P')
          .map(row => ({ date: `${month}-${String(row.day).padStart(2, '0')}`, status: row.status, remark: row.remark }))
          .sort((a, b) => a.date.localeCompare(b.date));
      }
    } catch (_) { /* leave data is supplementary — don't fail the whole card over it */ }

    res.json({ ...data, leave_dates: leaveDates });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach the payroll service — it may be waking up. Please try again in a moment.' });
  }
});

// ─── Incentive mobile: own Monthly Incentive (date → amount, total) ─────────
// Staff with the 'incentive_me' (or full 'incentive') tick see only their own;
// the OWNER can pick anyone. Staff see December 2026 onwards.
const INC_ME_FROM = '2026-12';
app.get('/api/my-incentive', async (req, res) => {
  const { userId, role } = req.session;
  const isOwner = role === 'OWNER';
  if (!isOwner && !hasPage(userId, role, 'incentive_me') && !hasPage(userId, role, 'incentive')) {
    return res.status(403).json({ error: 'No Incentive access' });
  }
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  let month = String(req.query.month || todayIST.slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM' });
  const minMonth = isOwner ? '2000-01' : INC_ME_FROM, maxMonth = todayIST.slice(0, 7);
  if (month < minMonth) month = minMonth;
  if (month > maxMonth) month = maxMonth;
  const targetId = isOwner && req.query.employee_id ? String(req.query.employee_id).trim() : String(userId);
  try {
    const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/incentive/calc?month=${month}`, { signal: AbortSignal.timeout(55000) });
    const C = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: C.error || `Payroll service error (HTTP ${r.status})` });
    const eligible = (C.staff || []).filter(x => x.eligible);
    const saleDays = new Set((C.days || []).filter(d => d.has_sale).map(d => d.day));
    const view = x => ({
      employee_id: String(x.employee_id).trim(), name: x.alias || x.name, role: x.role, result: x.result,
      total: x.total, gold_total: x.gold_total, silver_total: x.silver_total,
      pct_cut: x.pct_cut || 0, cut_amt: x.cut_amt || 0,
      days: x.days.map((amt, i) => ({ day: i + 1, amount: amt, code: x.codes[i] || '', penalty: (x.minor_days || []).includes(i + 1) }))
                  .filter(d => saleDays.has(d.day)),
    });
    const x = eligible.find(s => String(s.employee_id).trim() === targetId);
    res.json({
      month, min_month: minMonth, max_month: maxMonth, declared: !!C.declared, mode: C.mode || 'daily',
      // owner: every eligible staff in one go, so switching staff is instant (no refetch)
      staff: isOwner ? eligible.map(view).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)) : undefined,
      me: x ? view(x) : null,
    });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach the payroll service. Please try again in a moment.' });
  }
});

// One time only: give "Incentive mobile" to the staff who are eligible in December 2026.
// After that the owner manages the tick in Staff Master (marker row keeps it from re-running).
async function seedIncentiveMeDec2026() {
  const MARK = '__inc_me_2026_12';
  const done = await db.execute({ sql: `SELECT 1 FROM page_access WHERE emp_id = 0 AND page = ?`, args: [MARK] });
  if (done.rows.length) return true;
  const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/incentive/attendance?month=2026-12`, { signal: AbortSignal.timeout(55000) });
  if (!r.ok) throw new Error('payroll HTTP ' + r.status);
  const A = await r.json();
  const ids = (A.staff || []).filter(x => x.eligible).map(x => Number(String(x.employee_id).trim())).filter(Number.isInteger);
  const now = new Date().toISOString();
  const stmts = ids.map(id => ({
    sql: `INSERT OR IGNORE INTO page_access (emp_id, page, set_at, set_by) SELECT id, 'incentive_me', ?, 'system' FROM employees WHERE id = ?`,
    args: [now, id],
  }));
  stmts.push({ sql: `INSERT OR IGNORE INTO page_access (emp_id, page, set_at, set_by) VALUES (0, ?, ?, 'system')`, args: [MARK, now] });
  await db.batch(stmts, 'write');
  await loadPageAccess();
  console.log(`✅ Incentive mobile given to ${ids.length} staff eligible in December 2026`);
  return true;
}
(function runIncSeed(tries) {
  setTimeout(() => seedIncentiveMeDec2026().catch(err => {
    console.error('Incentive mobile seed failed:', err.message);
    if (tries > 1) runIncSeed(tries - 1);
  }), 30000);
})(6);

// ─── Tomorrow's date in IST (server-authoritative) — assignments are for next day
app.get('/api/today', (_req, res) => {
  // Anchored entirely in IST's own calendar — pull IST's year/month/day via
  // formatToParts, then do the +1 day arithmetic purely with UTC getters/
  // setters. The server process's own local timezone is never consulted,
  // so it can't matter what the host (Render, etc.) happens to be set to.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = t => Number(parts.find(p => p.type === t).value);
  const istTomorrow = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  istTomorrow.setUTCDate(istTomorrow.getUTCDate() + 1);
  res.json({ date: istTomorrow.toISOString().slice(0, 10) });
});

// ─── Employee self-service leaves ─────────────────────────────────────────────

// Send a push notification to a single alias (web push + FCM).
// `type` distinguishes special silent/data-only FCM message types (currently
// 'stock-reminder' and 'reminder-cancel') — those skip the FCM `notification`
// key so Android always routes them through our own FirebaseMessagingService
// (ReminderMessagingService, native side) instead of being auto-displayed by
// the OS as an ordinary dismissible notification. Every other call site
// (default: no `type`) is unaffected and keeps today's behavior.
// Owner's phone (web push + Android app), whichever name they signed in with
async function pushToOwner(msg) {
  const ids = [...ADMIN_EMP_IDS];
  const r = ids.length ? await db.execute({ sql: `SELECT name, alias_name FROM employees WHERE id IN (${ids.map(() => '?').join(',')})`, args: ids }).catch(() => ({ rows: [] })) : { rows: [] };
  const names = new Set(['Admin']);
  r.rows.forEach(e => { if (e.alias_name) names.add(e.alias_name); if (e.name) names.add(e.name); });
  for (const a of names) await pushToAlias(a, msg).catch(() => {});
}

async function pushToAlias(alias, { title, body, url = '/', tag, type, extraData = {} }) {
  const payload = JSON.stringify({ title, body, url, tag, type });
  if (webpush) {
    const r = await db.execute({ sql: 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE emp_alias = ?', args: [alias] }).catch(() => ({ rows: [] }));
    for (const sub of r.rows) {
      try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload); }
      catch (e) { if (e.statusCode === 410 || e.statusCode === 404) await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] }).catch(() => {}); }
    }
  }
  if (firebaseAdmin) {
    const fcmR = await db.execute({ sql: 'SELECT token FROM fcm_tokens WHERE emp_alias = ?', args: [alias] }).catch(() => ({ rows: [] }));
    const isSilent = type === 'stock-reminder' || type === 'reminder-cancel';
    for (const row of fcmR.rows) {
      try {
        const msg = {
          token: row.token,
          data: { url, type: type || '', ...(isSilent ? { title: title || '', body: body || '' } : {}), ...extraData },
          android: { priority: 'high', ...(isSilent ? {} : { notification: { channelId: 'default', sound: 'default' } }) },
        };
        if (!isSilent) msg.notification = { title, body };
        await firebaseAdmin.messaging().send(msg);
      } catch (e) { if (e.code === 'messaging/registration-token-not-registered') await db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [row.token] }).catch(() => {}); }
    }
  }
}

// ─── Current IST time-of-day, for the stock-reminder scheduler below ───────────
function nowISTParts() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  let hh = get('hour'); if (hh === '24') hh = '00'; // ICU midnight edge case
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hhmm: `${hh}${get('minute')}` };
}

function minusMinutes(hhmm, mins) {
  const total = ((+hhmm.slice(0, 2) * 60 + +hhmm.slice(2, 4)) - mins + 1440) % 1440;
  return String(Math.floor(total / 60)).padStart(2, '0') + String(total % 60).padStart(2, '0');
}

function addMinutes(hhmm, mins) {
  const total = (+hhmm.slice(0, 2) * 60 + +hhmm.slice(2, 4) + mins) % 1440;
  return String(Math.floor(total / 60)).padStart(2, '0') + String(total % 60).padStart(2, '0');
}

// True if `hhmm` falls within [timing-10min, timing-10min+5min) — a small
// window rather than an exact-minute match, so a brief server sleep/restart
// (Render free-tier does sleep, see pingPayroll above) doesn't permanently
// skip a reminder whose exact minute was missed.
function isWithinReminderWindow(timing, hhmm) {
  const target = minusMinutes(timing, 10);
  const toMin = s => +s.slice(0, 2) * 60 + +s.slice(2, 4);
  const t = toMin(target), n = toMin(hhmm);
  const diff = (n - t + 1440) % 1440;
  return diff >= 0 && diff < 5;
}

// Send the "10 minutes before due" reminder for one (date, stock, alias,
// timing) — idempotent via stock_reminders' UNIQUE constraint.
async function sendStockReminder(date, stockId, alias, timing, label) {
  const ins = await db.execute({
    sql:  'INSERT OR IGNORE INTO stock_reminders (date, stock_id, alias, timing) VALUES (?, ?, ?, ?)',
    args: [date, stockId, alias, timing],
  });
  if (!ins.rowsAffected) return; // already sent
  const row = await db.execute({
    sql:  'SELECT id FROM stock_reminders WHERE date=? AND stock_id=? AND alias=? AND timing=?',
    args: [date, stockId, alias, timing],
  });
  const reminderId = row.rows[0]?.id;
  await pushToAlias(alias, {
    title: '⏰ Stock Reminder',
    body:  `${label} is due in 10 minutes`,
    url:   `/dashboard.html?highlight=${stockId}`,
    tag:   `stock-reminder-${stockId}-${timing}-${date}`,
    type:  'stock-reminder',
    extraData: { reminderId: String(reminderId) },
  }).catch(() => {});
}

// Every minute: for each of today's assignments, check whether any of the
// stock's fixed timings are due in ~10 minutes and not yet marked done, and
// send a reminder. Stocks with 'any'/no fixed timing (purse_bag_stock,
// maadi_cleaning) or skip:true (cash/steps/chittai) are never reminded.
async function checkStockReminders() {
  try {
    const { date, hhmm } = nowISTParts();
    const rows = await db.execute({ sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ?', args: [date] });
    if (!rows.rows.length) return;
    const doneR = await db.execute({ sql: 'SELECT stock_id, alias FROM done_marks WHERE date = ?', args: [date] });
    const doneSet = new Set(doneR.rows.map(r => `${r.stock_id}|${r.alias}`));
    for (const { stock_id, emp_alias } of rows.rows) {
      const meta = STOCK_META[stock_id];
      if (!meta || meta.skip) continue;
      for (const timing of meta.timing) {
        if (timing === 'any') continue;
        if (!isWithinReminderWindow(timing, hhmm)) continue;
        if (doneSet.has(`${stock_id}|${emp_alias}`)) continue;
        const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
        await sendStockReminder(date, stock_id, emp_alias, timing, label);
      }
    }
  } catch (e) { console.error('checkStockReminders failed:', e.message); }
}

// How long after a stock's fixed timing it counts as "overdue" for the
// push nudge below and the dashboard's overdue banner.
const OVERDUE_MINUTES = 30;

// Today's stocks whose due time is 30+ minutes past and still not marked
// done. Shared by checkOverdueStockReminders (the push) and GET
// /api/overdue-stocks (the banner) so both agree on exactly the same set.
// Only ever non-empty for today's date — "overdue" isn't meaningful for a
// date in the past (everything would count) or future.
async function computeOverdueStocks(date) {
  const { date: today, hhmm } = nowISTParts();
  if (date !== today) return [];
  const rows = await db.execute({ sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ?', args: [date] });
  if (!rows.rows.length) return [];
  const doneR = await db.execute({ sql: 'SELECT stock_id, alias FROM done_marks WHERE date = ?', args: [date] });
  const doneSet = new Set(doneR.rows.map(r => `${r.stock_id}|${r.alias}`));
  // Also clear anyone Stock Entry already recorded (stock_<id> tables) even
  // without a real Mark Done tap — e.g. gents/always-autofill picks, or the
  // owner hand-typing someone in. Submitting Stock Entry is itself proof the
  // stock got done, so the overdue banner/push shouldn't keep nagging about
  // it once that's on record.
  const entryRows = await Promise.all(
    STOCK_CATEGORIES.map(cat =>
      db.execute({ sql: `SELECT stock FROM stock_${cat.id} WHERE date = ?`, args: [date] })
        .then(r => ({ id: cat.id, names: r.rows.map(row => row.stock).filter(Boolean) }))
        .catch(() => ({ id: cat.id, names: [] }))
    )
  );
  const enteredSet = new Set();
  const enteredCountByStock = {};
  entryRows.forEach(({ id, names }) => {
    enteredCountByStock[id] = names.length;
    names.forEach(n => enteredSet.add(`${id}|${n}`));
  });
  const out = [];
  for (const { stock_id, emp_alias } of rows.rows) {
    const meta = STOCK_META[stock_id];
    if (!meta || meta.skip) continue;
    if (GENTS_STOCKS.has(stock_id)) continue; // gents stocks (shop opening/closing etc.) never nag
    if (doneSet.has(`${stock_id}|${emp_alias}`) || enteredSet.has(`${stock_id}|${emp_alias}`)) continue;
    // Whoever actually did the stock (entered) may not be the exact person
    // it was planned for (a swap, or the owner just typing in who really
    // showed up) — once the stock has as many real entries today as its
    // slot count needs, it's covered, so stop nagging everyone still on
    // the original plan for it too.
    if ((enteredCountByStock[stock_id] || 0) >= (ENTRY_COUNTS[stock_id] || 1)) continue;
    for (const timing of meta.timing) {
      if (timing === 'any') continue;
      const target = addMinutes(timing, OVERDUE_MINUTES);
      if (target < timing) continue; // wraps past midnight — vanishingly rare timing, skip
      if (hhmm < target) continue;
      const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
      out.push({ stock_id, label, alias: emp_alias, timing });
      break; // one entry per stock+alias is enough
    }
  }
  return out;
}

// Send the "overdue, still not done" push for one (date, stock, alias,
// timing) — stored under a distinct timing key (`${timing}+30`) in the same
// stock_reminders table as the "10 min before" reminder, so marking done
// still auto-cancels the pinned notification via the existing cancel path
// in POST /api/done-marks (it matches on date+stock+alias, not timing).
async function sendOverdueReminder(date, stockId, alias, timing, label) {
  const overdueTiming = `${timing}+${OVERDUE_MINUTES}`;
  const ins = await db.execute({
    sql:  'INSERT OR IGNORE INTO stock_reminders (date, stock_id, alias, timing) VALUES (?, ?, ?, ?)',
    args: [date, stockId, alias, overdueTiming],
  });
  if (!ins.rowsAffected) return; // already sent
  const row = await db.execute({
    sql:  'SELECT id FROM stock_reminders WHERE date=? AND stock_id=? AND alias=? AND timing=?',
    args: [date, stockId, alias, overdueTiming],
  });
  const reminderId = row.rows[0]?.id;
  await pushToAlias(alias, {
    title: '⚠️ Stock Overdue',
    body:  `${label} is ${OVERDUE_MINUTES}+ minutes overdue and still not marked done`,
    url:   `/dashboard.html?highlight=${stockId}`,
    tag:   `stock-reminder-${stockId}-${overdueTiming}-${date}`,
    type:  'stock-reminder',
    extraData: { reminderId: String(reminderId) },
  }).catch(() => {});
}

// Every minute: push the overdue nudge for anything computeOverdueStocks
// finds. Naturally open-ended (fires any time after due+30, not a narrow
// window) for the same Render-sleep resilience reason checkStockEntryReminder
// was widened for — idempotent via stock_reminders, so a late catch-up after
// a sleep/wake cycle never double-sends.
async function checkOverdueStockReminders() {
  try {
    const { date } = nowISTParts();
    const overdue = await computeOverdueStocks(date);
    for (const { stock_id, alias, timing, label } of overdue) {
      await sendOverdueReminder(date, stock_id, alias, timing, label);
    }
  } catch (e) { console.error('checkOverdueStockReminders failed:', e.message); }
}

// Cancel any pending "10 min before" / "overdue" reminder(s) for one (date,
// stock, alias) and tell the client to close the matching pinned
// notification — best-effort, meant to be fired after responding so it
// never adds latency to the caller. Shared by POST /api/done-marks (a real
// Mark Done tap) and POST /api/entry/submit (Stock Entry recording someone
// as done without them necessarily tapping it themselves) — either one is
// proof the stock got done, so both should clear a pending nag.
function cancelPendingStockReminders(date, stock_id, alias) {
  db.execute({
    sql:  `UPDATE stock_reminders SET cancelled_at = datetime('now','localtime')
           WHERE date=? AND stock_id=? AND alias=? AND cancelled_at IS NULL`,
    args: [date, stock_id, alias],
  }).then(async (upd) => {
    if (!upd.rowsAffected) return;
    const cancelled = await db.execute({
      sql:  `SELECT id, timing FROM stock_reminders WHERE date=? AND stock_id=? AND alias=? AND cancelled_at IS NOT NULL ORDER BY id DESC LIMIT 5`,
      args: [date, stock_id, alias],
    });
    for (const row of cancelled.rows) {
      pushToAlias(alias, {
        tag: `stock-reminder-${stock_id}-${row.timing}-${date}`,
        type: 'reminder-cancel',
        extraData: { reminderId: String(row.id) },
      }).catch(() => {});
    }
  }).catch(() => {});
}

// Nag the target of a swap request that's been sitting PENDING for a while —
// same 60s poll cadence as checkStockReminders, but a separate concern.
// stale_notified_at makes this idempotent (nags once per request, not every
// tick), same pattern as stock_reminders' UNIQUE-constraint idempotency.
const STALE_SWAP_HOURS = 3;
async function checkStaleSwapRequests() {
  try {
    const rows = await db.execute({
      sql: `SELECT * FROM swap_requests WHERE status = 'PENDING' AND stale_notified_at IS NULL
            AND requested_at <= datetime('now','localtime',?)`,
      args: [`-${STALE_SWAP_HOURS} hours`],
    });
    for (const row of rows.rows) {
      const label = STOCK_CATEGORIES.find(c => c.id === row.requester_stock_id)?.label || row.requester_stock_id;
      await pushToAlias(row.target_alias, {
        title: 'Swap Request Waiting',
        body:  `${row.requester_alias} is still waiting on your ${label} hand-off request (${fmtSwapDate(row.date)})`,
        url:   '/dashboard.html',
        tag:   `swap-stale-${row.id}`,
      }).catch(() => {});
      await db.execute({ sql: "UPDATE swap_requests SET stale_notified_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
    }
  } catch (e) { console.error('checkStaleSwapRequests failed:', e.message); }
}

// Once a day, a bit before the earliest Mark Done window opens (08:30 —
// see MARK_DONE_WINDOW_START), push each assigned staff member a summary of
// what they're on today. 5-minute window (not an exact-minute match) for the
// same Render-sleep resilience reason as isWithinReminderWindow above.
// morning_digest_sent makes this idempotent per (date, alias).
async function checkMorningDigest() {
  try {
    const { date, hhmm } = nowISTParts();
    if (hhmm < '0800' || hhmm >= '0805') return;
    const rows = await db.execute({
      sql:  "SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN'",
      args: [date],
    });
    if (!rows.rows.length) return;
    const byAlias = {};
    rows.rows.forEach(({ stock_id, emp_alias }) => {
      const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
      (byAlias[emp_alias] || (byAlias[emp_alias] = [])).push(label);
    });
    for (const [alias, labels] of Object.entries(byAlias)) {
      const ins = await db.execute({
        sql:  'INSERT OR IGNORE INTO morning_digest_sent (date, alias) VALUES (?, ?)',
        args: [date, alias],
      });
      if (!ins.rowsAffected) continue; // already sent today
      const shown = labels.slice(0, 5).join(', ') + (labels.length > 5 ? ` and ${labels.length - 5} more` : '');
      await pushToAlias(alias, {
        title: "Today's Assignments",
        body:  shown,
        url:   '/dashboard.html',
        tag:   `morning-digest-${date}`,
      }).catch(() => {});
    }
  } catch (e) { console.error('checkMorningDigest failed:', e.message); }
}

// Evening (7 PM – 9 PM window, once each): push each person tomorrow's stocks
// from the saved plan, so they see the coming day the night before.
async function checkEveningPreview() {
  try {
    const { date, hhmm } = nowISTParts();
    if (hhmm < '1900' || hhmm >= '2100') return;
    const t = new Date(date + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + 1);
    const tomorrow = t.toISOString().slice(0, 10);
    const rows = await db.execute({ sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ?', args: [tomorrow] });
    if (!rows.rows.length) return; // tomorrow not planned yet — try again next minute
    const byAlias = {};
    rows.rows.forEach(({ stock_id, emp_alias }) => {
      const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
      (byAlias[emp_alias] || (byAlias[emp_alias] = [])).push(label);
    });
    for (const [alias, labels] of Object.entries(byAlias)) {
      const ins = await db.execute({ sql: 'INSERT OR IGNORE INTO evening_preview_sent (date, alias) VALUES (?, ?)', args: [tomorrow, alias] });
      if (!ins.rowsAffected) continue;
      await pushToAlias(alias, {
        title: '📋 Tomorrow',
        body:  labels.join(' + '),
        url:   '/dashboard.html',
        tag:   `evening-preview-${tomorrow}`,
      }).catch(() => {});
    }
  } catch (e) { console.error('checkEveningPreview failed:', e.message); }
}

// Morning (8 AM – 8 PM window, once each) the day before a booked leave: "your
// leave is tomorrow" — catches leave booked on the wrong date in time to fix it.
async function checkLeaveReminders() {
  try {
    const { date, hhmm } = nowISTParts();
    if (hhmm < '0800' || hhmm >= '2000') return;
    const t = new Date(date + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + 1);
    const tomorrow = t.toISOString().slice(0, 10);
    const rows = await db.execute({
      sql: "SELECT emp_alias, COALESCE(leave_type,'FULL') AS leave_type FROM leaves WHERE date = ?",
      args: [tomorrow],
    });
    const dayFmt = t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    for (const { emp_alias, leave_type } of rows.rows) {
      const ins = await db.execute({ sql: 'INSERT OR IGNORE INTO leave_reminder_sent (date, alias) VALUES (?, ?)', args: [tomorrow, emp_alias] });
      if (!ins.rowsAffected) continue;
      const kind = leave_type === 'FULL' ? 'leave' : 'half-day leave';
      await pushToAlias(emp_alias, {
        title: '🌴 Leave tomorrow',
        body:  `Your ${kind} is tomorrow, ${dayFmt}. Wrong date? Change it in Leaves.`,
        url:   '/leaves.html',
        tag:   `leave-reminder-${tomorrow}`,
        type:  'leave-reminder',
      }).catch(() => {});
    }
  } catch (e) { console.error('checkLeaveReminders failed:', e.message); }
}

// True if ANY stock has at least one real entry recorded for this date —
// same "already submitted today" signal stock-entry.html's own client-side
// block uses. Checked before nudging so the reminder never fires after
// Stock Entry has already been done for the day.
async function hasAnyStockEntryToday(date) {
  const results = await Promise.all(
    STOCK_CATEGORIES.map(cat =>
      db.execute({ sql: `SELECT 1 FROM stock_${cat.id} WHERE date = ? LIMIT 1`, args: [date] })
        .then(r => r.rows.length > 0)
        .catch(() => false)
    )
  );
  return results.some(Boolean);
}

// Once a day at 8:00 PM IST, nudge the owner(s) to open the Stock Entry
// screen and finalize today's records — the notification's whole point is
// to replace remembering to run Entry manually. Open-ended window (from
// 20:00 to end of day, not just a few minutes) because nothing pings this
// server itself to keep it awake (unlike pingPayroll above, which only
// keeps the Payroll service awake) — if it's asleep through 20:00-20:05
// with zero incoming requests, the first check after it wakes could be
// well past that. stock_entry_reminder_sent makes repeated checks
// idempotent per (date, alias), same pattern as checkMorningDigest, so
// catching up late here never double-sends.
async function checkStockEntryReminder() {
  try {
    const { date, hhmm } = nowISTParts();
    if (hhmm < '2000') return;
    if (await hasAnyStockEntryToday(date)) return; // already submitted — nothing to nudge about
    const owners = await getOwnerAliases();
    for (const owner of owners) {
      const ins = await db.execute({
        sql:  'INSERT OR IGNORE INTO stock_entry_reminder_sent (date, alias) VALUES (?, ?)',
        args: [date, owner],
      });
      if (!ins.rowsAffected) continue; // already sent today
      await pushToAlias(owner, {
        title: 'Time for the Stock Entry',
        body:  "Review today's marked stocks and submit",
        url:   '/stock-entry.html',
        tag:   `stock-entry-reminder-${date}`,
      }).catch(() => {});
    }
  } catch (e) { console.error('checkStockEntryReminder failed:', e.message); }
}

// Get aliases of all OWNER-role employees (for approval notifications)
async function getOwnerAliases() {
  const adminIds = [...ADMIN_EMP_IDS];
  const sql = adminIds.length
    ? `SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE designation = 'OWNER' OR id IN (${adminIds.map(() => '?').join(',')})`
    : `SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE designation = 'OWNER'`;
  const r = await db.execute({ sql, args: adminIds }).catch(() => ({ rows: [] }));
  return [...new Set(r.rows.map(row => row.alias).filter(Boolean))];
}

// Helper: get the emp_alias for the logged-in employee
async function getSessionAlias(session) {
  if (!session.userId || session.userId === 'admin') return null;
  const r = await db.execute({ sql: 'SELECT alias_name, name FROM employees WHERE id = ?', args: [Number(session.userId)] });
  if (!r.rows.length) return null;
  return r.rows[0].alias_name || r.rows[0].name;
}

// Helper: find the next-priority replacement for a stock on a given date
async function findReplacement(stockId, date, excludeAlias) {
  try {
    const eligibleR = await db.execute({
      sql:  'SELECT emp_alias FROM stock_assignments WHERE stock_id = ? AND emp_alias != ?',
      args: [stockId, excludeAlias],
    });
    if (!eligibleR.rows.length) return null;

    const leaveR  = await db.execute({ sql: 'SELECT emp_alias FROM leaves WHERE date = ?', args: [date] });
    const onLeave = new Set(leaveR.rows.map(r => r.emp_alias));

    // Disabled employees must never be picked as a replacement — treated
    // exactly like a full-day leave, same as everywhere else in the app.
    const disabledR = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE is_active = 0");
    const disabled  = new Set(disabledR.rows.map(r => r.alias));

    // Employees on an earned stock-duty-free reward day are excluded exactly
    // like on-leave/disabled — see rollForwardStreak / the release gate.
    const rewardR = await db.execute({ sql: 'SELECT alias FROM reward_days WHERE reward_date = ?', args: [date] });
    const rewardExcluded = new Set(rewardR.rows.map(r => r.alias));

    const assignedR = await db.execute({
      sql:  'SELECT emp_alias FROM assignment WHERE date = ? AND stock_id = ?',
      args: [date, stockId],
    });
    const alreadyIn = new Set(assignedR.rows.map(r => r.emp_alias));

    // Other-stock assignments for that date → occupied time slots + custom
    // conflict-pair stocks, so a replacement is never double-booked into a
    // same-time (or explicitly-conflicting) stock they're already on today.
    // Mirrors the check /api/check-availability does for manual picks —
    // findReplacement previously only excluded same-stock duplicates.
    const meta = STOCK_META[stockId];
    const otherR = await db.execute({
      sql:  'SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND stock_id != ?',
      args: [date, stockId],
    });
    const occupiedTimes = {}; // alias → Set<slot>
    const conflictHit    = new Set(); // alias already on an explicitly-conflicting stock
    const conflictStocks = STOCK_CONFLICTS[stockId];
    otherR.rows.forEach(r => {
      const m = STOCK_META[r.stock_id];
      if (m) {
        if (!occupiedTimes[r.emp_alias]) occupiedTimes[r.emp_alias] = new Set();
        m.timing.forEach(t => { if (t !== 'any') occupiedTimes[r.emp_alias].add(t); });
      }
      if (conflictStocks?.has(r.stock_id)) conflictHit.add(r.emp_alias);
    });

    const candidates = eligibleR.rows.map(r => r.emp_alias)
      .filter(a => !onLeave.has(a) && !disabled.has(a) && !rewardExcluded.has(a) && !alreadyIn.has(a) && !conflictHit.has(a))
      .filter(a => {
        const occ = occupiedTimes[a];
        if (!occ || !meta || !meta.timing.length) return true;
        return !meta.timing.some(t => t !== 'any' && occ.has(t));
      });
    if (!candidates.length) return null;

    // Consecutive-day exclusion: prefer candidates who were NOT on this stock
    // yesterday. Yesterday is a past date, so only actual submitted entries
    // (stock_* tables) count — never the `assignment` plan table, since a
    // plan for a day that's already over doesn't mean that's who actually
    // did the work.
    const prevDate = (() => {
      const d = new Date(date + 'T12:00:00');
      const p = new Date(d.getTime() - 86400000);
      return `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}-${String(p.getDate()).padStart(2, '0')}`;
    })();
    const prevSet = new Set();
    try {
      const ps = await db.execute({ sql: `SELECT stock FROM stock_${stockId} WHERE date = ?`, args: [prevDate] });
      ps.rows.forEach(r => { if (r.stock) prevSet.add(r.stock); });
      // prevDate can be "today" (no entry submitted yet) — fall back to the
      // planned assignment so the exclusion still has a signal.
      if (!ps.rows.length) {
        const pa = await db.execute({ sql: 'SELECT emp_alias FROM assignment WHERE date = ? AND stock_id = ?', args: [prevDate, stockId] });
        pa.rows.forEach(r => prevSet.add(r.emp_alias));
      }
    } catch (_) {}
    const withoutPrev = candidates.filter(a => !prevSet.has(a));
    const pool = withoutPrev.length ? withoutPrev : candidates;

    // Sort by who did this stock longest ago — actual entries only (see above)
    const ph = pool.map(() => '?').join(',');
    const histR = await db.execute({ sql: `SELECT stock, MAX(date) AS last_date FROM stock_${stockId} WHERE date < ? AND stock IN (${ph}) GROUP BY stock`, args: [date, ...pool] });
    const lastMap = {};
    histR.rows.forEach(r => { lastMap[r.stock] = r.last_date; });

    pool.sort((a, b) => {
      const la = lastMap[a], lb = lastMap[b];
      if (!la && !lb) return a.localeCompare(b);
      if (!la) return -1;
      if (!lb) return  1;
      return la < lb ? -1 : la > lb ? 1 : a.localeCompare(b);
    });

    return pool[0];
  } catch { return null; }
}

// Returns true if a stock's timing conflicts with the absent half of a half-day leave.
// AM_CUTOFF = '1300': timings before that are AM, >= that are PM.
const AM_CUTOFF = '1300';
function stockConflictsWithLeave(meta, leave_type) {
  if (!meta || leave_type === 'FULL') return true; // full leave → always conflicts
  if (leave_type === 'HALF_AM') {
    // Absent in AM — conflicts only if stock has at least one AM timing
    return meta.timing.some(t => t !== 'any' && t < AM_CUTOFF);
  }
  if (leave_type === 'HALF_PM') {
    // Absent in PM — conflicts only if stock has at least one PM timing
    return meta.timing.some(t => t !== 'any' && t >= AM_CUTOFF);
  }
  return false;
}

// ─── Mark Done streak & stock-duty-free reward ─────────────────────────────
// Only staff genuinely embedded in the rotation (eligible for a broad spread
// of stocks) are in scope — the ~20 gents/shop-open-close roles are eligible
// for only 1-2 categories and could never realistically build a streak worth
// rewarding. Verified against real history before building this feature.
const IN_SCOPE_MIN_STOCKS = 10;

// The streak launched 2026-08-20 — Mark Done was only ever an optional,
// low-stakes toggle before that, so most staff have plenty of historical
// days with zero taps (confirmed against real data: one of the most active
// staff had 49 of 60 assigned days with no Mark Done tap at all). Backfilling
// from an employee's entire assignment history would judge them against a
// habit that had no reason to exist yet and reset everyone to 0% instantly.
// Fixed (not computed at startup) so a server restart never shifts it.
const STREAK_LAUNCH_DATE = '2026-08-20';

// Purse, Bag Stock never counts toward the streak in either direction —
// neither its Mark Done tap earns progress (COMPLETED) nor its absence
// costs any (INCOMPLETE/MISMATCH). Filtered out of `assigned` before any
// of that scoring happens in rollForwardStreak below.
const STREAK_EXCLUDED_STOCKS = new Set(['purse_bag_stock']);

// Front-runner taper: below 70% everyone gains the flat 100/requiredCount
// pace as before. Past that, each further completed day adds progressively
// less — down to 40% of the normal pace right at the 100% edge — so the
// highest streak holders take longer on the final stretch to a reward
// instead of closing it out at the same speed as someone just starting.
const STREAK_TAPER_START     = 70;  // percent progress at which tapering begins
const STREAK_TAPER_MIN_MULT  = 0.4; // gain shrinks to this fraction of normal by 100%
// A low personal active-rate (see computeRequiredCount) can shrink
// requiredCount enough that 100/requiredCount alone would spike well past
// what any single day should be worth (e.g. requiredCount=7 → 14%/day).
// Clamp the final per-day gain to this band regardless of requiredCount or
// taper stage — the underlying pace still varies day to day and person to
// person within it, just never outside [MIN, MAX].
const STREAK_GAIN_MIN = 2;
const STREAK_GAIN_MAX = 6;
function streakDailyGain(currentPercent, requiredCount) {
  const base = 100 / requiredCount;
  let gain = base;
  if (currentPercent >= STREAK_TAPER_START) {
    const t = Math.min(1, (currentPercent - STREAK_TAPER_START) / (100 - STREAK_TAPER_START));
    gain = base * (1 - t * (1 - STREAK_TAPER_MIN_MULT));
  }
  return Math.max(STREAK_GAIN_MIN, Math.min(STREAK_GAIN_MAX, gain));
}

// Reaching 100% grants one skip ticket (see ticket_skips) instead of a
// stock-duty-free day — good for TICKET_EXPIRY_DAYS from the day it's earned.
// Only ever called for the one alias per date that actually wins the
// streak_reward_grants race in rollForwardStreak.
const TICKET_EXPIRY_DAYS = 7;
async function grantTicket(alias, dateGranted) {
  const expiry = shiftDateStr(dateGranted, TICKET_EXPIRY_DAYS);
  await db.execute({
    sql:  'INSERT OR REPLACE INTO staff_tickets (alias, count, granted_date, expiry_date) VALUES (?, 1, ?, ?)',
    args: [alias, dateGranted, expiry],
  }).catch(() => {});
}

// Cached team-average "active rate" (fraction of days an in-scope employee
// gets ≥1 stock assigned) — used as a fallback for employees who don't yet
// have 14 days of their own history to calibrate a personal rate from.
// Refreshed at most once an hour; this app has no cron, so recomputing it on
// every call would be wasteful for a number that barely moves day to day.
let _teamRateCache = null;
async function teamAverageActiveRate(todayIST) {
  const now = Date.now();
  if (_teamRateCache && (now - _teamRateCache.at) < 3600000) return _teamRateCache.value;
  let avg = 0.5;
  try {
    const poolRes = await db.execute('SELECT emp_alias, COUNT(*) AS n FROM stock_assignments GROUP BY emp_alias');
    const inScope = poolRes.rows.filter(r => Number(r.n) >= IN_SCOPE_MIN_STOCKS).map(r => r.emp_alias);
    const rates = [];
    for (const alias of inScope) {
      const firstRes = await db.execute({ sql: 'SELECT MIN(date) AS first FROM assignment WHERE emp_alias = ?', args: [alias] });
      const first = firstRes.rows[0]?.first;
      if (!first) continue;
      const totalDays = Math.round((new Date(todayIST + 'T12:00:00') - new Date(first + 'T12:00:00')) / 86400000);
      if (totalDays < 14) continue;
      const [activeRes, leaveRes] = await Promise.all([
        db.execute({ sql: 'SELECT COUNT(DISTINCT date) AS n FROM assignment WHERE emp_alias = ? AND date >= ? AND date < ?', args: [alias, first, todayIST] }),
        db.execute({ sql: 'SELECT COUNT(DISTINCT date) AS n FROM leaves WHERE emp_alias = ? AND date >= ? AND date < ?', args: [alias, first, todayIST] }),
      ]);
      const denom = totalDays - Number(leaveRes.rows[0]?.n || 0);
      if (denom < 14) continue;
      rates.push(Number(activeRes.rows[0]?.n || 0) / denom);
    }
    if (rates.length) avg = rates.reduce((a, b) => a + b, 0) / rates.length;
  } catch (_) {}
  _teamRateCache = { value: avg, at: now };
  return avg;
}

// How many consecutive completed days = 100% for this person, so a typical-
// cadence person reaches it in ~14 real elapsed days: required_count =
// round(14 * their own active rate), or the team average if they don't have
// 14 days of their own usable history yet.
async function computeRequiredCount(alias, firstActiveDate, todayIST) {
  const totalDays = Math.max(1, Math.round((new Date(todayIST + 'T12:00:00') - new Date(firstActiveDate + 'T12:00:00')) / 86400000));
  const [activeRes, leaveRes] = await Promise.all([
    db.execute({ sql: 'SELECT COUNT(DISTINCT date) AS n FROM assignment WHERE emp_alias = ? AND date >= ? AND date < ?', args: [alias, firstActiveDate, todayIST] }),
    db.execute({ sql: 'SELECT COUNT(DISTINCT date) AS n FROM leaves WHERE emp_alias = ? AND date >= ? AND date < ?', args: [alias, firstActiveDate, todayIST] }),
  ]);
  const denom = totalDays - Number(leaveRes.rows[0]?.n || 0);
  const rate = denom < 14 ? await teamAverageActiveRate(todayIST) : Number(activeRes.rows[0]?.n || 0) / denom;
  return Math.max(1, Math.round(14 * rate));
}

// Appends one row to streak_log — only ever called for a day that actually
// did something (neutral days are never logged, nothing to show). Powers the
// "history roll" opened by tapping the streak badge on the dashboard.
async function logStreakEvent(alias, date, event, delta, detail) {
  await db.execute({
    sql:  'INSERT INTO streak_log (alias, date, event, delta, detail) VALUES (?, ?, ?, ?, ?)',
    args: [alias, date, event, delta, detail],
  }).catch(() => {});
}

// Advances `alias`'s streak from streak_state.last_evaluated up to (not
// including) today. Never evaluates "today" — the owner enters the real
// stock_<id> records every night after close, so a day is only safe to score
// once it's "yesterday or earlier" and that night's entries are final.
// Idempotent and lazy: only does work when there are unevaluated days, so
// it's cheap to call opportunistically with no cron. A day only advances
// progress if every assigned stock was marked done AND each of those taps is
// corroborated by a matching official stock_<id> entry for that date — a tap
// with no matching entry is treated as a false claim: no progress that day,
// plus a random 1-9 point penalty. Every meaningful day outcome (completed,
// incomplete, mismatch, reward earned) is appended to streak_log — see
// logStreakEvent — powering the history roll opened from the streak badge.
async function rollForwardStreak(alias) {
  try {
    const eligibleRes = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM stock_assignments WHERE emp_alias = ?', args: [alias] });
    if (Number(eligibleRes.rows[0]?.n || 0) < IN_SCOPE_MIN_STOCKS) return; // out of scope, never resume

    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

    let state = (await db.execute({ sql: 'SELECT * FROM streak_state WHERE alias = ?', args: [alias] })).rows[0];
    if (!state) {
      const firstRes = await db.execute({ sql: 'SELECT MIN(date) AS first FROM assignment WHERE emp_alias = ?', args: [alias] });
      const realFirst = firstRes.rows[0]?.first;
      if (!realFirst) return; // never assigned anything yet — nothing to track
      // Never backfill earlier than the streak's launch date — see
      // STREAK_LAUNCH_DATE above. A newer employee whose real first
      // assignment is after launch still starts from their own real date.
      const first = realFirst > STREAK_LAUNCH_DATE ? realFirst : STREAK_LAUNCH_DATE;
      state = {
        alias, first_active_date: first, progress_percent: 0,
        required_count: await computeRequiredCount(alias, first, todayIST),
        pending_rewards: 0, last_evaluated: shiftDateStr(first, -1),
      };
      await db.execute({
        sql:  'INSERT INTO streak_state (alias, first_active_date, progress_percent, required_count, pending_rewards, last_evaluated) VALUES (?, ?, ?, ?, ?, ?)',
        args: [state.alias, state.first_active_date, state.progress_percent, state.required_count, state.pending_rewards, state.last_evaluated],
      });
    }

    let cursor         = shiftDateStr(state.last_evaluated, 1);
    let percent         = Number(state.progress_percent);
    let pending          = Number(state.pending_rewards);
    const requiredCount  = Number(state.required_count);
    let lastEvaluated    = state.last_evaluated;

    while (cursor < todayIST) {
      const assignedRes = await db.execute({ sql: 'SELECT DISTINCT stock_id FROM assignment WHERE date = ? AND emp_alias = ?', args: [cursor, alias] });
      const assigned = assignedRes.rows.map(r => r.stock_id).filter(sid => !STREAK_EXCLUDED_STOCKS.has(sid));

      if (assigned.length > 0) {
        const leaveRes  = await db.execute({ sql: 'SELECT leave_type FROM leaves WHERE date = ? AND emp_alias = ?', args: [cursor, alias] });
        const leaveType = leaveRes.rows[0]?.leave_type || null;
        const neutral   = leaveType && (leaveType === 'FULL' || assigned.every(sid => stockConflictsWithLeave(STOCK_META[sid], leaveType)));

        if (!neutral) {
          const doneRes = await db.execute({
            sql:  `SELECT DISTINCT stock_id FROM done_marks WHERE date = ? AND alias = ? AND stock_id IN (${assigned.map(() => '?').join(',')})`,
            args: [cursor, alias, ...assigned],
          });
          const doneStocks = doneRes.rows.map(r => r.stock_id);

          if (doneStocks.length < assigned.length) {
            const before = percent;
            percent = 0; // incomplete day
            if (before > 0) {
              await logStreakEvent(alias, cursor, 'INCOMPLETE', -before, null);
            }
          } else {
            const mismatches = [];
            for (const sid of doneStocks) {
              let officialRow = null;
              try {
                officialRow = (await db.execute({ sql: `SELECT 1 FROM stock_${sid} WHERE date = ? AND stock = ? LIMIT 1`, args: [cursor, alias] })).rows[0];
              } catch (_) {}
              if (!officialRow) mismatches.push(sid);
            }
            if (mismatches.length) {
              const penalty = 1 + Math.floor(Math.random() * 9); // random 1-9
              percent = Math.max(0, percent - penalty);
              const labels = mismatches.map(sid => STOCK_CATEGORIES.find(c => c.id === sid)?.label || sid).join(', ');
              await logStreakEvent(alias, cursor, 'MISMATCH', -penalty, labels);
            } else {
              const gain = streakDailyGain(percent, requiredCount);
              percent += gain;
              await logStreakEvent(alias, cursor, 'COMPLETED', gain, null);
              if (percent >= 100) {
                // Only one alias may cross 100% on any given date — `date`
                // is the primary key of streak_reward_grants, so whoever
                // gets here first for `cursor` wins the ticket; anyone else
                // who also completed today is held at 99% and re-attempts
                // the crossing on a later day (see streak_reward_grants).
                let won = false;
                try {
                  await db.execute({ sql: 'INSERT INTO streak_reward_grants (date, alias) VALUES (?, ?)', args: [cursor, alias] });
                  won = true;
                } catch (_) { won = false; }
                if (won) {
                  percent = 0;
                  await grantTicket(alias, cursor);
                  await logStreakEvent(alias, cursor, 'REWARD_EARNED', 0, null);
                } else {
                  percent = 99;
                }
              }
            }
          }
        }
      } // else: zero assignments that day — neutral, streak untouched

      lastEvaluated = cursor;
      cursor = shiftDateStr(cursor, 1);
    }

    const newRequiredCount = await computeRequiredCount(alias, state.first_active_date, todayIST);
    await db.execute({
      sql:  `UPDATE streak_state SET progress_percent = ?, pending_rewards = ?, required_count = ?, last_evaluated = ?, updated_at = datetime('now','localtime') WHERE alias = ?`,
      args: [percent, pending, newRequiredCount, lastEvaluated, alias],
    });
  } catch (err) {
    console.error('[STREAK] rollForwardStreak failed for', alias, err.message);
  }
}

// Round-robin fairness gate: nobody may receive their Nth reward until every
// other in-scope, active employee has at least N-1 (generalizes "everyone
// gets their 1st before anyone gets a 2nd" to every subsequent round).
// Called once per /api/auto-assign generation, after a full rollForwardStreak
// batch pass, right before that date's exclusion sets are built — so a
// release here is reflected immediately in that same generation run.
async function releasePendingRewards(targetDate) {
  try {
    const todayIST    = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const tomorrowIST = shiftDateStr(todayIST, 1);

    const poolRes = await db.execute('SELECT emp_alias, COUNT(*) AS n FROM stock_assignments GROUP BY emp_alias');
    const inScopeAliases = poolRes.rows.filter(r => Number(r.n) >= IN_SCOPE_MIN_STOCKS).map(r => r.emp_alias);
    if (!inScopeAliases.length) return;

    const activeRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE COALESCE(is_active,1) = 1");
    const activeSet = new Set(activeRes.rows.map(r => r.alias));
    const aliases = inScopeAliases.filter(a => activeSet.has(a));
    if (!aliases.length) return;

    const grantedRes = await db.execute('SELECT alias, COUNT(*) AS n FROM reward_days GROUP BY alias');
    const grantedMap = {};
    grantedRes.rows.forEach(r => { grantedMap[r.alias] = Number(r.n); });

    const stateRes = await db.execute({
      sql:  `SELECT alias, pending_rewards FROM streak_state WHERE alias IN (${aliases.map(() => '?').join(',')})`,
      args: aliases,
    });
    const pendingMap = {};
    stateRes.rows.forEach(r => { pendingMap[r.alias] = Number(r.pending_rewards); });

    // Gate on GRANTED-only counts, not granted+pending — a person's own
    // banked-but-unreleased credit must never count toward the team floor,
    // or it would incorrectly let them hold back a teammate who is still
    // genuinely behind on real, released rewards. teamMin is recomputed
    // fresh each pass so everyone currently tied at the floor releases
    // together before the floor is allowed to rise.
    let changed = true, guard = 0;
    while (changed && guard++ < 50) {
      changed = false;
      const teamMin = Math.min(...aliases.map(a => grantedMap[a] || 0));

      for (const alias of aliases) {
        if ((pendingMap[alias] || 0) > 0 && (grantedMap[alias] || 0) === teamMin) {
          const releaseDate = targetDate >= tomorrowIST ? targetDate : tomorrowIST;
          try {
            await db.execute({ sql: 'INSERT INTO reward_days (alias, reward_date) VALUES (?, ?)', args: [alias, releaseDate] });
            grantedMap[alias] = (grantedMap[alias] || 0) + 1;
            pendingMap[alias] = (pendingMap[alias] || 0) - 1;
            await db.execute({ sql: 'UPDATE streak_state SET pending_rewards = ? WHERE alias = ?', args: [pendingMap[alias], alias] });

            const existingAssign = await db.execute({ sql: 'SELECT 1 FROM assignment WHERE date = ? AND emp_alias = ? LIMIT 1', args: [releaseDate, alias] });
            if (existingAssign.rows.length) await reassignSlotsForLeave(releaseDate, alias, 'FULL', false, 'REWARD');

            changed = true;
            break; // recompute teamMin fresh next iteration
          } catch (_) {
            // UNIQUE(alias, reward_date) collision — already released for this date
            pendingMap[alias] = Math.max(0, (pendingMap[alias] || 0) - 1);
          }
        }
      }
    }
  } catch (err) {
    console.error('[STREAK] releasePendingRewards failed:', err.message);
  }
}

// ─── Workload Directive — free-text parser (local, no external API) ───────────
// Parses sentences like "increase work for Chinnammal slightly for 1 week and
// decrease workload by minimum one stock for Raji-2" (rotation-priority nudge)
// or "put Raji-2 in Ring Stock for the next 10 days" (pin to a specific stock)
// into structured directives. Deliberately rule-based (regex + keyword
// matching), not a call to an LLM — this app runs on no budget, so this
// trades some flexibility on creative phrasing for zero cost and instant
// response. Handles one directive per "and"-joined clause; a clause naming
// two people (e.g. "for X and Y") won't split correctly — that's a known,
// disclosed limitation.
const WORKLOAD_NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function parseDurationDays(clause, fallbackDays) {
  const m = clause.match(/for\s+(?:the\s+)?(?:next\s+)?(\d+|a|one|two|three|four|five|six|seven|eight|nine|ten)\s*(week|day)s?/i);
  if (!m) return fallbackDays;
  const n = m[1].toLowerCase();
  const count = (n === 'a') ? 1 : (WORKLOAD_NUMBER_WORDS[n] ?? (parseInt(n, 10) || 1));
  return /week/i.test(m[2]) ? count * 7 : count;
}

function parseDirectives(text, knownAliases) {
  const workloadDirectives = [];
  const pinDirectives = [];
  const unparsed = [];
  const clauses = String(text || '').split(/\s+and\s+/i).map(s => s.trim()).filter(Boolean);
  // Longest alias/label first so "RAJI-2" is matched before a shorter "RAJI"
  // would be, and "METTY, MOOKUTHI STOCK" before "STOCK" alone
  const sortedAliases = [...knownAliases].sort((a, b) => b.length - a.length);
  const sortedStocks  = [...STOCK_CATEGORIES].sort((a, b) => b.label.length - a.label.length);

  for (const clause of clauses) {
    const lower = clause.toLowerCase();

    // Pin directive: "put/assign/place/pin/keep ALIAS in/on/to STOCK [for N days]"
    if (/\b(put|place|assign|pin|keep)\b/i.test(clause)) {
      const alias = sortedAliases.find(a => lower.includes(a.toLowerCase()));
      const stock = sortedStocks.find(c => lower.includes(c.label.toLowerCase()));
      if (alias && stock) {
        pinDirectives.push({
          alias, stock_id: stock.id, stock_label: stock.label,
          duration_days: parseDurationDays(clause, 7), raw_text: clause,
        });
        continue;
      }
    }

    // Workload directive: "increase/decrease work ... for ALIAS"
    let direction = null;
    if (/\b(decrease|less|lighter|reduce|lower)\b/i.test(clause)) direction = 'decrease';
    else if (/\b(increase|more|heavier|harder|higher)\b/i.test(clause)) direction = 'increase';
    if (direction) {
      const alias = sortedAliases.find(a => lower.includes(a.toLowerCase()));
      if (alias) {
        // Intensity: an explicit count (e.g. "minimum one stock") wins over
        // adverbs; exclude numbers that belong to a "for N week/day" duration phrase.
        let intensity = 2;
        const numMatch = clause.match(/\b(?:by\s+)?(?:minimum\s+)?(\d+|one|two|three|four|five)\b(?!\s*(week|day))/i);
        if (numMatch) {
          const raw = numMatch[1].toLowerCase();
          intensity = WORKLOAD_NUMBER_WORDS[raw] ?? parseInt(raw, 10);
        } else if (/\b(slightly|a little|a bit|somewhat)\b/i.test(clause)) {
          intensity = 1;
        } else if (/\b(a lot|heavily|significantly|much|greatly)\b/i.test(clause)) {
          intensity = 4;
        }
        intensity = Math.min(Math.max(intensity || 2, 1), 5);

        workloadDirectives.push({
          alias, direction, intensity,
          duration_days: parseDurationDays(clause, 7), raw_text: clause,
        });
        continue;
      }
    }

    unparsed.push(clause);
  }

  return { workloadDirectives, pinDirectives, unparsed };
}

// Shift a 'YYYY-MM-DD' date string by `days` (may be negative)
function shiftDateStr(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// Fetch active (non-expired) workload_bias rows and collapse to a net
// intensity per alias — positive = increase, negative = decrease. This is a
// STOCK COUNT (how many of their stocks to nudge), not a date-shift amount —
// see applyWorkloadNudge below for why.
async function getWorkloadBiasMap(todayIST) {
  const map = {}; // alias -> net signed intensity
  try {
    const r = await db.execute({
      sql:  'SELECT emp_alias, direction, intensity FROM workload_bias WHERE expires_at >= ?',
      args: [todayIST],
    });
    r.rows.forEach(row => {
      const signed = Number(row.intensity) * (row.direction === 'increase' ? 1 : -1);
      map[row.emp_alias] = (map[row.emp_alias] || 0) + signed;
    });
  } catch (_) {}
  return map;
}

// Fetch active (non-expired) pin_directives, grouped by stock_id — used by
// auto-assign to force a person into a specific stock for the stated period.
async function getPinnedMap(todayIST) {
  const map = {}; // stock_id -> [alias, ...]
  try {
    const r = await db.execute({
      sql:  'SELECT emp_alias, stock_id FROM pin_directives WHERE expires_at >= ?',
      args: [todayIST],
    });
    r.rows.forEach(row => {
      if (!map[row.stock_id]) map[row.stock_id] = [];
      map[row.stock_id].push(row.emp_alias);
    });
  } catch (_) {}
  return map;
}

// Applies a workload_bias nudge WITHOUT it being noticeable: rather than
// shifting every stock this person is eligible for (which would make them
// suddenly top the rotation everywhere at once — an obvious, all-at-once
// pile-up), it only nudges the `intensity` stocks where they were already
// closest to being picked naturally. That rides on the existing rotation
// instead of overriding it, so an "increase" shows up as slightly more work
// spread quietly across a few near-due stocks — not a flood of new
// assignments appearing out of nowhere. `lastByEmpMap` is mutated in place:
// { stock_id: { alias: last_date_or_undefined } }.
// Returns the list of nudges actually applied ({ sid, alias, direction }) so
// callers can explain a pick later (e.g. the "why was this picked" UI) —
// without this, a workload-nudged pick would look identical to a normal one.
function applyWorkloadNudge(lastByEmpMap, eligibleStockIdsByAlias, workloadBiasMap, targetDate) {
  const NUDGE_DAYS = 3; // small — just enough to tip a close call, never a hard override
  const applied = [];
  Object.entries(workloadBiasMap).forEach(([alias, netIntensity]) => {
    if (!netIntensity) return;
    const eligibleIds = eligibleStockIdsByAlias(alias);
    if (!eligibleIds.length) return;

    const ranked = eligibleIds.slice().sort((a, b) => {
      const da = lastByEmpMap[a]?.[alias], db_ = lastByEmpMap[b]?.[alias];
      if (!da && !db_) return 0;
      if (!da) return -1; // never done ranks as most "due"
      if (!db_) return 1;
      return da < db_ ? -1 : da > db_ ? 1 : 0;
    });

    const n = Math.min(Math.abs(netIntensity), ranked.length);
    const sign = netIntensity > 0 ? 1 : -1; // increase: nudge earlier (more due); decrease: nudge later (less due)
    ranked.slice(0, n).forEach(sid => {
      if (!lastByEmpMap[sid]) lastByEmpMap[sid] = {};
      const cur = lastByEmpMap[sid][alias];
      // Never actually done this stock — there's no real date to nudge, and
      // "never done" already ranks as maximally due everywhere else in the
      // algorithm (see the `!da` checks). Falling back to targetDate here
      // would fabricate a date, and for a "decrease" nudge that date lands
      // in the FUTURE — silently demoting a brand-new hire (whose every
      // stock reads "never done") from guaranteed top priority to dead last.
      if (!cur) return;
      lastByEmpMap[sid][alias] = shiftDateStr(cur, -sign * NUDGE_DAYS);
      applied.push({ sid, alias, direction: sign > 0 ? 'increase' : 'decrease' });
    });
  });
  return applied;
}

// Notifies `toAlias` that a stock was just reassigned to them because
// `fromAlias` booked leave for `date`. Fire-and-forget from the caller's
// perspective — errors are swallowed the same way every other push send
// in this app already is, so a notification failure never breaks reassignment.
async function notifyReassignment(fromAlias, toAlias, date, stockLabel) {
  if (!webpush && !firebaseAdmin) return;
  try {
    const todayIST    = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const tomorrowIST = (() => {
      const t = new Date(); t.setDate(t.getDate() + 1);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(t);
    })();
    const d       = new Date(date + 'T12:00:00');
    const dateFmt = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const dayWord = date === todayIST ? 'today' : date === tomorrowIST ? 'tomorrow' : `on ${dateFmt}`;

    const title = '📋 Stock Reassigned';
    const body  = `${fromAlias} booked leave for ${dateFmt}, so ${stockLabel} is assigned to you ${dayWord}`;
    const tag   = `aj-reassign-${date}-${toAlias}`;

    if (webpush) {
      const subs = await db.execute({ sql: 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE emp_alias = ?', args: [toAlias] }).catch(() => ({ rows: [] }));
      const payload = JSON.stringify({ title, body, url: '/entry.html', tag });
      for (const sub of subs.rows) {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        } catch (e) {
          if (e.statusCode === 410 || e.statusCode === 404) {
            await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] }).catch(() => {});
          }
        }
      }
    }

    if (firebaseAdmin) {
      const fcmRows = await db.execute({ sql: 'SELECT token FROM fcm_tokens WHERE emp_alias = ?', args: [toAlias] }).catch(() => ({ rows: [] }));
      for (const row of fcmRows.rows) {
        try {
          await firebaseAdmin.messaging().send({
            token:        row.token,
            notification: { title, body },
            data:         { url: '/entry.html', tag },
            android:      { priority: 'high', notification: { channelId: 'default', sound: 'default' } },
          });
        } catch (e) {
          if (e.code === 'messaging/registration-token-not-registered') {
            await db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [row.token] }).catch(() => {});
          }
        }
      }
    }
  } catch (e) {
    console.error('[PUSH] Reassignment notification error:', e.message);
  }
}

// Helper: reassign assignment-table slots for `alias` on `date`.
// With leave_type, only reassign slots that fall in the absent half.
// notify=false suppresses the "booked leave" push (used when this is called
// for reasons other than an actual leave booking, e.g. disabling an employee).
// `reason` is logged to leave_reassignments so the owner can later tell a
// leave-caused reassignment apart from a disable-caused or manual-sync one —
// only 'LEAVE' rows are offered for restoring after a cancellation is approved.
// Returns array of { stock, to } (to=null means no replacement found, slot removed)
async function reassignSlotsForLeave(date, alias, leave_type = 'FULL', notify = true, reason = 'LEAVE') {
  const reassigned = [];
  for (const cat of STOCK_CATEGORIES) {
    const meta = STOCK_META[cat.id];
    // Skip stocks the employee can still do (not in their absent period)
    if (leave_type !== 'FULL' && !stockConflictsWithLeave(meta, leave_type)) continue;

    const existing = await db.execute({
      sql:  'SELECT id FROM assignment WHERE date = ? AND stock_id = ? AND emp_alias = ?',
      args: [date, cat.id, alias],
    });
    if (!existing.rows.length) continue;
    const next = await findReplacement(cat.id, date, alias);
    if (next) {
      await db.execute({
        sql:  'UPDATE assignment SET emp_alias = ?, entry_by = ? WHERE date = ? AND stock_id = ? AND emp_alias = ?',
        args: [next, 'AUTO-REASSIGN', date, cat.id, alias],
      });
      reassigned.push({ stock: cat.label, to: next });
      if (notify) notifyReassignment(alias, next, date, cat.label).catch(() => {});
    } else {
      await db.execute({
        sql:  'DELETE FROM assignment WHERE date = ? AND stock_id = ? AND emp_alias = ?',
        args: [date, cat.id, alias],
      });
      reassigned.push({ stock: cat.label, to: null });
    }
    await db.execute({
      sql:  'INSERT INTO leave_reassignments (leave_date, emp_alias, stock_id, to_alias, reason) VALUES (?, ?, ?, ?, ?)',
      args: [date, alias, cat.id, next || null, reason],
    }).catch(() => {});
  }
  return reassigned;
}

// GET my own leaves (includes pending_cancel flag for leaves with an open cancellation request)
app.get('/api/my-leaves', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json([]);
    const [leavesRes, pendingRes] = await Promise.all([
      db.execute({
        sql: `SELECT l.id, l.date, COALESCE(l.leave_type,'FULL') AS leave_type, COALESCE(lb.booked_by, 'ADMIN') AS booked_by
              FROM leaves l LEFT JOIN leave_bookings lb ON lb.date = l.date AND lb.emp_alias = l.emp_alias
              WHERE l.emp_alias = ? ORDER BY l.date ASC`,
        args: [alias],
      }),
      db.execute({ sql: "SELECT leave_id FROM leave_cancel_requests WHERE emp_alias = ? AND status = 'PENDING'", args: [alias] }),
    ]);
    const pendingIds = new Set(pendingRes.rows.map(r => Number(r.leave_id)));
    res.json(leavesRes.rows.map(l => ({ ...l, pending_cancel: pendingIds.has(Number(l.id)) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET my own Mark Done streak status — advances it up through yesterday
// (see rollForwardStreak) then reports where it stands. Staff outside the
// real rotation (see IN_SCOPE_MIN_STOCKS) simply never get a streak_state
// row — in_scope:false tells the dashboard to hide the indicator entirely
// rather than show a misleading 0% for someone the feature doesn't apply to.
app.get('/api/my-streak', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json({ in_scope: false, progress_percent: 0, reward_today: false, reward_upcoming: null });

    await rollForwardStreak(alias);

    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const [stateRes, rewardRes] = await Promise.all([
      db.execute({ sql: 'SELECT progress_percent FROM streak_state WHERE alias = ?', args: [alias] }),
      db.execute({ sql: 'SELECT reward_date FROM reward_days WHERE alias = ? AND reward_date >= ? ORDER BY reward_date ASC', args: [alias, todayIST] }),
    ]);

    const inScope  = stateRes.rows.length > 0;
    const progress = Math.round(Number(stateRes.rows[0]?.progress_percent || 0));
    const rewardToday    = rewardRes.rows.some(r => r.reward_date === todayIST);
    const rewardUpcoming = rewardRes.rows.find(r => r.reward_date > todayIST)?.reward_date || null;

    res.json({ in_scope: inScope, progress_percent: progress, reward_today: rewardToday, reward_upcoming: rewardUpcoming });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET my own streak history — the "message roll" opened by tapping the
// streak badge. Only meaningful days are ever logged (see logStreakEvent),
// so this is naturally already just the events worth showing, newest first.
app.get('/api/my-streak-log', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json([]);
    const r = await db.execute({
      sql:  'SELECT date, event, delta, detail FROM streak_log WHERE alias = ? ORDER BY date DESC, id DESC LIMIT 60',
      args: [alias],
    });
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET my current skip ticket — {count, expiry_date}. Lazily expires an
// unused ticket that's passed its 7-day window (see grantTicket /
// TICKET_EXPIRY_DAYS) rather than needing a cron job.
app.get('/api/my-ticket', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json({ count: 0, expiry_date: null });
    // The dashboard fetches this alongside /api/my-streak in parallel — without
    // rolling forward here too, a request that happens to land first could
    // report yesterday's ticket count even though this very evaluation is what
    // just crossed 100% and granted one. Rolling forward is idempotent (see
    // rollForwardStreak), so calling it from both endpoints is safe and keeps
    // the streak-reset-to-0% and ticket-count-to-1 transition atomic from the
    // client's point of view, regardless of which request resolves first.
    await rollForwardStreak(alias);
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const row = (await db.execute({ sql: 'SELECT count, granted_date, expiry_date FROM staff_tickets WHERE alias = ?', args: [alias] })).rows[0];
    if (row && Number(row.count) > 0 && row.expiry_date && todayIST > row.expiry_date) {
      await db.execute({ sql: 'UPDATE staff_tickets SET count = 0 WHERE alias = ?', args: [alias] });
      return res.json({ count: 0, granted_date: null, expiry_date: null });
    }
    const count = row ? Number(row.count) : 0;
    res.json({
      count,
      granted_date: count > 0 ? row.granted_date : null,
      expiry_date:  count > 0 ? row.expiry_date  : null,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET stocks this employee could spend their ticket on right now — their own
// roster (stock_assignments), minus Morning Cleaning (never skippable),
// minus anything already locked in for today/tomorrow (a ticket only holds
// back an upcoming, not-yet-assigned turn — see /api/redeem-ticket), minus
// any stock they're already mid-skip on.
app.get('/api/my-ticket-skippable-stocks', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json([]);
    const todayIST    = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const tomorrowIST = shiftDateStr(todayIST, 1);

    const [rosterRes, lockedRes, activeSkipRes] = await Promise.all([
      db.execute({ sql: 'SELECT stock_id FROM stock_assignments WHERE emp_alias = ?', args: [alias] }),
      db.execute({ sql: 'SELECT DISTINCT stock_id FROM assignment WHERE emp_alias = ? AND date IN (?, ?)', args: [alias, todayIST, tomorrowIST] }),
      db.execute({ sql: 'SELECT stock_id FROM ticket_skips WHERE alias = ? AND active = 1', args: [alias] }),
    ]);
    const locked   = new Set(lockedRes.rows.map(r => r.stock_id));
    const skipping = new Set(activeSkipRes.rows.map(r => r.stock_id));

    const stocks = rosterRes.rows
      .map(r => r.stock_id)
      .filter(sid => sid !== 'morning_cleaning' && !locked.has(sid) && !skipping.has(sid))
      .map(sid => ({ id: sid, label: STOCK_CATEGORIES.find(c => c.id === sid)?.label || sid }));

    res.json(stocks);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST redeem the employee's own ticket to skip one stock category going
// forward — see ticket_skips (excluded from auto-assign for that stock
// until every other staff member on its roster has had a turn since — see
// the PUT /api/assignment save handler). Also quietly dents their streak by
// a small random 1-9 points (same range as the existing MISMATCH penalty,
// and just as silent — no streak_log entry), so a ticket isn't a completely
// free ride against the "not more than 1 person a day" streak cap above.
app.post('/api/redeem-ticket', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(401).json({ error: 'Not logged in' });
    const { stock_id } = req.body;
    if (!stock_id) return res.status(400).json({ error: 'stock_id required' });
    if (stock_id === 'morning_cleaning') return res.status(400).json({ error: 'Morning Cleaning cannot be skipped' });

    const todayIST    = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const tomorrowIST = shiftDateStr(todayIST, 1);

    const tRow = (await db.execute({ sql: 'SELECT count, expiry_date FROM staff_tickets WHERE alias = ?', args: [alias] })).rows[0];
    if (!tRow || Number(tRow.count) < 1 || (tRow.expiry_date && todayIST > tRow.expiry_date)) {
      return res.status(400).json({ error: 'No ticket available' });
    }

    const rosterRow = (await db.execute({ sql: 'SELECT 1 FROM stock_assignments WHERE stock_id = ? AND emp_alias = ?', args: [stock_id, alias] })).rows[0];
    if (!rosterRow) return res.status(400).json({ error: 'Not eligible for this stock' });

    const lockedRow = (await db.execute({
      sql:  'SELECT 1 FROM assignment WHERE emp_alias = ? AND stock_id = ? AND date IN (?, ?)',
      args: [alias, stock_id, todayIST, tomorrowIST],
    })).rows[0];
    if (lockedRow) return res.status(400).json({ error: 'Already assigned today or tomorrow — only an upcoming turn can be skipped' });

    const activeRow = (await db.execute({
      sql:  'SELECT 1 FROM ticket_skips WHERE alias = ? AND stock_id = ? AND active = 1',
      args: [alias, stock_id],
    })).rows[0];
    if (activeRow) return res.status(400).json({ error: 'Already skipping this stock' });

    await db.execute({ sql: 'UPDATE staff_tickets SET count = 0 WHERE alias = ?', args: [alias] });
    await db.execute({ sql: 'INSERT INTO ticket_skips (alias, stock_id) VALUES (?, ?)', args: [alias, stock_id] });

    const dip = 1 + Math.floor(Math.random() * 9);
    await db.execute({ sql: 'UPDATE streak_state SET progress_percent = MAX(0, progress_percent - ?) WHERE alias = ?', args: [dip, alias] });

    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET my own last-done date per stock (real entries only) — used for a
// personal "I last did this on..." reminder next to an employee's own
// assigned stocks. Scoped to the logged-in session's alias only; no other
// employee's data is exposed here.
app.get('/api/my-last-done', async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json({});
    const map = {};
    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute({
          sql:  `SELECT MAX(date) AS last_date FROM stock_${cat.id} WHERE stock = ?`,
          args: [alias],
        });
        const d = r.rows[0]?.last_date;
        if (d) map[cat.id] = d;
      } catch (_) {}
    }));
    res.json(map);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET today's overdue (30+ min past due, still unmarked) stocks — powers the
// dashboard's overdue banner, shown to whoever opens the app regardless of
// role, same as the team done/pending coloring.
app.get('/api/overdue-stocks', async (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  try {
    res.json(await computeOverdueStocks(date));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET my own done-marks for a date — which of today's assigned stocks I've
// already tapped "Mark Done" for. Powers the dashboard streak bar.
app.get('/api/my-done-marks', async (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json([]);
    const r = await db.execute({ sql: 'SELECT stock_id FROM done_marks WHERE date = ? AND alias = ?', args: [date, alias] });
    res.json(r.rows.map(row => row.stock_id));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET done-marks for every employee on a date, grouped by stock — {stock_id: [alias,...]},
// ordered by when each was marked. Powers the Entry page's dropdown pre-selection.
app.get('/api/done-marks', async (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  try {
    const r = await db.execute({ sql: 'SELECT stock_id, alias FROM done_marks WHERE date = ? ORDER BY marked_at ASC, id ASC', args: [date] });
    const map = {};
    r.rows.forEach(({ stock_id, alias }) => {
      if (!map[stock_id]) map[stock_id] = [];
      map[stock_id].push(alias);
    });
    res.json(map);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST mark a stock done — only for a stock the caller is actually assigned
// to today (checked against the AUTO-ASSIGN plan), so this can't be spoofed
// into pre-selecting an arbitrary name on the Entry page.
app.post('/api/done-marks', async (req, res) => {
  const { date, stock_id, confirm } = req.body;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  if (date !== todayIST) return res.status(400).json({ error: 'Can only mark today\'s stocks done' });
  // Too early for this stock's mark-done window — warn instead of recording,
  // unless the client is re-submitting the confirm within 10s of the warning.
  const windowStart = MARK_DONE_WINDOW_START[stock_id];
  if (windowStart && !confirm && nowISTParts().hhmm < windowStart) {
    return res.json({ ok: false, early: true, message: EARLY_MARK_DONE_MESSAGE });
  }
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const assigned = await db.execute({
      sql:  "SELECT 1 FROM assignment WHERE date = ? AND stock_id = ? AND source = 'AUTO-ASSIGN' AND emp_alias = ?",
      args: [date, stock_id, alias],
    });
    if (!assigned.rows.length) return res.status(403).json({ error: 'You are not assigned to this stock today' });
    await db.execute({
      sql:  'INSERT OR IGNORE INTO done_marks (date, stock_id, alias) VALUES (?, ?, ?)',
      args: [date, stock_id, alias],
    });
    res.json({ ok: true, done: true });

    // Cancels every live "10 min before" / "overdue" reminder timing slot
    // for this stock, not just the one that happened to trigger first.
    cancelPendingStockReminders(date, stock_id, alias);

    // Notify owners — best-effort, fired after responding so it doesn't add
    // latency to the tap itself.
    const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
    getOwnerAliases().then(owners => {
      owners.filter(o => o !== alias).forEach(owner => {
        pushToAlias(owner, {
          title: 'Stock Marked Done',
          body:  `${alias} marked ${label} done`,
          url:   '/dashboard.html',
          tag:   `done-mark-${stock_id}-${date}`,
        }).catch(() => {});
      });
    }).catch(() => {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE undo a done-mark (self only)
app.delete('/api/done-marks/:date/:stock_id', async (req, res) => {
  const { date, stock_id } = req.params;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    await db.execute({
      sql:  'DELETE FROM done_marks WHERE date = ? AND stock_id = ? AND alias = ?',
      args: [date, stock_id, alias],
    });
    res.json({ ok: true, done: false });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Stock swap requests ────────────────────────────────────────────────────
// One-way hand-off: a staff member offers their assigned stock (today/tomorrow
// only) to another eligible, free, not-on-leave staff member. Nothing changes
// in `assignment` until the target accepts — see findSwapBlocker() above for
// the eligibility checks. `target_stock_id` is kept (unused, stored '') on the
// swap_requests table for schema compatibility with the original two-way design.

function fmtSwapDate(d) {
  return new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function todayTomorrowIST() {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + 86400000));
  return { today, tomorrow };
}

// GET the list of staff a stock could be handed off to on a given date:
// generally allowed to do it (stock_assignments roster), not on leave, not
// already on it, not booked into a same-time/conflicting stock, and eligible
// under gender/same-city rules (via findSwapBlocker).
app.get('/api/swap-candidates', requireAuth, async (req, res) => {
  const { date, stock_id } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });

    const { today, tomorrow } = todayTomorrowIST();
    if (date !== today && date !== tomorrow) return res.status(400).json({ error: 'Swaps are only available for today or tomorrow' });

    const poolRes = await db.execute({ sql: 'SELECT DISTINCT emp_alias FROM stock_assignments WHERE stock_id = ?', args: [stock_id] });
    const pool = poolRes.rows.map(r => r.emp_alias).filter(a => a && a !== alias);
    if (!pool.length) return res.json([]);

    const activeRes = await db.execute({
      sql: `SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE is_active = 1 AND COALESCE(alias_name, name) IN (${pool.map(() => '?').join(',')})`,
      args: pool,
    });
    const activeSet = new Set(activeRes.rows.map(r => r.alias));

    const candidates = [];
    for (const candidate of pool) {
      if (!activeSet.has(candidate)) continue;
      const blocker = await findSwapBlocker(date, candidate, '', stock_id, alias);
      if (!blocker) candidates.push(candidate);
    }
    candidates.sort();
    res.json(candidates);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST create a swap (hand-off) request — body: { date, my_stock_id, target_alias }
app.post('/api/swap-requests', requireAuth, async (req, res) => {
  const { date, my_stock_id, target_alias } = req.body;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(my_stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  if (!target_alias) return res.status(400).json({ error: 'target_alias required' });
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    if (alias === target_alias) return res.status(400).json({ error: "You can't hand off a stock to yourself" });

    const { today, tomorrow } = todayTomorrowIST();
    if (date !== today && date !== tomorrow) return res.status(400).json({ error: 'Swaps are only available for today or tomorrow' });

    const mine = await db.execute({
      sql:  "SELECT 1 FROM assignment WHERE date = ? AND stock_id = ? AND source = 'AUTO-ASSIGN' AND emp_alias = ?",
      args: [date, my_stock_id, alias],
    });
    if (!mine.rows.length) return res.status(403).json({ error: 'You are not assigned to that stock on this date' });

    const already = await db.execute({
      sql:  "SELECT 1 FROM assignment WHERE date = ? AND stock_id = ? AND emp_alias = ?",
      args: [date, my_stock_id, target_alias],
    });
    if (already.rows.length) return res.status(400).json({ error: `${target_alias} is already on that stock` });

    const doneRows = await db.execute({
      sql:  'SELECT 1 FROM done_marks WHERE date = ? AND stock_id = ? AND alias = ?',
      args: [date, my_stock_id, alias],
    });
    if (doneRows.rows.length) return res.status(400).json({ error: 'This is already marked done today — can\'t hand it off' });

    const dupe = await db.execute({
      sql: "SELECT 1 FROM swap_requests WHERE status = 'PENDING' AND date = ? AND requester_alias = ? AND requester_stock_id = ?",
      args: [date, alias, my_stock_id],
    });
    if (dupe.rows.length) return res.status(400).json({ error: 'A swap request already exists for this stock today' });

    const cd1 = await findGiveUpCooldownBlocker(alias, my_stock_id);
    if (cd1) return res.status(400).json({ error: cd1 });

    const err1 = await findSwapBlocker(date, target_alias, '', my_stock_id, alias);
    if (err1) return res.status(400).json({ error: err1 });

    const ins = await db.execute({
      sql:  "INSERT INTO swap_requests (date, requester_alias, requester_stock_id, target_alias, target_stock_id) VALUES (?, ?, ?, ?, '')",
      args: [date, alias, my_stock_id, target_alias],
    });
    res.json({ ok: true });

    const myLabel = STOCK_CATEGORIES.find(c => c.id === my_stock_id)?.label || my_stock_id;
    pushToAlias(target_alias, {
      title: 'Swap Request',
      body:  `${alias} wants you to take over their ${myLabel} on ${fmtSwapDate(date)}`,
      url:   '/dashboard.html',
      tag:   `swap-request-${ins.lastInsertRowid}`,
      type:  'swap-request',
    }).catch(() => {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET incoming + outgoing pending swap requests for the caller
app.get('/api/swap-requests', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json({ incoming: [], outgoing: [] });
    const r = await db.execute({
      sql:  "SELECT * FROM swap_requests WHERE status = 'PENDING' AND (requester_alias = ? OR target_alias = ?) ORDER BY requested_at DESC",
      args: [alias, alias],
    });
    const shape = row => ({
      id:                 row.id,
      date:               row.date,
      date_label:         fmtSwapDate(row.date),
      requester_alias:    row.requester_alias,
      requester_stock_id: row.requester_stock_id,
      requester_label:    STOCK_CATEGORIES.find(c => c.id === row.requester_stock_id)?.label || row.requester_stock_id,
      target_alias:       row.target_alias,
    });
    res.json({
      incoming: r.rows.filter(row => row.target_alias === alias).map(shape),
      outgoing: r.rows.filter(row => row.requester_alias === alias).map(shape),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST accept a swap request — only the target may accept
app.post('/api/swap-requests/:id/accept', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const row = (await db.execute({ sql: "SELECT * FROM swap_requests WHERE id = ? AND status = 'PENDING'", args: [Number(req.params.id)] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Request not found' });
    if (row.target_alias !== alias) return res.status(403).json({ error: 'Only the recipient can accept this request' });

    const { today } = todayTomorrowIST();
    if (row.date < today) {
      await db.execute({ sql: "UPDATE swap_requests SET status = 'CANCELLED', resolved_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
      return res.status(400).json({ error: 'This swap request has expired.' });
    }

    const stillValid = await db.execute({
      sql: "SELECT 1 FROM assignment WHERE date=? AND stock_id=? AND source='AUTO-ASSIGN' AND emp_alias=?",
      args: [row.date, row.requester_stock_id, row.requester_alias],
    });
    if (!stillValid.rows.length) {
      await db.execute({ sql: "UPDATE swap_requests SET status = 'CANCELLED', resolved_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
      return res.status(400).json({ error: 'This assignment has changed — the swap is no longer valid.' });
    }

    const cd1 = await findGiveUpCooldownBlocker(row.requester_alias, row.requester_stock_id);
    if (cd1) return res.status(400).json({ error: cd1 });

    const err1 = await findSwapBlocker(row.date, row.target_alias, '', row.requester_stock_id, row.requester_alias);
    if (err1) return res.status(400).json({ error: err1 });

    await db.execute({
      sql:  'UPDATE assignment SET emp_alias = ? WHERE date = ? AND stock_id = ? AND emp_alias = ?',
      args: [row.target_alias, row.date, row.requester_stock_id, row.requester_alias],
    });

    await db.execute({ sql: "UPDATE swap_requests SET status = 'ACCEPTED', resolved_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
    // Any other still-pending request offering this same now-reassigned slot is stale.
    await db.execute({
      sql: `UPDATE swap_requests SET status = 'CANCELLED', resolved_at = datetime('now','localtime')
            WHERE status = 'PENDING' AND id != ? AND date = ? AND requester_alias = ? AND requester_stock_id = ?`,
      args: [row.id, row.date, row.requester_alias, row.requester_stock_id],
    });

    res.json({ ok: true });

    const requesterLabel = STOCK_CATEGORIES.find(c => c.id === row.requester_stock_id)?.label || row.requester_stock_id;
    pushToAlias(row.requester_alias, {
      title: 'Swap Accepted ✓',
      body:  `${row.target_alias} accepted — they're now on ${requesterLabel} (${fmtSwapDate(row.date)})`,
      url:   '/dashboard.html',
      tag:   `swap-accepted-${row.id}`,
      type:  'swap-accepted',
    }).catch(() => {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST decline a swap request — only the target may decline
app.post('/api/swap-requests/:id/decline', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const row = (await db.execute({ sql: "SELECT * FROM swap_requests WHERE id = ? AND status = 'PENDING'", args: [Number(req.params.id)] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Request not found' });
    if (row.target_alias !== alias) return res.status(403).json({ error: 'Only the recipient can decline this request' });

    await db.execute({ sql: "UPDATE swap_requests SET status = 'DECLINED', resolved_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
    res.json({ ok: true });

    pushToAlias(row.requester_alias, {
      title: 'Swap Declined',
      body:  `${row.target_alias} declined your swap request for ${fmtSwapDate(row.date)} — tap to offer it to someone else`,
      url:   `/dashboard.html?reoffer_stock=${row.requester_stock_id}&reoffer_date=${row.date}`,
      tag:   `swap-declined-${row.id}`,
      type:  'swap-declined',
    }).catch(() => {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE cancel your own outgoing swap request
app.delete('/api/swap-requests/:id', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const row = (await db.execute({ sql: "SELECT * FROM swap_requests WHERE id = ? AND status = 'PENDING'", args: [Number(req.params.id)] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Request not found' });
    if (row.requester_alias !== alias) return res.status(403).json({ error: 'Only the requester can cancel this request' });
    await db.execute({ sql: "UPDATE swap_requests SET status = 'CANCELLED', resolved_at = datetime('now','localtime') WHERE id = ?", args: [row.id] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/swap-requests/history — every swap request ever made, any status
// (unlike /api/swap-requests above, which is PENDING-only and scoped to the
// caller). OWNER only. Mirrors GET /api/leave-reassignments.
app.get('/api/swap-requests/history', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute('SELECT * FROM swap_requests ORDER BY requested_at DESC, id DESC LIMIT 200');
    res.json(r.rows.map(row => ({
      ...row,
      date_label: fmtSwapDate(row.date),
      requester_label: STOCK_CATEGORIES.find(c => c.id === row.requester_stock_id)?.label || row.requester_stock_id,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/stocks-last-done — for every stock, the most recent actual entry
// date and who did it (everyone who did it that day, not just the current
// user — unlike /api/my-last-done above). Powers the "Last Done" tab
// alongside Today/Tomorrow on the mobile dashboard. No role gate — same
// visibility as the Today/Tomorrow assignment lists.
app.get('/api/stocks-last-done', async (_req, res) => {
  try {
    const cats = STOCK_CATEGORIES.filter(cat => !STOCK_META[cat.id]?.skip && !INACTIVE_STOCKS.has(cat.id));
    const results = await Promise.all(cats.map(async cat => {
      try {
        const r = await db.execute(
          `SELECT stock, date FROM stock_${cat.id} WHERE date = (SELECT MAX(date) FROM stock_${cat.id}) ORDER BY id`
        );
        if (!r.rows.length) return { stock_id: cat.id, label: cat.label, last_date: null, staff: [] };
        return {
          stock_id: cat.id,
          label: cat.label,
          last_date: r.rows[0].date,
          staff: r.rows.map(row => row.stock).filter(Boolean),
        };
      } catch (_) {
        return { stock_id: cat.id, label: cat.label, last_date: null, staff: [] };
      }
    }));
    // Morning Cleaning first, then by stock timing (earliest first; 'any' last)
    const timeKey = r => {
      if (r.stock_id === 'morning_cleaning') return -1;
      const t = (STOCK_META[r.stock_id]?.timing || [])[0];
      return /^\d{4}$/.test(t || '') ? Number(t) : 9999;
    };
    results.sort((a, b) => (timeKey(a) - timeKey(b)) || a.label.localeCompare(b.label));
    res.json(results);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/stock-next/:id — "who's likely next" peek on the dashboard: the staff
// assigned to this stock, longest since they last did it first (never done = top).
// A simple guide only — the real auto-assign also weighs leave, conflicts, workload.
// Read-only; same visibility as /api/stocks-last-done.
app.get('/api/stock-next/:id', requireAuth, async (req, res) => {
  const cat = STOCK_CATEGORIES.find(c => c.id === req.params.id); // whitelist → safe table name
  if (!cat) return res.status(404).json({ error: 'Unknown stock' });
  try {
    // only staff who still exist and are active (stock_assignments can keep rows for disabled / removed staff)
    const a = await db.execute({
      sql: `SELECT sa.emp_alias FROM stock_assignments sa
            WHERE sa.stock_id = ? AND sa.emp_alias IN (SELECT COALESCE(alias_name, name) FROM employees WHERE COALESCE(is_active,1) = 1)`,
      args: [cat.id],
    });
    const last = {};
    try {
      const r = await db.execute(`SELECT stock AS alias, MAX(date) AS last FROM stock_${cat.id} GROUP BY stock`);
      r.rows.forEach(row => { if (row.alias) last[row.alias] = row.last; });
    } catch (_) { /* no rows table yet → everyone "never" */ }
    const list = a.rows.map(r => ({ alias: r.emp_alias, last_date: last[r.emp_alias] || null }))
      .sort((x, y) => (!x.last_date && !y.last_date) ? x.alias.localeCompare(y.alias)
        : !x.last_date ? -1 : !y.last_date ? 1 : x.last_date < y.last_date ? -1 : x.last_date > y.last_date ? 1 : x.alias.localeCompare(y.alias));
    res.json({ stock_id: cat.id, label: cat.label, list });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Claim a stock for today ─────────────────────────────────────────────────
// Staff can claim ONE stock per day: an open slot, or a teammate's stock (that
// teammate is freed and notified). Instant, counts as a normal AUTO-ASSIGN
// assignment (Mark Done, reminders, rotation). Same eligibility checks as a
// swap (findSwapBlocker: leave, gents-only, same-time, conflicts, city).
function claimableToday(stockId, today) {
  const meta = STOCK_META[stockId];
  return !!meta && !meta.skip && !INACTIVE_STOCKS.has(stockId) && !dayRestrictionError(stockId, today);
}

// GET /api/claim-options — today's claimable stocks with who's on them (+ done ticks) and my claim, if any
app.get('/api/claim-options', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const { today } = todayTomorrowIST();
    const [mine, asg, done] = await Promise.all([
      db.execute({ sql: 'SELECT stock_id, from_alias FROM stock_claims WHERE date = ? AND alias = ?', args: [today, alias] }),
      db.execute({ sql: "SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN' ORDER BY id", args: [today] }),
      db.execute({ sql: 'SELECT stock_id, alias FROM done_marks WHERE date = ?', args: [today] }),
    ]);
    const doneSet = new Set(done.rows.map(r => r.stock_id + '|' + r.alias));
    const byStock = {};
    asg.rows.forEach(r => { (byStock[r.stock_id] = byStock[r.stock_id] || []).push(r.emp_alias); });
    const stocks = STOCK_CATEGORIES.filter(c => claimableToday(c.id, today)).map(c => {
      const who = byStock[c.id] || [];
      return { stock_id: c.id, label: c.label, slots: ENTRY_COUNTS[c.id] || 1, mine: who.includes(alias),
        assignees: who.map(a => ({ alias: a, done: doneSet.has(c.id + '|' + a) })) };
    });
    const m = mine.rows[0];
    const closed = await hasAnyStockEntryToday(today); // Stock Entry submitted → no more claims today
    res.json({ date: today, me: alias, closed, claimed: m ? { stock_id: m.stock_id, from_alias: m.from_alias,
      label: STOCK_CATEGORIES.find(c => c.id === m.stock_id)?.label || m.stock_id } : null, stocks });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/claim  { stock_id, from_alias? } — from_alias empty = take an open slot
app.post('/api/claim', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Not applicable for this account' });
    const { today } = todayTomorrowIST();
    const stockId = String(req.body.stock_id || '');
    const from = String(req.body.from_alias || '');
    if (!VALID_IDS.has(stockId) || !claimableToday(stockId, today)) return res.status(400).json({ error: 'This stock cannot be claimed today.' });
    const label = STOCK_CATEGORIES.find(c => c.id === stockId)?.label || stockId;
    if (await hasAnyStockEntryToday(today)) return res.status(400).json({ error: "Today's stock entry is submitted — claims are closed for today." });

    const already = await db.execute({ sql: 'SELECT stock_id FROM stock_claims WHERE date = ? AND alias = ?', args: [today, alias] });
    if (already.rows.length) {
      const l = STOCK_CATEGORIES.find(c => c.id === already.rows[0].stock_id)?.label || already.rows[0].stock_id;
      return res.status(400).json({ error: `You already claimed ${l} today — only one claim per day.` });
    }
    const cur = (await db.execute({ sql: "SELECT emp_alias FROM assignment WHERE date = ? AND stock_id = ? AND source = 'AUTO-ASSIGN'", args: [today, stockId] })).rows.map(r => r.emp_alias);
    if (cur.includes(alias)) return res.status(400).json({ error: `You are already on ${label} today.` });
    if (from) {
      if (from === alias || !cur.includes(from)) return res.status(400).json({ error: `${from} is not on ${label} today.` });
      const d = await db.execute({ sql: 'SELECT 1 FROM done_marks WHERE date = ? AND stock_id = ? AND alias = ?', args: [today, stockId, from] });
      if (d.rows.length) return res.status(400).json({ error: `${from} already marked ${label} done — it can't be taken.` });
    } else if (cur.length >= (ENTRY_COUNTS[stockId] || 1)) {
      return res.status(400).json({ error: `${label} is full — pick whose place to take.` });
    }
    const blocker = await findSwapBlocker(today, alias, '', stockId, from);
    if (blocker) return res.status(400).json({ error: blocker });

    // claim row first — its UNIQUE(date, alias) makes "one per day" safe against double taps
    try {
      await db.execute({ sql: 'INSERT INTO stock_claims (date, alias, stock_id, from_alias) VALUES (?, ?, ?, ?)', args: [today, alias, stockId, from] });
    } catch (_) { return res.status(400).json({ error: 'You already claimed a stock today — only one claim per day.' }); }
    try {
      if (from) {
        const u = await db.execute({
          sql: "UPDATE assignment SET emp_alias = ?, entry_by = 'CLAIM' WHERE date = ? AND stock_id = ? AND emp_alias = ? AND source = 'AUTO-ASSIGN'",
          args: [alias, today, stockId, from],
        });
        if (!u.rowsAffected) throw new Error(`${label} just changed — try again.`);
      } else {
        await db.execute({
          sql: "INSERT INTO assignment (date, stock_id, emp_alias, source, entry_by) VALUES (?, ?, ?, 'AUTO-ASSIGN', 'CLAIM')",
          args: [today, stockId, alias],
        });
      }
    } catch (e) {
      await db.execute({ sql: 'DELETE FROM stock_claims WHERE date = ? AND alias = ?', args: [today, alias] }).catch(() => {});
      return res.status(400).json({ error: e.message || 'Could not claim — try again.' });
    }
    res.json({ ok: true, label, from_alias: from });

    if (from) {
      // the freed teammate: their pending swap offers + reminders for this stock are stale now
      db.execute({
        sql: `UPDATE swap_requests SET status = 'CANCELLED', resolved_at = datetime('now','localtime')
              WHERE status = 'PENDING' AND date = ? AND requester_alias = ? AND requester_stock_id = ?`,
        args: [today, from, stockId],
      }).catch(() => {});
      cancelPendingStockReminders(today, stockId, from);
      pushToAlias(from, { title: 'Stock taken over ✋', body: `${alias} claimed ${label} from you for today — you're free from it.`, url: '/dashboard.html', tag: `claim-${stockId}-${today}`, type: 'claim-taken' }).catch(() => {});
    }
    getOwnerAliases().then(owners => owners.filter(o => o !== alias).forEach(o => pushToAlias(o, {
      title: 'Stock claimed ✋', body: `${alias} claimed ${label}${from ? ' from ' + from : ' (open slot)'} for today`, url: '/dashboard.html', tag: `claim-own-${stockId}-${today}`,
    }).catch(() => {}))).catch(() => {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/my-prefs — the dashboard reports this phone's companion + theme (on open / change)
const PREF_COMPANIONS = new Set(['off', 'butterfly', 'kite', 'koi', 'firefly', 'airplane', 'jellyfish', 'hummingbird', 'star']);
app.post('/api/my-prefs', requireAuth, async (req, res) => {
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.json({ ok: false });
    const companion = PREF_COMPANIONS.has(req.body.companion) ? req.body.companion : null;
    const theme = req.body.theme === 'dark' || req.body.theme === 'light' ? req.body.theme : null;
    const device = req.body.device === 'app' ? 'app' : 'browser';
    await db.execute({
      sql: `INSERT INTO device_prefs (alias, companion, theme, device, updated_at) VALUES (?, ?, ?, ?, datetime('now','localtime'))
            ON CONFLICT(alias) DO UPDATE SET companion = COALESCE(excluded.companion, companion), theme = COALESCE(excluded.theme, theme),
              device = excluded.device, updated_at = excluded.updated_at`,
      args: [alias, companion, theme, device],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/prefs — OWNER: every active staff member with their companion + theme (blank = not opened since this was added)
app.get('/api/admin/prefs', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute(`
      SELECT COALESCE(e.alias_name, e.name) AS alias, p.companion, p.theme, p.device, p.updated_at
      FROM employees e LEFT JOIN device_prefs p ON p.alias = COALESCE(e.alias_name, e.name)
      WHERE COALESCE(e.is_active, 1) = 1
      ORDER BY p.updated_at IS NULL, COALESCE(e.alias_name, e.name)`);
    res.json(r.rows.map(x => ({ alias: x.alias, companion: x.companion, theme: x.theme, device: x.device, updated_at: x.updated_at })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET upcoming leave for the WHOLE team (today onward, next 14 days) — so
// any logged-in employee (not just the owner) can see who else is off
// before booking their own leave. No role gate: this is meant for staff.
app.get('/api/team-leaves', async (req, res) => {
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const endDateStr = (() => {
      const d = new Date(todayIST + 'T12:00:00');
      d.setDate(d.getDate() + 14);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    })();
    const r = await db.execute({
      sql:  "SELECT date, emp_alias, COALESCE(leave_type,'FULL') AS leave_type FROM leaves WHERE date >= ? AND date <= ? ORDER BY date ASC, emp_alias ASC",
      args: [todayIST, endDateStr],
    });
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/feedback — free-text note from any logged-in employee straight to
// the developer's inbox. No role gate: this exists specifically so staff have a
// direct channel to be heard.
app.post('/api/feedback', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message) return res.status(400).json({ error: 'Message is required' });
  if (message.length > 2000) return res.status(400).json({ error: 'Message is too long (max 2000 characters)' });
  const alias = req.session?.name;
  if (!alias) return res.status(401).json({ error: 'Not authenticated' });
  try {
    await db.execute({
      sql:  'INSERT INTO feedback (emp_alias, message) VALUES (?, ?)',
      args: [alias, message],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Tag reports (Availability Checking page) — public, no login ──────────────
// The browser parses the Tagging Excel and posts just the report rows; the
// file itself is not kept.

app.get('/api/tag-reports', async (req, res) => {
  try {
    const r = await db.execute('SELECT id, file_name, uploaded_at, uploaded_by, item_count, total_wt FROM tag_reports ORDER BY id DESC');
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/tag-reports/:id', async (req, res) => {
  try {
    const r = await db.execute({ sql: 'SELECT * FROM tag_reports WHERE id = ?', args: [Number(req.params.id)] });
    if (!r.rows.length) return res.status(404).json({ error: 'Report not found' });
    const row = r.rows[0];
    res.json({ ...row, items: JSON.parse(row.items) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/tag-reports', express.json({ limit: '10mb' }), async (req, res) => {
  const fileName = String(req.body?.file_name || '').trim().slice(0, 200);
  const items = req.body?.items;
  if (!fileName) return res.status(400).json({ error: 'File name is required' });
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'No items in this file' });
  if (!items.every(it => Array.isArray(it) && it.length === 7)) return res.status(400).json({ error: 'Invalid report rows' });
  items.forEach((it, i) => { items[i] = it.map(fixSpelling); items[i][2] = fixProduct(items[i][2]); });
  const totalWt = items.reduce((s, it) => s + (Number(it[4]) || 0), 0);
  try {
    const r = await db.execute({
      sql:  'INSERT INTO tag_reports (file_name, uploaded_at, uploaded_by, item_count, total_wt, items) VALUES (?, ?, ?, ?, ?, ?)',
      args: [fileName, new Date().toISOString(), req.session.name || '', items.length, totalWt, JSON.stringify(items)],
    });
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/tag-reports/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM tag_reports WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Tagging names typed wrong in the billing software, corrected on every upload ("KUSBHOO" → "KUSHBOO")
// To fix another typo: add it to SQL_SPELL_FIXES (wrong, right) — uploads and saved data both follow.
const SQL_SPELL_FIXES = [['KUSBHOO', 'KUSHBOO'], ['PATTTAI', 'PATTAI'], ['SIGLE ', 'SINGLE '], ['LOTTUS', 'LOTUS'], ['NECKLASE', 'NECKLACE'], ['- ', '-'], [' -', '-']];
const SPELL_FIXES = [[/KUSBHOO/gi, 'KUSHBOO'], [/PATTTAI/gi, 'PATTAI'], [/\bSIGLE\b/gi, 'SINGLE'], [/LOTTUS/gi, 'LOTUS'], [/NECKLASE/gi, 'NECKLACE']];
function fixSpelling(v) {
  return typeof v === 'string' ? SPELL_FIXES.reduce((s, [re, to]) => s.replace(re, to), v) : v;
}
// Product names also lose stray spaces around the dash ("SINGLE PATTAI- PLAIN" → "SINGLE PATTAI-PLAIN")
function fixProduct(v) {
  return typeof v === 'string' ? fixSpelling(v).replace(/\s*-\s*/g, '-') : v;
}
// Product Size: drop the "IN" (inch) after the number and write fractions as decimals,
// so "16 IN" = "16" and "6 1/2" = "6.5" (owner, 2026-11-19). Other sizes unchanged.
function fixSize(v) {
  if (typeof v !== 'string') return v;
  let s = v.trim().replace(/\s*(?:IN|INCH|INCHES|")\.?$/i, '').trim();
  const f = /^(\d+)\s+(\d+)\/(\d+)$/.exec(s);
  if (f && +f[3]) s = String(Math.round((+f[1] + f[2] / f[3]) * 1000) / 1000);
  return s;
}
// One saved stock item [tag, product, print, qty, wt, sold, soldOn, tagDate, supplier, size]: spelling, product, size cleaned
function fixRestockItem(it) { const o = it.map(fixSpelling); o[1] = fixProduct(o[1]); if (o.length > 9) o[9] = fixSize(o[9]); return o; }

// ─── Restocking page — public, no login ──────────────────────────────────────
// The browser parses the Tagging Excel; the server keeps the latest rows per
// product group plus the weight-range targets per product.

// Validates { group_name, product, min_wt, max_wt, qty, counter?, size? } → clean args or an error string.
// args = [group, product, min, max, qty, counter, size]; counter/size are null when not sent
// (the Setup page doesn't send them — an update then keeps what is saved).
function parseRestockTarget(b) {
  const group = String(b?.group_name || '').trim().slice(0, 200);
  const product = String(b?.product || '').trim().slice(0, 300);
  const min = Number(b?.min_wt), max = Number(b?.max_wt), qty = Number(b?.qty);
  if (!group || !product) return { error: 'Group and product are required' };
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max <= 0) return { error: 'Enter valid weights' };
  if (min > max) return { error: '"From" weight must not be more than "To" weight' };
  if (!Number.isInteger(qty) || qty < 1 || qty > 999) return { error: 'Qty must be a whole number from 1 to 999' };
  const counter = b?.counter == null ? null : String(b.counter).trim().toUpperCase().slice(0, 50) || null;
  const size = b?.size == null ? null : fixSize(String(b.size)).slice(0, 50);
  return { args: [group, product, Math.round(min * 1000) / 1000, Math.round(max * 1000) / 1000, qty, counter, size] };
}
// INSERT for a parsed target: a missing counter/size is saved as KOLUSU / no size
const restockInsert = p => ({
  sql:  'INSERT INTO restock_targets (group_name, product, min_wt, max_wt, qty, counter, size) VALUES (?, ?, ?, ?, ?, ?, ?)',
  args: [...p.args.slice(0, 5), p.args[5] || 'KOLUSU', p.args[6] || ''],
});

async function loadRestock() {
  const [s, t, k, m, st] = await Promise.all([
    db.execute('SELECT counter, group_name, file_name, uploaded_at, uploaded_by, items FROM restock_stock'),
    db.execute('SELECT id, group_name, product, min_wt, max_wt, qty, counter, size FROM restock_targets ORDER BY product, size, min_wt'),
    db.execute('SELECT product FROM restock_skipped'),
    db.execute('SELECT alias, main FROM restock_supplier_merge'),
    db.execute('SELECT counter, product, status, tags, set_at, arrived_at, until_at FROM restock_status'),
  ]);
  const ls = await db.execute('SELECT counter, product, supplier FROM restock_last_supplier');
  const nt = await db.execute('SELECT counter, product, note, updated_at, updated_by FROM restock_notes');
  const df = await db.execute('SELECT counter, group_name, prev_at, at, data FROM restock_import_diff');
  return {
    groups: s.rows.map(r => ({ counter: r.counter, group_name: r.group_name, file_name: r.file_name, uploaded_at: r.uploaded_at, uploaded_by: r.uploaded_by, items: JSON.parse(r.items) })),
    targets: t.rows,
    skipped: k.rows.map(r => r.product),
    supplierMerge: Object.fromEntries(m.rows.map(r => [r.alias, r.main])),
    statuses: st.rows.map(r => ({ counter: r.counter, product: r.product, status: r.status, tags: JSON.parse(r.tags || '[]'), set_at: r.set_at, arrived_at: r.arrived_at, until_at: r.until_at || null })),
    lastSuppliers: ls.rows.map(r => ({ counter: r.counter, product: r.product, supplier: r.supplier })),
    notes: nt.rows.map(r => ({ counter: r.counter, product: r.product, note: r.note, updated_at: r.updated_at, updated_by: r.updated_by })),
    importDiffs: df.rows.map(r => ({ counter: r.counter, group_name: r.group_name, prev_at: r.prev_at, at: r.at, data: JSON.parse(r.data || '{}') })),
  };
}
// Product note. body: { counter, product, note } — an empty note removes it
app.post('/api/restock/note', async (req, res) => {
  const counter = String(req.body?.counter || '').trim().slice(0, 50);
  const product = String(req.body?.product || '').trim().slice(0, 300);
  const note = String(req.body?.note || '').trim().slice(0, 500);
  if (!counter || !product) return res.status(400).json({ error: 'Counter and product are required' });
  const at = new Date().toISOString(), by = req.session?.name || '';
  try {
    if (note) await db.execute({ sql: 'INSERT OR REPLACE INTO restock_notes (counter, product, note, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)', args: [counter, product, note, at, by] });
    else await db.execute({ sql: 'DELETE FROM restock_notes WHERE counter = ? AND product = ?', args: [counter, product] });
    res.json({ ok: true, updated_at: at, updated_by: by });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// ~1 MB of JSON (every tag of every group) → sent gzipped when the browser accepts it (~10× smaller)
app.get('/api/restock', async (req, res) => {
  try {
    const body = JSON.stringify(await loadRestock());
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Vary', 'Accept-Encoding');
    if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return res.send(body);
    require('zlib').gzip(body, (err, buf) => {
      if (err) return res.send(body);
      res.set('Content-Encoding', 'gzip');
      res.send(buf);
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Owner home page card: per counter pieces to order, ranges ordered / arrived this week, unfixed, dead stock.
// Worked out with the same restock-core.js the page uses (run here in a sandbox), so the numbers match.
let restockCore = null;
function getRestockCore() {
  if (!restockCore) {
    const ctx = { window: {} };
    require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname, 'restock-core.js'), 'utf8'), ctx);
    restockCore = ctx.window.RestockCore;
  }
  return restockCore;
}
app.get('/api/restock/summary', async (req, res) => {
  if (req.session?.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    res.json({ counters: getRestockCore().summary(await loadRestock(), Date.now()) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Ask AI on the Restocking page (restock-ai.js) — same numbers as the page, worked out by restock-core.js
require('./restock-ai').registerRestockAi({ app, loadRestock, getCore: getRestockCore });

// Saved filter presets (shared by everyone using the page). data = the page's filters, sort and counter.
app.get('/api/restock/presets', async (req, res) => {
  try {
    const r = await db.execute('SELECT id, name, data FROM restock_presets ORDER BY name COLLATE NOCASE');
    res.json(r.rows.map(x => ({ id: x.id, name: x.name, data: JSON.parse(x.data || '{}') })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/restock/presets', async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const data = req.body?.data && typeof req.body.data === 'object' ? JSON.stringify(req.body.data) : '';
  if (!name) return res.status(400).json({ error: 'Give the view a name' });
  if (!data || data.length > 200000) return res.status(400).json({ error: 'Nothing to save' });
  try {
    // Same name → replaced
    await db.execute({ sql: 'DELETE FROM restock_presets WHERE name = ? COLLATE NOCASE', args: [name] });
    const r = await db.execute({ sql: 'INSERT INTO restock_presets (name, data, created_by, created_at) VALUES (?, ?, ?, ?)',
                                 args: [name, data, req.session?.name || '', new Date().toISOString()] });
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/restock/presets/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM restock_presets WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Merge suppliers into one name. body: { main, aliases: [name] }
// Kept flat (alias → final name): anything already merged into an alias moves to `main` too.
app.post('/api/restock/supplier-merge', async (req, res) => {
  const main = String(req.body?.main || '').trim().slice(0, 200);
  const aliases = Array.isArray(req.body?.aliases)
    ? [...new Set(req.body.aliases.map(a => String(a || '').trim().slice(0, 200)))].filter(a => a && a !== main) : [];
  if (!main) return res.status(400).json({ error: 'Choose the supplier name to keep' });
  if (!aliases.length || aliases.length > 200) return res.status(400).json({ error: 'Choose the suppliers to merge into it' });
  try {
    await db.batch([
      // `main` itself must not stay merged into something else
      { sql: 'DELETE FROM restock_supplier_merge WHERE alias = ?', args: [main] },
      ...aliases.map(a => ({ sql: 'UPDATE restock_supplier_merge SET main = ? WHERE main = ?', args: [main, a] })),
      ...aliases.map(a => ({ sql: 'INSERT OR REPLACE INTO restock_supplier_merge (alias, main) VALUES (?, ?)', args: [a, main] })),
    ], 'write');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Undo one merge (the alias becomes its own supplier again)
app.delete('/api/restock/supplier-merge', async (req, res) => {
  const alias = String(req.query.alias || '').trim();
  if (!alias) return res.status(400).json({ error: 'Supplier is required' });
  try {
    await db.execute({ sql: 'DELETE FROM restock_supplier_merge WHERE alias = ?', args: [alias] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Order status. body: { counter, status: 'ORDERED' | 'NOT_REQUIRED', items: [{ product, tags: [tagNo] }] }
// `product` is the product name (no target range yet) or a range key: product + \u001F + size + \u001F + from + \u001F + to.
// ARRIVED here = ticked "Obtained" by hand on the Restocking page (arrived_at = now)
const RESTOCK_STATUSES = ['ORDERED', 'NOT_REQUIRED', 'ARRIVED'];
app.post('/api/restock/status', async (req, res) => {
  const counter = String(req.body?.counter || '').trim().slice(0, 50);
  const status = String(req.body?.status || '').trim().toUpperCase();
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!counter) return res.status(400).json({ error: 'Counter is required' });
  if (!RESTOCK_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
  if (!items.length || items.length > 2000) return res.status(400).json({ error: 'Choose the products' });
  // Not required only: until = '' (next import) | 'NEVER' | 'YYYY-MM-DD'
  const u = String(req.body?.until || '').trim().toUpperCase();
  const until = status !== 'NOT_REQUIRED' ? null : u === 'NEVER' ? 'NEVER' : /^\d{4}-\d{2}-\d{2}$/.test(u) ? u : null;
  const at = new Date().toISOString(), by = req.session?.name || '';
  try {
    await db.batch(items.map(it => ({
      sql:  'INSERT OR REPLACE INTO restock_status (counter, product, status, tags, set_at, set_by, until_at, arrived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      args: [counter, String(it?.product || '').trim().slice(0, 400), status,
             JSON.stringify(Array.isArray(it?.tags) ? it.tags.map(String).slice(0, 5000) : []), at, by, until, status === 'ARRIVED' ? at : null],
    })).filter(q => q.args[1]), 'write');
    res.json({ ok: true, set_at: at, until_at: until });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// New stock came in for these Ordered products → ARRIVED (kept so the page can list them). body: { counter, products: [name] }
app.post('/api/restock/status/arrived', async (req, res) => {
  const counter = String(req.body?.counter || '').trim();
  const products = Array.isArray(req.body?.products) ? req.body.products.map(p => String(p || '').trim()).filter(Boolean) : [];
  if (!counter || !products.length) return res.status(400).json({ error: 'Counter and products are required' });
  const at = new Date().toISOString();
  try {
    await db.batch(products.map(p => ({ sql: `UPDATE restock_status SET status = 'ARRIVED', arrived_at = ? WHERE counter = ? AND product = ? AND status = 'ORDERED'`, args: [at, counter, p] })), 'write');
    res.json({ ok: true, arrived_at: at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// A status saved on the whole product → one copy per target range (dates kept; a range's own status wins), product row removed.
// body: { items: [{ counter, product, keys: [range key] }] }
app.post('/api/restock/status/split', async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 2000) : [];
  const stmts = [];
  items.forEach(it => {
    const counter = String(it?.counter || '').trim(), product = String(it?.product || '').trim();
    const keys = (Array.isArray(it?.keys) ? it.keys : []).map(k => String(k || '').trim().slice(0, 400)).filter(k => k.startsWith(product + '\u001F'));
    if (!counter || !product || !keys.length) return;
    keys.forEach(k => stmts.push({
      sql:  'INSERT OR IGNORE INTO restock_status (counter, product, status, tags, set_at, set_by, arrived_at, until_at) SELECT counter, ?, status, tags, set_at, set_by, arrived_at, until_at FROM restock_status WHERE counter = ? AND product = ?',
      args: [k, counter, product],
    }));
    stmts.push({ sql: 'DELETE FROM restock_status WHERE counter = ? AND product = ?', args: [counter, product] });
  });
  if (!stmts.length) return res.status(400).json({ error: 'Nothing to split' });
  try {
    await db.batch(stmts, 'write');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Clear the status. body: { counter, products: [name] }
app.delete('/api/restock/status', async (req, res) => {
  const counter = String(req.body?.counter || '').trim();
  const products = Array.isArray(req.body?.products) ? req.body.products.map(p => String(p || '').trim()).filter(Boolean) : [];
  if (!counter || !products.length) return res.status(400).json({ error: 'Counter and products are required' });
  try {
    await db.batch(products.map(p => ({ sql: 'DELETE FROM restock_status WHERE counter = ? AND product = ?', args: [counter, p] })), 'write');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Mark / unmark an unfixed product as "Not needed". body: { product }
app.post('/api/restock/skip', async (req, res) => {
  const product = String(req.body?.product || '').trim().slice(0, 300);
  if (!product) return res.status(400).json({ error: 'Product is required' });
  try {
    await db.execute({
      sql:  'INSERT OR REPLACE INTO restock_skipped (product, skipped_at, skipped_by) VALUES (?, ?, ?)',
      args: [product, new Date().toISOString(), req.session.name || ''],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/restock/skip', async (req, res) => {
  const product = String(req.query.product || '').trim();
  if (!product) return res.status(400).json({ error: 'Product is required' });
  try {
    await db.execute({ sql: 'DELETE FROM restock_skipped WHERE product = ?', args: [product] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// body: { file_name, counters: { [counter]: { [groupName]: items[] } } }
app.post('/api/restock/upload', express.json({ limit: '20mb' }), async (req, res) => {
  const fileName = String(req.body?.file_name || '').trim().slice(0, 200);
  const counters = req.body?.counters;
  if (!fileName) return res.status(400).json({ error: 'File name is required' });
  const rows = [];
  if (counters && typeof counters === 'object') {
    for (const [c, groups] of Object.entries(counters)) {
      if (!groups || typeof groups !== 'object') return res.status(400).json({ error: 'Invalid rows' });
      for (const [g, items] of Object.entries(groups)) {
        if (!Array.isArray(items) || !items.every(it => Array.isArray(it) && it.length === 10)) return res.status(400).json({ error: 'Invalid rows' });
        rows.push([String(c).trim().toUpperCase().slice(0, 50), fixSpelling(String(g).slice(0, 200)), items.map(fixRestockItem)]);
      }
    }
  }
  if (!rows.length) return res.status(400).json({ error: 'No items in this file' });
  const now = new Date().toISOString();
  try {
    const diffs = await importDiffs(rows, now);
    await db.batch(rows.map(([c, g, items]) => ({
      sql:  `INSERT INTO restock_stock (counter, group_name, file_name, uploaded_at, uploaded_by, items) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(counter, group_name) DO UPDATE SET file_name = excluded.file_name, uploaded_at = excluded.uploaded_at,
               uploaded_by = excluded.uploaded_by, items = excluded.items`,
      args: [c, g, fileName, now, req.session.name || '', JSON.stringify(items)],
    })), 'write');
    await rememberSuppliers(rows, now);
    if (diffs.length) await db.batch(diffs, 'write');
    res.json({ ok: true, groups: rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Compare each uploaded group with what is saved now, by tag number ([0]; [3]=qty, [4]=weight, [5]=sold, [6]=sold on):
// sold = was in stock before, now sold or gone; new = not there before (still in stock, or sold after the last import).
// → upsert statements for restock_import_diff. A re-upload with no change keeps the earlier diff.
async function importDiffs(rows, now) {
  const dmy = v => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(v || '')); return m ? new Date(+m[3], +m[2] - 1, +m[1]).getTime() : null; };
  const out = [];
  for (const [c, g, items] of rows) {
    const old = await db.execute({ sql: 'SELECT uploaded_at, items FROM restock_stock WHERE counter = ? AND group_name = ?', args: [c, g] });
    if (!old.rows.length) continue;
    const prevAt = old.rows[0].uploaded_at, prevDay = new Date(prevAt);
    prevDay.setHours(0, 0, 0, 0);
    const before = new Map();
    for (const it of JSON.parse(old.rows[0].items)) before.set(String(it[0]), it);
    const data = {};
    const add = (p, i, it) => { const d = data[p] || (data[p] = [0, 0, 0, 0]); d[i] += Number(it[3]) || 1; d[i + 1] += Number(it[4]) || 0; };
    const seen = new Set();
    for (const it of items) {
      const tag = String(it[0]), was = before.get(tag);
      seen.add(tag);
      if (was) { if (!was[5] && it[5]) add(it[1], 0, it); }
      else if (!it[5]) add(it[1], 2, it);
      else { const so = dmy(it[6]); if (so != null && so >= prevDay.getTime()) { add(it[1], 2, it); add(it[1], 0, it); } }
    }
    for (const [tag, was] of before) if (!was[5] && !seen.has(tag)) add(was[1], 0, was);
    if (!Object.keys(data).length) continue;
    for (const d of Object.values(data)) { d[1] = Math.round(d[1] * 1000) / 1000; d[3] = Math.round(d[3] * 1000) / 1000; }
    out.push({
      sql:  `INSERT INTO restock_import_diff (counter, group_name, prev_at, at, data) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(counter, group_name) DO UPDATE SET prev_at = excluded.prev_at, at = excluded.at, data = excluded.data`,
      args: [c, g, prevAt, now, JSON.stringify(data)],
    });
  }
  return out;
}

// rows: [[counter, group, items]] (items as in restock-core.js: [1]=product, [7]=tag date dd/mm/yyyy, [8]=supplier)
// → save each product's most recently tagged supplier, unless a newer one is already saved.
async function rememberSuppliers(rows, now) {
  const best = new Map();
  for (const [c, , items] of rows) {
    for (const it of items) {
      const product = it[1], sup = String(it[8] || '').trim();
      if (!product || !sup) continue;
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(it[7] || ''));
      const ms = m ? new Date(+m[3], +m[2] - 1, +m[1]).getTime() : -1;
      const k = c + '\u001F' + product, cur = best.get(k);
      if (!cur || ms >= cur.ms) best.set(k, { c, product, sup, ms });
    }
  }
  const stmts = [...best.values()].map(b => ({
    sql:  `INSERT INTO restock_last_supplier (counter, product, supplier, tag_ms, seen_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(counter, product) DO UPDATE SET supplier = excluded.supplier, tag_ms = excluded.tag_ms, seen_at = excluded.seen_at
           WHERE excluded.tag_ms >= restock_last_supplier.tag_ms`,
    args: [b.c, b.product, b.sup, b.ms, now],
  }));
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500), 'write');
}

// Remove one counter's group of uploaded stock. Targets are kept.
app.delete('/api/restock/stock', async (req, res) => {
  const group = String(req.query.group || '');
  const counter = String(req.query.counter || 'KOLUSU').trim().toUpperCase();
  if (!group) return res.status(400).json({ error: 'Group is required' });
  try {
    await db.execute({ sql: 'DELETE FROM restock_stock WHERE counter = ? AND group_name = ?', args: [counter, group] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/restock/targets', async (req, res) => {
  const p = parseRestockTarget(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    const r = await db.execute(restockInsert(p));
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/restock/targets/:id', async (req, res) => {
  const p = parseRestockTarget(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    await db.execute({
      sql:  'UPDATE restock_targets SET group_name = ?, product = ?, min_wt = ?, max_wt = ?, qty = ?, counter = COALESCE(?, counter), size = COALESCE(?, size) WHERE id = ?',
      args: [...p.args, Number(req.params.id)],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/restock/targets/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM restock_targets WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Save auto-calculated ranges for many products.
// body: { replace: bool, items: [{ group_name, product, counter?, ranges: [{ min_wt, max_wt, qty, size? }] }] }
// replace=false only fills products that have no ranges on that counter and were never auto-filled there.
app.post('/api/restock/auto-fill', express.json({ limit: '5mb' }), async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  const replace = req.body?.replace === true;
  if (!items || items.length > 5000) return res.status(400).json({ error: 'Invalid items' });
  try {
    let skip = new Set();
    if (!replace) {
      const [t, a] = await Promise.all([
        db.execute('SELECT DISTINCT counter, product FROM restock_targets'),
        db.execute('SELECT counter, product FROM restock_auto_done'),
      ]);
      skip = new Set([...t.rows, ...a.rows].map(r => r.counter + '|' + r.product));
    }
    const stmts = [];
    let filled = 0;
    for (const it of items) {
      const product = String(it?.product || '').trim().slice(0, 300);
      const counter = String(it?.counter || 'KOLUSU').trim().toUpperCase().slice(0, 50) || 'KOLUSU';
      if (!product || skip.has(counter + '|' + product) || !Array.isArray(it.ranges) || it.ranges.length > 200) continue;
      const parsed = it.ranges.map(r => parseRestockTarget({ ...r, group_name: it.group_name, product, counter }));
      if (!parsed.length || parsed.some(p => p.error)) continue;
      if (replace) stmts.push({ sql: 'DELETE FROM restock_targets WHERE counter = ? AND product = ?', args: [counter, product] });
      parsed.forEach(p => stmts.push(restockInsert(p)));
      stmts.push({ sql: 'INSERT OR IGNORE INTO restock_auto_done (counter, product) VALUES (?, ?)', args: [counter, product] });
      skip.add(counter + '|' + product);
      filled++;
    }
    if (stmts.length) await db.batch(stmts, 'write');
    res.json({ ok: true, filled });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Replace all ranges of one product at once (used by "Use suggestion").
// body: { group_name, product, counter?, ranges: [{ min_wt, max_wt, qty, size? }] }
app.put('/api/restock/product-targets', async (req, res) => {
  const ranges = Array.isArray(req.body?.ranges) ? req.body.ranges : null;
  if (!ranges || ranges.length > 200) return res.status(400).json({ error: 'Invalid ranges' });
  const parsed = ranges.map(r => parseRestockTarget({ ...r, group_name: req.body.group_name, product: req.body.product, counter: req.body.counter }));
  const bad = parsed.find(p => p.error);
  if (bad) return res.status(400).json({ error: bad.error });
  const product = String(req.body.product || '').trim().slice(0, 300);
  if (!product) return res.status(400).json({ error: 'Product is required' });
  try {
    await db.batch([
      { sql: 'DELETE FROM restock_targets WHERE product = ?', args: [product] },
      ...parsed.map(restockInsert),
    ], 'write');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Tidy ranges: replace several products' ranges with round ones and carry each old range's order status to its new range.
// body: { counter, items: [{ group_name, product, ranges: [{ size, min_wt, max_wt, qty }], moves: [{ from, to }] }] }
// moves are applied in order with INSERT OR IGNORE, so when ranges merge the first move into a key wins (client sends Ordered first).
app.post('/api/restock/tidy', express.json({ limit: '5mb' }), async (req, res) => {
  const counter = String(req.body?.counter || '').trim().slice(0, 50);
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 2000) : [];
  if (!counter || !items.length) return res.status(400).json({ error: 'Nothing to tidy' });
  const stmts = [];
  for (const it of items) {
    const product = String(it?.product || '').trim().slice(0, 300);
    const ranges = Array.isArray(it?.ranges) ? it.ranges : [];
    if (!product || !ranges.length || ranges.length > 200) return res.status(400).json({ error: 'Invalid ranges for ' + (product || 'a product') });
    const parsed = ranges.map(r => parseRestockTarget({ ...r, group_name: it.group_name, product, counter }));
    const bad = parsed.find(p => p.error);
    if (bad) return res.status(400).json({ error: product + ': ' + bad.error });
    stmts.push({ sql: "DELETE FROM restock_targets WHERE product = ? AND COALESCE(NULLIF(counter, ''), 'KOLUSU') = ?", args: [product, counter] }, ...parsed.map(restockInsert));
    const moves = (Array.isArray(it?.moves) ? it.moves : [])
      .map(m => ({ from: String(m?.from || '').slice(0, 400), to: String(m?.to || '').slice(0, 400) }))
      .filter(m => m.from && m.to && m.from !== m.to && m.from.startsWith(product + '\u001F') && m.to.startsWith(product + '\u001F'));
    moves.forEach(m => stmts.push({
      sql:  'INSERT OR IGNORE INTO restock_status (counter, product, status, tags, set_at, set_by, arrived_at, until_at) SELECT counter, ?, status, tags, set_at, set_by, arrived_at, until_at FROM restock_status WHERE counter = ? AND product = ?',
      args: [m.to, counter, m.from],
    }));
    // Old keys that aren't also a new key are removed
    const toKeys = new Set(moves.map(m => m.to));
    moves.forEach(m => { if (!toKeys.has(m.from)) stmts.push({ sql: 'DELETE FROM restock_status WHERE counter = ? AND product = ?', args: [counter, m.from] }); });
  }
  try {
    await db.batch(stmts, 'write');
    res.json({ ok: true, tidied: items.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST — book leave; auto-reassign any saved stocks for that date
app.post('/api/my-leaves', async (req, res) => {
  const { date, leave_type, pin } = req.body;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Valid date required (YYYY-MM-DD)' });
  if (!pin) return res.status(400).json({ error: 'PIN required to confirm leave booking' });
  const lt = ['FULL','HALF_AM','HALF_PM'].includes(leave_type) ? leave_type : 'FULL';
  try {
    const alias = await getSessionAlias(req.session);
    if (!alias) return res.status(400).json({ error: 'Cannot book leave for this account' });

    // Require PIN re-entry to confirm — staff reported leave being booked by
    // an accidental tap or a UI bug; typing the PIN forces a deliberate,
    // intentional action before anything is saved.
    const pinRow  = await db.execute({ sql: 'SELECT pin_hash FROM employees WHERE id = ?', args: [Number(req.session.userId)] });
    const pinHash = pinRow.rows[0]?.pin_hash;
    if (!pinHash || !(await bcrypt.compare(String(pin), pinHash))) {
      return res.status(401).json({ error: 'Incorrect PIN' });
    }

    // Block leave booking if the employee has Morning Cleaning assigned on that date
    const mcCheck = await db.execute({
      sql:  "SELECT id FROM assignment WHERE date = ? AND stock_id = 'morning_cleaning' AND emp_alias = ?",
      args: [date, alias],
    });
    if (mcCheck.rows.length && (lt === 'FULL' || lt === 'HALF_AM')) {
      const fmtD = new Date(date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      return res.status(400).json({ error: `You have Morning Cleaning on ${fmtD}, so you can't book leave for that day` });
    }

    const insertR = await db.execute({
      sql:  `INSERT INTO leaves (date, emp_alias, leave_type) VALUES (?, ?, ?)
             ON CONFLICT(date, emp_alias) DO UPDATE SET leave_type = excluded.leave_type`,
      args: [date, alias, lt],
    });
    const inserted = (insertR.rowsAffected || 0) > 0;
    await db.execute({
      sql:  'INSERT OR REPLACE INTO leave_bookings (date, emp_alias, booked_by) VALUES (?, ?, ?)',
      args: [date, alias, 'SELF'],
    });

    const reassigned = inserted ? await reassignSlotsForLeave(date, alias, lt) : [];
    res.json({ ok: true, inserted, reassigned });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE — cancel own leave.
// OWNER role: immediate. Non-owner: creates a pending approval request → notifies all owners.
app.delete('/api/my-leaves/:id', async (req, res) => {
  try {
    const alias   = await getSessionAlias(req.session);
    if (!alias) return res.status(403).json({ error: 'Forbidden' });
    const leaveId = Number(req.params.id);
    const check   = await db.execute({ sql: 'SELECT date FROM leaves WHERE id = ? AND emp_alias = ?', args: [leaveId, alias] });
    if (!check.rows.length) return res.status(404).json({ error: 'Leave not found' });
    const { date } = check.rows[0];

    // OWNER: cancel immediately
    if (req.session.role === 'OWNER') {
      await db.execute({ sql: 'DELETE FROM leave_bookings WHERE date = ? AND emp_alias = ?', args: [date, alias] });
      await db.execute({ sql: 'DELETE FROM leaves WHERE id = ?', args: [leaveId] });
      await db.execute({ sql: 'DELETE FROM leave_cancel_requests WHERE leave_id = ?', args: [leaveId] });
      const reassignRows = (await db.execute({
        sql:  "SELECT id, stock_id, to_alias FROM leave_reassignments WHERE leave_date = ? AND emp_alias = ? AND reason = 'LEAVE' AND restored = 0",
        args: [date, alias],
      })).rows;
      const reassignments = reassignRows.map(r => ({
        id:       r.id,
        stock_id: r.stock_id,
        label:    STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id,
        to_alias: r.to_alias,
      }));
      return res.json({ ok: true, reassignments });
    }

    // Non-OWNER: same PIN re-confirmation as booking the leave in the first
    // place (see POST /api/my-leaves) — a stray tap on the small cancel "×"
    // shouldn't be enough to kick off a cancellation on its own.
    const { pin } = req.body;
    if (!pin) return res.status(400).json({ error: 'PIN required to confirm leave cancellation' });
    const pinRow  = await db.execute({ sql: 'SELECT pin_hash FROM employees WHERE id = ?', args: [Number(req.session.userId)] });
    const pinHash = pinRow.rows[0]?.pin_hash;
    if (!pinHash || !(await bcrypt.compare(String(pin), pinHash))) {
      return res.status(401).json({ error: 'Incorrect PIN' });
    }

    // Create approval request if not already pending
    const existing = await db.execute({ sql: "SELECT id FROM leave_cancel_requests WHERE leave_id = ? AND status = 'PENDING'", args: [leaveId] });
    if (existing.rows.length) return res.json({ ok: true, pending: true });

    await db.execute({ sql: 'INSERT INTO leave_cancel_requests (leave_id, leave_date, emp_alias) VALUES (?, ?, ?)', args: [leaveId, date, alias] });

    // Push notification to all owners
    const fmtD = d => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    const owners = await getOwnerAliases();
    for (const owner of owners) {
      await pushToAlias(owner, {
        title: 'Leave Cancel Request',
        body:  `${alias} wants to cancel leave on ${fmtD(date)}`,
        url:   '/dashboard.html',
        tag:   `leave-cancel-${leaveId}`,
      }).catch(() => {});
    }

    res.json({ ok: true, pending: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/leave-cancel-requests — list pending cancellation requests (OWNER only)
app.get('/api/leave-cancel-requests', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute(`
      SELECT lcr.id, lcr.leave_id, lcr.leave_date, lcr.emp_alias, lcr.requested_at,
             COALESCE(l.leave_type, 'FULL') AS leave_type
      FROM   leave_cancel_requests lcr
      LEFT JOIN leaves l ON l.id = lcr.leave_id
      WHERE  lcr.status = 'PENDING'
      ORDER  BY lcr.requested_at ASC
    `);
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/leave-cancel-requests/:id/approve — approve → delete the leave (OWNER only)
app.post('/api/leave-cancel-requests/:id/approve', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const row = (await db.execute({ sql: "SELECT * FROM leave_cancel_requests WHERE id = ? AND status = 'PENDING'", args: [Number(req.params.id)] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Request not found' });
    const { leave_id, leave_date, emp_alias } = row;
    await db.execute({ sql: 'DELETE FROM leave_bookings WHERE date = ? AND emp_alias = ?', args: [leave_date, emp_alias] });
    await db.execute({ sql: 'DELETE FROM leaves WHERE id = ?', args: [leave_id] });
    await db.execute({ sql: "UPDATE leave_cancel_requests SET status = 'APPROVED' WHERE id = ?", args: [Number(req.params.id)] });
    const fmtD = d => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    await pushToAlias(emp_alias, { title: 'Leave Cancellation Approved ✓', body: `Your leave on ${fmtD(leave_date)} has been cancelled.`, url: '/', tag: `lcr-approved-${leave_id}` }).catch(() => {});

    // Approving the cancellation has no effect on whatever stock this leave
    // already caused to be reassigned — surface those rows here so the owner
    // can be prompted to restore them (see /api/leave-reassignments/restore).
    const reassignRows = (await db.execute({
      sql:  "SELECT id, stock_id, to_alias FROM leave_reassignments WHERE leave_date = ? AND emp_alias = ? AND reason = 'LEAVE' AND restored = 0",
      args: [leave_date, emp_alias],
    })).rows;
    const reassignments = reassignRows.map(r => ({
      id:       r.id,
      stock_id: r.stock_id,
      label:    STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id,
      to_alias: r.to_alias,
    }));

    res.json({ ok: true, reassignments });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/leave-cancel-requests/:id/reject — reject → keep the leave (OWNER only)
app.post('/api/leave-cancel-requests/:id/reject', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const row = (await db.execute({ sql: "SELECT * FROM leave_cancel_requests WHERE id = ? AND status = 'PENDING'", args: [Number(req.params.id)] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Request not found' });
    const { leave_id, leave_date, emp_alias } = row;
    await db.execute({ sql: "UPDATE leave_cancel_requests SET status = 'REJECTED' WHERE id = ?", args: [Number(req.params.id)] });
    const fmtD = d => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    await pushToAlias(emp_alias, { title: 'Leave Cancellation Rejected', body: `Your request to cancel leave on ${fmtD(leave_date)} was not approved.`, url: '/', tag: `lcr-rejected-${leave_id}` }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/leave-reassignments — full log of every stock slot reassignSlotsForLeave()
// has touched (OWNER only), most recent first. Powers the standalone "Stock
// Reassignments" viewer — this is the general audit view, not scoped to one leave.
app.get('/api/leave-reassignments', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute('SELECT * FROM leave_reassignments ORDER BY created_at DESC, id DESC LIMIT 200');
    res.json(r.rows.map(row => ({
      ...row,
      label: STOCK_CATEGORIES.find(c => c.id === row.stock_id)?.label || row.stock_id,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/leave-reassignments/restore  body:{ ids:[...] }  — OWNER only.
// Puts the original employee back on each named slot (from the leave_reassignments
// log), swapping out whoever currently holds it. Used both from the standalone
// viewer and the "reassign back" prompt shown after approving a cancellation.
app.post('/api/leave-reassignments/restore', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (!ids.length) return res.status(400).json({ error: 'ids array required' });
  const restored = [];
  const failed = [];
  try {
    for (const id of ids) {
      const row = (await db.execute({ sql: 'SELECT * FROM leave_reassignments WHERE id = ? AND restored = 0', args: [id] })).rows[0];
      if (!row) { failed.push({ id, error: 'Already restored or not found' }); continue; }
      const { leave_date, emp_alias, stock_id, to_alias } = row;
      const meta = STOCK_META[stock_id];
      if (!meta) { failed.push({ id, error: 'Unknown stock' }); continue; }

      // Same time-conflict guard as the manual "Change Specific Tasks" editor —
      // don't put the original back if they've since picked up a conflicting slot.
      const otherRes = await db.execute({
        sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND stock_id != ? AND emp_alias = ?',
        args: [leave_date, stock_id, emp_alias],
      });
      const conflict = otherRes.rows.find(r => {
        const m = STOCK_META[r.stock_id];
        return m && meta.timing.some(t => t !== 'any' && m.timing.includes(t));
      });
      if (conflict) {
        const label = STOCK_CATEGORIES.find(c => c.id === conflict.stock_id)?.label || conflict.stock_id;
        failed.push({ id, error: `${emp_alias} is now booked into ${label} at a conflicting time` });
        continue;
      }

      const currentRes = await db.execute({ sql: 'SELECT emp_alias FROM assignment WHERE date = ? AND stock_id = ?', args: [leave_date, stock_id] });
      const stillHolding = to_alias && currentRes.rows.some(r => r.emp_alias === to_alias);
      if (stillHolding) {
        await db.execute({ sql: 'DELETE FROM assignment WHERE date = ? AND stock_id = ? AND emp_alias = ?', args: [leave_date, stock_id, to_alias] });
      }
      await db.execute({
        sql:  "INSERT OR IGNORE INTO assignment (date, stock_id, emp_alias, source, entry_by) VALUES (?, ?, ?, 'AUTO-ASSIGN', 'OWNER-RESTORE')",
        args: [leave_date, stock_id, emp_alias],
      });
      await db.execute({ sql: 'UPDATE leave_reassignments SET restored = 1 WHERE id = ?', args: [id] });
      restored.push(id);
    }
    res.json({ ok: true, restored, failed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Change own PIN (authenticated) ───────────────────────────────────────────
app.put('/api/me/pin', async (req, res) => {
  if (req.session.userId === 'admin') return res.status(400).json({ error: 'Use config to change admin password' });
  const { current_pin, invite_code, new_pin } = req.body;
  if (!new_pin) return res.status(400).json({ error: 'new_pin required' });
  if (!current_pin && !invite_code) return res.status(400).json({ error: 'Provide current PIN or invite code' });
  if (!PIN_RE.test(String(new_pin))) return res.status(400).json({ error: 'PIN must be 4–6 digits' });
  try {
    const r = await db.execute({ sql: 'SELECT pin_hash, invite_code FROM employees WHERE id = ?', args: [Number(req.session.userId)] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee not found' });
    const emp = r.rows[0];

    if (invite_code) {
      if (!emp.invite_code || emp.invite_code !== String(invite_code).trim())
        return res.status(401).json({ error: 'Invite code is incorrect or expired' });
    } else {
      if (!emp.pin_hash || !(await bcrypt.compare(String(current_pin), emp.pin_hash)))
        return res.status(401).json({ error: 'Current PIN is incorrect' });
    }

    await db.execute({
      sql:  'UPDATE employees SET pin_hash = ?, pin_plain = ?, invite_code = NULL WHERE id = ?',
      args: [await bcrypt.hash(String(new_pin), 10), String(new_pin), Number(req.session.userId)],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/me/device-permissions — the native app reports its actual
// Camera/Photos/Location permission grant status for the logged-in employee
// here, so the `employees.camera` / `employees.storage` / `employees.location`
// columns always reflect reality (ALLOWED / NOT ALLOWED) without anyone
// having to ask each staff member. Web browsers never call this — see
// push-native.js.
app.post('/api/me/device-permissions', async (req, res) => {
  if (req.session.userId === 'admin') return res.json({ ok: true });
  const { camera, storage, location } = req.body;
  const empId = Number(req.session.userId);
  try {
    if (typeof camera === 'boolean') {
      await db.execute({
        sql:  'UPDATE employees SET camera = ? WHERE id = ?',
        args: [camera ? 'ALLOWED' : 'NOT ALLOWED', empId],
      });
    }
    if (typeof storage === 'boolean') {
      await db.execute({
        sql:  'UPDATE employees SET storage = ? WHERE id = ?',
        args: [storage ? 'ALLOWED' : 'NOT ALLOWED', empId],
      });
    }
    if (typeof location === 'boolean') {
      await db.execute({
        sql:  'UPDATE employees SET location = ? WHERE id = ?',
        args: [location ? 'ALLOWED' : 'NOT ALLOWED', empId],
      });
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Admin: Invite Code Management ────────────────────────────────────────────

// Generate (or regenerate) an invite code for an employee
app.post('/api/admin/invite/:emp_id', async (req, res) => {
  const empId = Number(req.params.emp_id);
  if (!empId) return res.status(400).json({ error: 'Invalid employee ID' });
  try {
    const r = await db.execute({ sql: 'SELECT id, name, alias_name FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee not found' });
    const code = generateInviteCode();
    await db.execute({ sql: 'UPDATE employees SET invite_code = ? WHERE id = ?', args: [code, empId] });
    res.json({ ok: true, code, name: r.rows[0].alias_name || r.rows[0].name, id: empId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// List all employees with registration status and invite codes
app.get('/api/admin/invites', async (req, res) => {
  try {
    const r = await db.execute(
      'SELECT id, name, alias_name, email, invite_code, registered_at FROM employees ORDER BY COALESCE(alias_name, name) ASC'
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Notice banner ───────────────────────────────────────────────────────────
// GET /api/notice — today's notice (or null). Everyone signed in; the dashboard shows it on phones.
app.get('/api/notice', async (_req, res) => {
  try {
    const { date } = nowISTParts();
    const r = await db.execute({ sql: 'SELECT top_line, heading, body, date_from, date_to, updated_at FROM app_notice WHERE id = 1 AND date_from <= ? AND date_to >= ?', args: [date, date] });
    res.json({ notice: r.rows[0] || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Owner: read / save / turn off (notice.html)
app.get('/api/admin/notice', async (_req, res) => {
  try {
    const r = await db.execute('SELECT top_line, heading, body, date_from, date_to, updated_at FROM app_notice WHERE id = 1');
    res.json({ notice: r.rows[0] || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/admin/notice', async (req, res) => {
  const b = req.body || {};
  const body = String(b.body || '').trim().slice(0, 3000);
  const from = String(b.date_from || ''), to = String(b.date_to || b.date_from || '');
  if (!body) return res.status(400).json({ error: 'Type the notice' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) return res.status(400).json({ error: 'Pick the dates' });
  try {
    await db.execute({
      sql: `INSERT INTO app_notice (id, top_line, heading, body, date_from, date_to, updated_at) VALUES (1, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(id) DO UPDATE SET top_line = excluded.top_line, heading = excluded.heading, body = excluded.body,
              date_from = excluded.date_from, date_to = excluded.date_to, updated_at = excluded.updated_at`,
      args: [String(b.top_line || '').trim().slice(0, 200), String(b.heading || '').trim().slice(0, 100), body, from, to],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/admin/notice', async (_req, res) => {
  try { await db.execute('DELETE FROM app_notice WHERE id = 1'); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── App errors (errors.html, owner) ─────────────────────────────────────────
app.get('/api/admin/client-errors', async (_req, res) => {
  try {
    const r = await db.execute('SELECT id, msg, src, line, page, device, who, count, first_at, last_at FROM client_errors ORDER BY last_at DESC LIMIT 300');
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/admin/client-errors/:id', async (req, res) => {
  try { await db.execute({ sql: 'DELETE FROM client_errors WHERE id = ?', args: [Number(req.params.id)] }); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/admin/client-errors', async (_req, res) => {
  try { await db.execute('DELETE FROM client_errors'); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Staff invite codes for a named helper (emp 100) ─────────────────────────
// Lets employee 100 see each active staff's name, ID and invite code (and make a
// fresh code) so she can hand them out. Owner accounts are never listed.
const INVITE_VIEWER_IDS = new Set([100]);
const canSeeInvites = s => !!s && (s.isAdmin || INVITE_VIEWER_IDS.has(Number(s.userId)));
app.get('/api/staff-invites', requireAuth, async (req, res) => {
  if (!canSeeInvites(req.session)) return res.status(403).json({ error: 'Not allowed' });
  try {
    const r = await db.execute(`SELECT id, name, alias_name, invite_code, registered_at FROM employees
      WHERE COALESCE(is_active,1) = 1 ORDER BY id`);
    res.json(r.rows.filter(e => !ADMIN_EMP_IDS.has(Number(e.id))).map(e => ({
      id: e.id, name: e.alias_name || e.name, code: e.invite_code || null, registered: !!e.registered_at })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/staff-invites/:id', requireAuth, async (req, res) => {
  if (!canSeeInvites(req.session)) return res.status(403).json({ error: 'Not allowed' });
  const empId = Number(req.params.id);
  if (!Number.isInteger(empId) || empId <= 0 || ADMIN_EMP_IDS.has(empId)) return res.status(400).json({ error: 'Invalid employee' });
  try {
    const r = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND COALESCE(is_active,1) = 1', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee not found' });
    const code = generateInviteCode();
    await db.execute({ sql: 'UPDATE employees SET invite_code = ? WHERE id = ?', args: [code, empId] });
    res.json({ ok: true, code });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Employees API ─────────────────────────────────────────────────────────────
// Disabled employees are treated as permanently on leave everywhere except the
// Employees page itself — callers must pass ?all=1 to see them (used only by
// employees.html, which is where the owner re-enables/manages them).
app.get('/api/employees', async (req, res) => {
  try {
    const includeInactive = req.query.all === '1';
    const sql = `SELECT id, name, alias_name, gender, designation, last_login, COALESCE(is_active,1) AS is_active, COALESCE(city_category,'IN_CITY') AS city_category, leaving_date FROM employees` +
      (includeInactive ? '' : ` WHERE COALESCE(is_active,1) = 1`) +
      ` ORDER BY COALESCE(alias_name, name) ASC`;
    const r = await db.execute(sql);
    // always_autofill_entry: stock-entry.html uses this to autofill someone
    // into their assigned stocks regardless of Mark Done status (see
    // ALWAYS_AUTOFILL_EMP_IDS) — for staff who can't tap Mark Done during
    // the day.
    res.json(r.rows.map(row => ({ ...row, always_autofill_entry: ALWAYS_AUTOFILL_EMP_IDS.has(Number(row.id)) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/employees — add a new employee (OWNER only)
app.post('/api/employees', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id, name, alias_name, gender, designation, city_category } = req.body;
  const empId = Number(id);
  if (!Number.isInteger(empId) || empId < 1) return res.status(400).json({ error: 'A valid Employee ID is required' });
  if (!name?.trim()) return res.status(400).json({ error: 'Full name is required' });
  const genderVal = (gender || '').toUpperCase();
  if (!['MALE', 'FEMALE'].includes(genderVal)) return res.status(400).json({ error: 'Gender must be MALE or FEMALE' });
  const cityVal = (city_category || 'IN_CITY').toUpperCase();
  if (!['IN_CITY', 'OUT_OF_CITY'].includes(cityVal)) return res.status(400).json({ error: 'City category must be IN_CITY or OUT_OF_CITY' });
  const inviteCode = generateInviteCode();
  try {
    await db.execute({
      sql:  'INSERT INTO employees (id, name, alias_name, gender, designation, invite_code, city_category) VALUES (?, ?, ?, ?, ?, ?, ?)',
      args: [empId, name.trim(), alias_name?.trim() || null, genderVal, designation?.trim() || null, inviteCode, cityVal],
    });
    res.json({
      id: empId,
      name: name.trim(),
      alias_name: alias_name?.trim() || null,
      gender: genderVal,
      designation: designation?.trim() || null,
      city_category: cityVal,
      invite_code: inviteCode,
    });
  } catch (err) {
    if (err.message?.includes('UNIQUE') || err.message?.includes('SQLITE_CONSTRAINT')) {
      return res.status(400).json({ error: `Employee ID ${empId} is already in use. Please choose a different ID.` });
    }
    res.status(500).json({ error: err.message });
  }
});

// Delete log (Stocks side): every staff delete keeps the employee row + stock assignments + leaves
const STOCKS_DEL_TABLES = ['stock_assignments', 'leave_bookings', 'leaves'];
let stocksDelLogReady = null;
function ensureStocksDelLog() {
  return stocksDelLogReady || (stocksDelLogReady = db.execute(`CREATE TABLE IF NOT EXISTS deleted_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, deleted_at TEXT NOT NULL, deleted_by TEXT, emp_id INTEGER NOT NULL,
    name TEXT, snapshot TEXT NOT NULL, restored_at TEXT, restored_by TEXT)`).catch(e => { stocksDelLogReady = null; throw e; }));
}
app.get('/api/deleted-log', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    await ensureStocksDelLog();
    const r = await db.execute('SELECT id, deleted_at, deleted_by, emp_id, name, snapshot, restored_at, restored_by FROM deleted_log ORDER BY deleted_at DESC LIMIT 300');
    res.json(r.rows.map(x => { let counts = {}; try { const s = JSON.parse(x.snapshot); for (const k in s.rows) counts[k] = s.rows[k].length; } catch {} const { snapshot, ...rest } = x; return { ...rest, counts }; }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/deleted-log/:id/restore', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    await ensureStocksDelLog();
    const log = (await db.execute({ sql: 'SELECT * FROM deleted_log WHERE id = ?', args: [Number(req.params.id)] })).rows[0];
    if (!log) return res.status(404).json({ error: 'Not found' });
    if (log.restored_at) return res.status(400).json({ error: 'Already restored' });
    const snap = JSON.parse(log.snapshot);
    if ((await db.execute({ sql: 'SELECT 1 FROM employees WHERE id = ?', args: [log.emp_id] })).rows.length) return res.status(400).json({ error: `Employee ID ${log.emp_id} is already in Stocks` });
    const ins = (table, row, skipId) => { const cols = Object.keys(row).filter(c => !(skipId && c === 'id')); return { sql: `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`, args: cols.map(c => row[c] ?? null) }; };
    const stmts = [ins('employees', snap.employee, false)];
    for (const t of STOCKS_DEL_TABLES) for (const row of (snap.rows[t] || [])) stmts.push(ins(t, row, true));
    stmts.push({ sql: 'UPDATE deleted_log SET restored_at = ?, restored_by = ? WHERE id = ?', args: [new Date().toISOString(), req.session.name || String(req.session.userId), log.id] });
    await db.batch(stmts, 'write');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE employee (OWNER only) — cleans up assignments, leaves, subscriptions
app.delete('/api/employees/:id', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const empId = Number(req.params.id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(400).json({ error: 'Invalid ID' });
  if (String(req.session.userId) === String(empId)) return res.status(400).json({ error: 'Cannot remove yourself' });
  try {
    const r = await db.execute({ sql: 'SELECT name, alias_name FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee not found' });
    const alias = r.rows[0].alias_name || r.rows[0].name;
    // Delete log: keep a full copy so it can be restored from Staff Master → Delete log
    const snap = { employee: (await db.execute({ sql: 'SELECT * FROM employees WHERE id = ?', args: [empId] })).rows[0], rows: {} };
    for (const t of STOCKS_DEL_TABLES) snap.rows[t] = (await db.execute({ sql: `SELECT * FROM ${t} WHERE emp_alias = ?`, args: [alias] })).rows;
    await ensureStocksDelLog();
    await db.execute({ sql: 'INSERT INTO deleted_log (deleted_at, deleted_by, emp_id, name, snapshot) VALUES (?,?,?,?,?)',
      args: [new Date().toISOString(), req.session.name || String(req.session.userId), empId, alias, JSON.stringify(snap)] });
    await db.execute({ sql: 'DELETE FROM stock_assignments WHERE emp_alias = ?', args: [alias] });
    await db.execute({ sql: 'DELETE FROM leave_bookings WHERE emp_alias = ?', args: [alias] });
    await db.execute({ sql: 'DELETE FROM leaves WHERE emp_alias = ?', args: [alias] });
    await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE emp_alias = ?', args: [alias] });
    await db.execute({ sql: 'DELETE FROM employees WHERE id = ?', args: [empId] });
    await killEmployeeSessions(empId);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Toggle employee active / temporarily disabled (OWNER only) ───────────────
// Disabled employees can't log in and are excluded from auto-assign / availability checks.
app.post('/api/employees/:id/toggle-active', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const empId = Number(req.params.id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(400).json({ error: 'Invalid ID' });
  if (String(req.session.userId) === String(empId)) return res.status(400).json({ error: 'Cannot disable yourself' });
  try {
    const r = await db.execute({ sql: 'SELECT COALESCE(is_active,1) AS is_active FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) return res.status(404).json({ error: 'Employee not found' });
    res.json(await setEmpActive(empId, !Number(r.rows[0].is_active)));
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Turn a Stocks login on/off (does nothing if already that way). Turning off signs
// them out and frees their saved stock slots from today on.
async function setEmpActive(empId, nowActive) {
  {
    const r = await db.execute({ sql: 'SELECT COALESCE(alias_name, name) AS alias, COALESCE(is_active,1) AS is_active FROM employees WHERE id = ?', args: [empId] });
    if (!r.rows.length) throw Object.assign(new Error('Employee not found'), { status: 404 });
    const alias = r.rows[0].alias;
    if (!!Number(r.rows[0].is_active) === !!nowActive) return { ok: true, id: empId, is_active: !!nowActive, reassigned: [] };
    await db.execute({ sql: 'UPDATE employees SET is_active = ? WHERE id = ?', args: [nowActive ? 1 : 0, empId] });

    let reassigned = [];
    if (!nowActive) {
      await killEmployeeSessions(empId); // just disabled → kick any live session now
      // Clear out any already-saved assignment slots for today/upcoming dates —
      // otherwise a disabled employee keeps showing up on the assignments
      // page since disabling only flips the flag, it doesn't touch rows
      // already saved before they were disabled.
      const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      const datesRes = await db.execute({
        sql:  'SELECT DISTINCT date FROM assignment WHERE emp_alias = ? AND date >= ? ORDER BY date',
        args: [alias, todayIST],
      });
      for (const row of datesRes.rows) {
        // notify=false — this is a disable, not a leave booking, so the
        // "booked leave" push wording wouldn't be accurate here. reason=
        // 'DISABLED' keeps this out of the leave-cancellation restore flow
        // (there's no leave to cancel here) and labels it correctly in the
        // reassignments log.
        const forThisDate = await reassignSlotsForLeave(row.date, alias, 'FULL', false, 'DISABLED');
        reassigned.push(...forThisDate.map(x => ({ ...x, date: row.date })));
      }
    }
    return { ok: true, id: empId, is_active: nowActive, reassigned };
  }
}

// ─── Set employee's city category (OWNER only) ─────────────────────────────────
app.post('/api/employees/:id/city-category', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const empId = Number(req.params.id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(400).json({ error: 'Invalid ID' });
  const cityVal = (req.body.city_category || '').toUpperCase();
  if (!['IN_CITY', 'OUT_OF_CITY'].includes(cityVal)) return res.status(400).json({ error: 'City category must be IN_CITY or OUT_OF_CITY' });
  try {
    const r = await db.execute({ sql: 'UPDATE employees SET city_category = ? WHERE id = ?', args: [cityVal, empId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Employee not found' });
    res.json({ ok: true, id: empId, city_category: cityVal });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Stocks API ────────────────────────────────────────────────────────────────
app.get('/api/stock-categories', (_req, res) => {
  res.json(STOCK_CATEGORIES.map(c => ({
    ...c,
    slots:     ENTRY_COUNTS[c.id] || 1,
    timing:    STOCK_META[c.id]?.timing  || ['any'],
    group:     STOCK_META[c.id]?.group   || null,
    gents:     GENTS_STOCKS.has(c.id),
    days:      STOCK_META[c.id]?.days    || null,
    skip:      STOCK_META[c.id]?.skip    || false,
    is_active: !INACTIVE_STOCKS.has(c.id),
    conflicts: STOCK_CONFLICTS[c.id] ? [...STOCK_CONFLICTS[c.id]] : [],
  })));
});

// ─── Toggle stock active / inactive (OWNER only) ───────────────────────────────
app.post('/api/stock/:id/toggle-active', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id } = req.params;
  if (!VALID_IDS.has(id)) return res.status(404).json({ error: 'Unknown stock' });
  const nowActive = INACTIVE_STOCKS.has(id); // currently inactive → toggle to active
  try {
    await db.execute({
      sql:  'INSERT OR REPLACE INTO stock_status (stock_id, is_active) VALUES (?, ?)',
      args: [id, nowActive ? 1 : 0],
    });
    if (nowActive) INACTIVE_STOCKS.delete(id); else INACTIVE_STOCKS.add(id);
    res.json({ ok: true, id, is_active: nowActive });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Create a new custom stock (OWNER only) ────────────────────────────────────
app.post('/api/custom-stock', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { label, slots, timing, gents, days } = req.body;
  if (!label || !label.trim()) return res.status(400).json({ error: 'Stock name required' });
  const daysVal = Array.isArray(days) && days.length ? days.map(Number).filter(n => n >= 0 && n <= 6).join(',') : null;

  const id = label.trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!id) return res.status(400).json({ error: 'Invalid stock name' });
  if (VALID_IDS.has(id)) return res.status(409).json({ error: 'A stock with this name already exists' });

  const timingVal = timing || 'any';
  const slotsNum  = Math.max(1, Math.min(20, parseInt(slots) || 1));
  const gentsFlag = gents ? 1 : 0;

  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS stock_${id} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL, stock TEXT, name TEXT, entry_by TEXT,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      )
    `);
    await db.execute({
      sql:  'INSERT INTO custom_stocks (id, label, timing, slots, gents, days) VALUES (?, ?, ?, ?, ?, ?)',
      args: [id, label.trim().toUpperCase(), timingVal, slotsNum, gentsFlag, daysVal],
    });

    // Register in memory so the server hot-adds it without restart
    const timingArr = timingVal === 'any' ? ['any'] : [timingVal];
    STOCK_CATEGORIES.push({ id, label: label.trim().toUpperCase(), custom: true });
    VALID_IDS.add(id);
    STOCK_META[id]    = { timing: timingArr, group: null, days: daysVal ? daysVal.split(',').map(Number) : null, skip: false };
    ENTRY_COUNTS[id]  = slotsNum;
    if (gentsFlag) GENTS_STOCKS.add(id);

    // Assign only the explicitly selected employees
    const empList = Array.isArray(req.body.employees) ? req.body.employees.filter(Boolean) : [];
    for (const alias of empList) {
      await db.execute({
        sql:  'INSERT OR IGNORE INTO stock_assignments (stock_id, emp_alias) VALUES (?, ?)',
        args: [id, String(alias).trim()],
      });
    }

    console.log(`✅ Custom stock created: ${id} (${label.trim().toUpperCase()}, ${slotsNum} slots, ${empList.length} employees)`);
    res.json({ ok: true, id, label: label.trim().toUpperCase() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Stock conflicts ───────────────────────────────────────────────────────────
// GET /api/stock-conflicts — full map { stock_id: [conflicting_ids] }
app.get('/api/stock-conflicts', (_req, res) => {
  const out = {};
  Object.entries(STOCK_CONFLICTS).forEach(([k, v]) => { out[k] = [...v]; });
  res.json(out);
});

// POST /api/stock/:id/conflicts — replace conflict list for a stock (OWNER only)
// body: { conflicts: ['other_stock_id', ...] }
app.post('/api/stock/:id/conflicts', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id } = req.params;
  if (!VALID_IDS.has(id)) return res.status(404).json({ error: 'Unknown stock' });
  const conflicts = (req.body.conflicts || []).filter(c => VALID_IDS.has(c) && c !== id);
  try {
    // Remove all existing pairs for this stock (both directions)
    await db.execute({ sql: 'DELETE FROM stock_conflicts WHERE stock_a = ? OR stock_b = ?', args: [id, id] });
    // Insert new pairs bidirectionally
    for (const other of conflicts) {
      await db.execute({ sql: 'INSERT OR IGNORE INTO stock_conflicts (stock_a, stock_b) VALUES (?, ?)', args: [id, other] });
      await db.execute({ sql: 'INSERT OR IGNORE INTO stock_conflicts (stock_a, stock_b) VALUES (?, ?)', args: [other, id] });
    }
    await loadStockConflicts();
    res.json({ ok: true, id, conflicts });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Edit a custom stock (OWNER only) ─────────────────────────────────────────
app.patch('/api/custom-stock/:id', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id } = req.params;
  if (!VALID_IDS.has(id)) return res.status(404).json({ error: 'Unknown stock' });

  const { label, timing, slots, gents, days } = req.body;
  if (!label || !label.trim()) return res.status(400).json({ error: 'Stock name required' });

  const timingVal = timing || 'any';
  const slotsNum  = Math.max(1, Math.min(20, parseInt(slots) || 1));
  const gentsFlag = gents ? 1 : 0;
  const daysVal   = Array.isArray(days) && days.length ? days.map(Number).filter(n => n >= 0 && n <= 6).join(',') : null;
  const newLabel  = label.trim().toUpperCase();

  try {
    // Upsert — works for both built-in and custom stocks
    await db.execute({
      sql:  'INSERT INTO custom_stocks (id, label, timing, slots, gents, days) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label=excluded.label, timing=excluded.timing, slots=excluded.slots, gents=excluded.gents, days=excluded.days',
      args: [id, newLabel, timingVal, slotsNum, gentsFlag, daysVal],
    });
    // Update in-memory
    const cat = STOCK_CATEGORIES.find(c => c.id === id);
    if (cat) cat.label = newLabel;
    STOCK_META[id].timing = timingVal === 'any' ? ['any'] : [timingVal];
    STOCK_META[id].days   = daysVal ? daysVal.split(',').map(Number) : null;
    ENTRY_COUNTS[id]      = slotsNum;
    if (gentsFlag) GENTS_STOCKS.add(id); else GENTS_STOCKS.delete(id);
    res.json({ ok: true, id, label: newLabel });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Delete a custom stock (OWNER only) ────────────────────────────────────────
app.delete('/api/custom-stock/:id', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id } = req.params;
  const isCustom = (await db.execute({ sql: 'SELECT id FROM custom_stocks WHERE id = ?', args: [id] }).catch(() => ({ rows: [] }))).rows.length > 0;
  if (!isCustom) return res.status(400).json({ error: 'Only custom stocks can be deleted' });
  try {
    await db.execute({ sql: 'DELETE FROM custom_stocks WHERE id = ?', args: [id] });
    await db.execute({ sql: 'DELETE FROM stock_assignments WHERE stock_id = ?', args: [id] });
    await db.execute({ sql: 'DELETE FROM assignment WHERE stock_id = ?', args: [id] });
    await db.execute({ sql: 'DELETE FROM stock_status WHERE stock_id = ?', args: [id] }).catch(() => {});
    await db.execute(`DROP TABLE IF EXISTS stock_${id}`).catch(() => {});
    const idx = STOCK_CATEGORIES.findIndex(c => c.id === id);
    if (idx !== -1) STOCK_CATEGORIES.splice(idx, 1);
    VALID_IDS.delete(id);
    delete STOCK_META[id];
    delete ENTRY_COUNTS[id];
    GENTS_STOCKS.delete(id);
    INACTIVE_STOCKS.delete(id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/stocks/:category', async (req, res) => {
  const { category } = req.params;
  if (!VALID_IDS.has(category)) return res.status(400).json({ error: 'Invalid' });
  try {
    const r = await db.execute(`SELECT * FROM stock_${category} ORDER BY date DESC, id DESC`);
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/stocks/:category', async (req, res) => {
  // No current client caller — /api/entry/submit is the real entry path —
  // but this writes the same class of real completion record, so it gets
  // the same OWNER-only gate (entry.html/stock-entry.html are both now
  // owner-only, not a shared COMPUTER-terminal function).
  if (req.session.role !== 'OWNER') {
    return res.status(403).json({ error: 'Owner role required' });
  }
  const { category } = req.params;
  if (!VALID_IDS.has(category)) return res.status(400).json({ error: 'Invalid' });
  const { date, stock, name, entry_by } = req.body;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const r = await db.execute({
      sql: `INSERT INTO stock_${category} (date,stock,name,entry_by) VALUES (?,?,?,?)`,
      args: [date, stock ?? '', name ?? '', entry_by ?? ''],
    });
    res.json({ id: Number(r.lastInsertRowid), date, stock, name, entry_by });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/stocks/:category/:id', async (req, res) => {
  if (req.session.role !== 'OWNER') {
    return res.status(403).json({ error: 'Owner role required' });
  }
  const { category, id } = req.params;
  if (!VALID_IDS.has(category)) return res.status(400).json({ error: 'Invalid' });
  try {
    await db.execute({ sql: `DELETE FROM stock_${category} WHERE id=?`, args: [Number(id)] });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Assignments API ───────────────────────────────────────────────────────────

// GET all employees assigned to a stock
app.get('/api/assignments/stock/:stock_id', async (req, res) => {
  const { stock_id } = req.params;
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid' });
  try {
    const r = await db.execute({
      sql: 'SELECT emp_alias FROM stock_assignments WHERE stock_id = ? ORDER BY emp_alias',
      args: [stock_id],
    });
    res.json(r.rows.map(row => row.emp_alias));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET stocks assigned to an employee
app.get('/api/assignments/employee/:alias', async (req, res) => {
  const alias = decodeURIComponent(req.params.alias);
  try {
    const r = await db.execute({
      sql: 'SELECT stock_id FROM stock_assignments WHERE emp_alias = ?',
      args: [alias],
    });
    res.json(r.rows.map(row => row.stock_id));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST — add assignment
app.post('/api/assignments', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { stock_id, emp_alias } = req.body;
  if (!stock_id || !emp_alias) return res.status(400).json({ error: 'stock_id and emp_alias required' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock_id' });
  try {
    await db.execute({
      sql: 'INSERT OR IGNORE INTO stock_assignments (stock_id, emp_alias) VALUES (?, ?)',
      args: [stock_id, emp_alias],
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE — remove assignment
app.delete('/api/assignments/:stock_id/:alias', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const stock_id = req.params.stock_id;
  const alias    = decodeURIComponent(req.params.alias);
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock_id' });
  try {
    await db.execute({
      sql: 'DELETE FROM stock_assignments WHERE stock_id = ? AND emp_alias = ?',
      args: [stock_id, alias],
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET all assignments grouped by employee  {alias: [stock_id, ...]}
app.get('/api/assignments/all', async (req, res) => {
  try {
    const r = await db.execute('SELECT emp_alias, stock_id FROM stock_assignments');
    const map = {};
    r.rows.forEach(row => {
      if (!map[row.emp_alias]) map[row.emp_alias] = [];
      map[row.emp_alias].push(row.stock_id);
    });
    res.json(map);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Auto-Assign API ───────────────────────────────────────────────────────────
// GET /api/auto-assign?date=YYYY-MM-DD
// GET /api/check-availability?stock=STOCK_ID&date=YYYY-MM-DD
// Returns sorted availability list for a single stock on a given date (OWNER only).
// Checks: eligible pool, leave conflicts, time-slot conflicts, last-done rotation.
app.get('/api/check-availability', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' }); // owner-only nav item client-side
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { stock, date } = req.query;
  if (!stock || !date) return res.status(400).json({ error: 'stock and date required' });
  if (!VALID_IDS.has(stock)) return res.status(400).json({ error: 'Invalid stock' });
  const meta  = STOCK_META[stock];
  if (!meta) return res.status(400).json({ error: 'Invalid stock' });
  const label = STOCK_CATEGORIES.find(c => c.id === stock)?.label || stock;
  try {
    // 1. Eligible pool from stock_assignments
    const poolRes = await db.execute({
      sql:  'SELECT emp_alias FROM stock_assignments WHERE stock_id = ? ORDER BY emp_alias',
      args: [stock],
    });
    const aliases = poolRes.rows.map(r => r.emp_alias);

    // 2. Leave status for that date
    const leaveRes = await db.execute({
      sql:  "SELECT emp_alias, COALESCE(leave_type,'FULL') AS leave_type FROM leaves WHERE date = ?",
      args: [date],
    });
    const leaveMap = new Map();
    leaveRes.rows.forEach(r => leaveMap.set(r.emp_alias, r.leave_type));

    // 2b. Temporarily disabled employees — excluded from all pools
    const disabledRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE is_active = 0");
    const disabledSet = new Set(disabledRes.rows.map(r => r.alias));

    // 2c. Employees on an earned stock-duty-free reward day for this date
    const rewardRes = await db.execute({ sql: 'SELECT alias FROM reward_days WHERE reward_date = ?', args: [date] });
    const rewardSet = new Set(rewardRes.rows.map(r => r.alias));

    // 3. Who is already booked for THIS stock on the target date (assignment table)
    const selfAssignRes = await db.execute({
      sql:  'SELECT DISTINCT emp_alias FROM assignment WHERE stock_id = ? AND date = ?',
      args: [stock, date],
    });
    const alreadyBookedSet = new Set(selfAssignRes.rows.map(r => r.emp_alias));
    // Relative label for the booked date
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const tomorrowIST = (() => {
      const t = new Date(); t.setDate(t.getDate() + 1);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(t);
    })();
    const bookedLabel = date === todayIST    ? 'already assigned today'
                      : date === tomorrowIST ? 'already assigned tomorrow'
                      : `already assigned on ${date}`;

    // 3b. Other-stock assignments for that date → occupied time slots (exclude this stock to avoid self-conflict label)
    const assignRes = await db.execute({
      sql:  'SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND stock_id != ?',
      args: [date, stock],
    });
    const occupiedTimes = {}; // alias → Set<slot>
    const occupiedWith  = {}; // alias → string[]
    assignRes.rows.forEach(r => {
      const m   = STOCK_META[r.stock_id];
      const lbl = STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id;
      if (!m) return;
      if (!occupiedTimes[r.emp_alias]) { occupiedTimes[r.emp_alias] = new Set(); occupiedWith[r.emp_alias] = []; }
      m.timing.forEach(t => { if (t !== 'any') occupiedTimes[r.emp_alias].add(t); });
      occupiedWith[r.emp_alias].push(lbl);
    });

    // 4. Last-done date per employee — for PAST dates (yesterday and earlier),
    // only actual submitted entries (stock_* tables) count as truth. The
    // `assignment` table only records what was planned, and a plan for a day
    // that's already over may not reflect who actually did the work (someone
    // else may have been entered instead) — so it must never be treated as
    // history for past dates. `assignment` remains the right source for
    // today/tomorrow/future checks (handled separately above).
    const prevDateStr = (() => {
      const p = new Date(new Date(date + 'T12:00:00').getTime() - 86400000);
      return p.getFullYear() + '-' + String(p.getMonth()+1).padStart(2,'0') + '-' + String(p.getDate()).padStart(2,'0');
    })();
    const [lastStockRes, pdStockRes] = await Promise.all([
      db.execute({ sql: `SELECT stock, MAX(date) AS last_date FROM stock_${stock} WHERE date < ? GROUP BY stock`, args: [date] }),
      db.execute({ sql: `SELECT DISTINCT stock FROM stock_${stock} WHERE date = ?`, args: [prevDateStr] }),
    ]);
    const lastDone = {};
    lastStockRes.rows.forEach(r => { if (r.stock) lastDone[r.stock] = r.last_date; });
    // Apply active Workload Directive nudges — same targeted, capped nudge
    // auto-assign uses (see applyWorkloadNudge), kept consistent so this
    // preview matches what auto-assign will actually do. Since this endpoint
    // only looks at one stock, figure out each biased alias's ranking across
    // ALL their eligible stocks first, so the nudge only shows up here if
    // this happens to be one of their closest-to-due stocks. Never touches
    // real history.
    const realTodayIST_ca = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const workloadBiasMap_ca = await getWorkloadBiasMap(realTodayIST_ca);
    if (Object.keys(workloadBiasMap_ca).length) {
      const lastByEmpMap_ca = { [stock]: lastDone };
      const eligibleByAlias_ca = {};
      for (const biasedAlias of Object.keys(workloadBiasMap_ca)) {
        const poolR = await db.execute({ sql: 'SELECT stock_id FROM stock_assignments WHERE emp_alias = ?', args: [biasedAlias] });
        const ids = poolR.rows.map(r => r.stock_id);
        eligibleByAlias_ca[biasedAlias] = ids;
        await Promise.all(ids.filter(sid => sid !== stock).map(async sid => {
          if (!lastByEmpMap_ca[sid]) lastByEmpMap_ca[sid] = {};
          try {
            const r = await db.execute({ sql: `SELECT MAX(date) AS last_date FROM stock_${sid} WHERE stock = ? AND date < ?`, args: [biasedAlias, date] });
            lastByEmpMap_ca[sid][biasedAlias] = r.rows[0]?.last_date || undefined;
          } catch (_) {}
        }));
      }
      applyWorkloadNudge(lastByEmpMap_ca, a => eligibleByAlias_ca[a] || [], workloadBiasMap_ca, date);
    }
    const prevDaySet = new Set();
    pdStockRes.rows.forEach(r => { if (r.stock) prevDaySet.add(r.stock); });
    // prevDateStr can be "today" (no entries submitted yet) — fall back to the
    // planned assignment for this stock so the exclusion still has a signal.
    if (!pdStockRes.rows.length) {
      const pdAssignRes = await db.execute({ sql: 'SELECT DISTINCT emp_alias FROM assignment WHERE stock_id = ? AND date = ?', args: [stock, prevDateStr] });
      pdAssignRes.rows.forEach(r => { if (r.emp_alias) prevDaySet.add(r.emp_alias); });
    }

    // 5. Categorise each alias
    const available = [], busy = [], on_leave = [], disabled = [], on_reward = [];
    for (const alias of aliases) {
      const ld = lastDone[alias] || null;

      // Temporarily disabled — takes priority over every other status
      if (disabledSet.has(alias)) {
        disabled.push({ alias, last_done: ld });
        continue;
      }

      // Earned stock-duty-free reward day — same hard priority as disabled
      if (rewardSet.has(alias)) {
        on_reward.push({ alias, last_done: ld });
        continue;
      }

      // Already assigned to this stock on the target date
      if (alreadyBookedSet.has(alias)) {
        busy.push({ alias, busy_with: [bookedLabel], last_done: ld });
        continue;
      }

      // Leave check
      const lt = leaveMap.get(alias);
      if (lt && stockConflictsWithLeave(meta, lt)) {
        on_leave.push({ alias, leave_type: lt, last_done: ld });
        continue;
      }

      // Time-slot conflict check (other stocks only — self-conflict already handled above)
      const empOcc    = occupiedTimes[alias] || new Set();
      const hasConflict = meta.timing.length > 0 &&
        meta.timing.some(t => t !== 'any' && empOcc.has(t));
      if (hasConflict) {
        busy.push({ alias, busy_with: occupiedWith[alias] || [], last_done: ld });
        continue;
      }

      // Assigned/did this same stock yesterday → move to busy
      if (prevDaySet.has(alias)) {
        busy.push({ alias, busy_with: ['assigned yesterday'], last_done: ld });
        continue;
      }

      available.push({ alias, last_done: ld });
    }

    // Sort available: oldest last-done first (never-done = highest priority)
    available.sort((a, b) => {
      if (!a.last_done && !b.last_done) return a.alias.localeCompare(b.alias);
      if (!a.last_done) return -1;
      if (!b.last_done) return  1;
      if (a.last_done !== b.last_done) return a.last_done < b.last_done ? -1 : 1;
      return a.alias.localeCompare(b.alias);
    });

    res.json({ stock: label, available, busy, on_leave, disabled, on_reward });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Returns proposed daily staff assignments based on:
//   • Last-date history priority (who did it most recently)
//   • Time-slot conflict prevention (same person can't be in two simultaneous stocks)
//   • Group-letter soft constraint (same person avoids two stocks in same letter group)
//   • Day restrictions (PATHIRAM/SL/KOLUSU only on Tue/Fri)
//   • CASH and STEPS are omitted entirely
app.get('/api/auto-assign', async (req, res) => {
  // auto-assign.html (the only caller) is an OWNER-only page — enforce the
  // same server-side, since this also reseeds stock_assignments when empty
  // and advances every in-scope employee's streak as a side effect.
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const d   = new Date(date + 'T12:00:00');
    const dow = d.getDay();

    // 1. Eligible employees per stock  (from stock_assignments)
    //    If stock_assignments is empty (e.g. after clear-all), auto-reseed from INITIAL_ASSIGNMENTS
    let asgnCheck = await db.execute('SELECT COUNT(*) as n FROM stock_assignments');
    if (Number(asgnCheck.rows[0].n) === 0) {
      console.log('⚠️  stock_assignments empty — reseeding from INITIAL_ASSIGNMENTS');
      for (const emp of INITIAL_ASSIGNMENTS) {
        for (const sid of emp.stocks) {
          await db.execute({
            sql: 'INSERT OR IGNORE INTO stock_assignments (stock_id, emp_alias) VALUES (?, ?)',
            args: [sid, emp.alias],
          });
        }
      }
    }

    const asgn = await db.execute('SELECT stock_id, emp_alias FROM stock_assignments ORDER BY emp_alias');
    const byStock = {};
    asgn.rows.forEach(r => {
      if (!byStock[r.stock_id]) byStock[r.stock_id] = [];
      byStock[r.stock_id].push(r.emp_alias);
    });

    // Active ticket-skips (see ticket_skips) — an alias who spent their skip
    // ticket on a stock must never be proposed for it in any phase below,
    // until every other staff member on that stock's roster has had a turn
    // (tracked only against real saves — see PUT /api/assignment).
    const ticketSkipMap = {}; // sid -> Set<alias>
    try {
      const skipRes = await db.execute('SELECT alias, stock_id FROM ticket_skips WHERE active = 1');
      skipRes.rows.forEach(r => {
        if (!ticketSkipMap[r.stock_id]) ticketSkipMap[r.stock_id] = new Set();
        ticketSkipMap[r.stock_id].add(r.alias);
      });
    } catch (_) {}

    // City category per employee (alias) — used by SAME_CITY_STOCKS below
    const cityByAlias = {};
    const cityRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias, COALESCE(city_category,'IN_CITY') AS city_category FROM employees");
    cityRes.rows.forEach(r => { cityByAlias[r.alias] = r.city_category; });

    // 2. Each eligible employee's personal last-done date per stock (before the target date).
    //    Uses only actual submitted entries (stock_* tables) as the source of truth for
    //    rotation priority. Planned assignments are only used for same-day conflict
    //    detection and yesterday's exclusion — not for advancing rotation history.
    const lastByEmp = {};
    STOCK_CATEGORIES.forEach(cat => { lastByEmp[cat.id] = {}; });
    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute({
          sql:  `SELECT stock, MAX(date) AS last_date FROM stock_${cat.id} WHERE date < ? GROUP BY stock`,
          args: [date],
        });
        r.rows.forEach(row => { if (row.stock) lastByEmp[cat.id][row.stock] = row.last_date; });
      } catch (_) {}
    }));

    // Snapshot the REAL (unbiased) last-done dates before the workload nudge
    // below mutates lastByEmp for sorting — this is what gets shown to the
    // owner as a "last done" hint in the dropdown, so a workload nudge never
    // leaks a fake shifted date into the UI.
    const realLastDone = {};
    STOCK_CATEGORIES.forEach(cat => { realLastDone[cat.id] = { ...lastByEmp[cat.id] }; });

    // 2b. Apply any active Workload Directive nudges — shifts the effective
    // last-done date used for sorting only, and only for a capped number of
    // this person's already-closest-to-due stocks (see applyWorkloadNudge),
    // so an "increase" reads as a little more work quietly, not everything
    // at once. Never touches real history, and never overrides
    // leave/conflict/day-restriction hard rules.
    const realTodayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const workloadBiasMap = await getWorkloadBiasMap(realTodayIST);
    const pinnedMap = await getPinnedMap(realTodayIST);
    const appliedNudges = applyWorkloadNudge(
      lastByEmp,
      alias => STOCK_CATEGORIES.filter(cat => (byStock[cat.id] || []).includes(alias)).map(cat => cat.id),
      workloadBiasMap,
      date
    );
    const nudgedMap = {}; // sid -> { alias -> 'increase'|'decrease' }
    appliedNudges.forEach(({ sid, alias, direction }) => {
      if (!nudgedMap[sid]) nudgedMap[sid] = {};
      nudgedMap[sid][alias] = direction;
    });

    // Advance every in-scope employee's Mark Done streak up through
    // yesterday, then release any earned-but-queued reward whose turn has
    // come per the round-robin fairness gate — see rollForwardStreak /
    // releasePendingRewards. Runs once per generation click so a reward
    // earned overnight (or released just now by this very pass) is already
    // reflected in rewardExclSet below.
    try {
      const inScopeRes = await db.execute('SELECT emp_alias, COUNT(*) AS n FROM stock_assignments GROUP BY emp_alias');
      const inScopeAliases = inScopeRes.rows.filter(r => Number(r.n) >= IN_SCOPE_MIN_STOCKS).map(r => r.emp_alias);
      await Promise.all(inScopeAliases.map(a => rollForwardStreak(a)));
      await releasePendingRewards(date);
    } catch (_) {}

    // 3. Fetch employees on leave for this date (with leave_type for half-day support)
    //    onLeaveMap: alias → leave_type ('FULL'|'HALF_AM'|'HALF_PM')
    let onLeaveMap = new Map();
    // Employees on an earned stock-duty-free reward day — kept as a separate
    // set rather than folded into onLeaveMap, since onLeaveMap's values are
    // leave_type strings consumed by stockConflictsWithLeave and a reward day
    // has no such nuance (always a full-day exclusion). Same hard strength
    // as on-leave/disabled everywhere it's checked below.
    let rewardExclSet = new Set();
    try {
      const lr = await db.execute({
        sql:  "SELECT emp_alias, COALESCE(leave_type,'FULL') AS leave_type FROM leaves WHERE date = ?",
        args: [date],
      });
      lr.rows.forEach(r => onLeaveMap.set(r.emp_alias, r.leave_type));

      // Temporarily disabled employees are excluded exactly like a full-day leave
      const disabledRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE is_active = 0");
      disabledRes.rows.forEach(r => onLeaveMap.set(r.alias, 'FULL'));

      const rewardRes = await db.execute({ sql: 'SELECT alias FROM reward_days WHERE reward_date = ?', args: [date] });
      rewardExclSet = new Set(rewardRes.rows.map(r => r.alias));

      if (onLeaveMap.size > 0) {
        const display = [...onLeaveMap.entries()].map(([a,t]) => t === 'FULL' ? a : `${a}(${t})`).join(', ');
        console.log(`🏖️  On leave for ${date}:`, display);
      }
      if (rewardExclSet.size > 0) {
        console.log(`🎁 Reward day for ${date}:`, [...rewardExclSet].join(', '));
      }
    } catch (_) {}

    // 3b. Fetch previous day's leave AND assignments
    //     - prev-day leave: used to exclude employees from morning_cleaning
    //       (if they were absent in the PM yesterday, they can't do early morning today)
    //     - prev-day assignments: same-stock consecutive-day exclusion
    const prevDateStr = (() => {
      const p = new Date(d.getTime() - 86400000);
      return p.getFullYear() + '-' +
        String(p.getMonth() + 1).padStart(2, '0') + '-' +
        String(p.getDate()).padStart(2, '0');
    })();
    // Employees absent in PM yesterday → can't open shop / do morning_cleaning today
    let absentPmPrevDay = new Set();
    try {
      const lr2 = await db.execute({
        sql:  "SELECT emp_alias, COALESCE(leave_type,'FULL') AS leave_type FROM leaves WHERE date = ?",
        args: [prevDateStr],
      });
      lr2.rows.forEach(r => {
        // FULL or HALF_PM → absent in the evening yesterday → exclude from morning today
        if (r.leave_type === 'FULL' || r.leave_type === 'HALF_PM') absentPmPrevDay.add(r.emp_alias);
      });
    } catch (_) {}

    // Yesterday's "did this stock" set: actual submitted entries (stock_*
    // tables) are the source of truth whenever they exist — a plan in
    // `assignment` that a different person's entry has since overridden must
    // never count. But prevDateStr can be "today" relative to the date being
    // generated (e.g. generating tomorrow's schedule before today's entries
    // are all submitted), so for any stock with NO entry recorded yet for
    // that date, fall back to the `assignment` plan as the best available
    // signal instead of treating it as if nobody's doing it at all.
    const prevDay = {}; // { stock_id: Set<alias> }
    const prevDayHasEntry = new Set(); // stock_ids that have at least one real entry for prevDateStr
    // stock_* tables — actual submitted entries for previous day
    // Query each table individually so one missing/broken table never kills the rest
    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute({
          sql:  `SELECT stock FROM stock_${cat.id} WHERE date = ?`,
          args: [prevDateStr],
        });
        if (r.rows.length) prevDayHasEntry.add(cat.id);
        r.rows.forEach(row => {
          if (!row.stock) return;
          if (!prevDay[cat.id]) prevDay[cat.id] = new Set();
          prevDay[cat.id].add(row.stock);
        });
      } catch (_) {}
    }));
    // Fallback: stocks with no entry recorded yet for prevDateStr use the
    // planned assignment instead, so a not-yet-entered "today" still excludes
    // its planned doer from tomorrow's same stock.
    try {
      const ar = await db.execute({ sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ?', args: [prevDateStr] });
      ar.rows.forEach(r => {
        if (prevDayHasEntry.has(r.stock_id)) return; // real entry already recorded — trust that instead
        if (!prevDay[r.stock_id]) prevDay[r.stock_id] = new Set();
        prevDay[r.stock_id].add(r.emp_alias);
      });
    } catch (_) {}

    // DEBUG — log morning_cleaning prevDay so we can see if it's populated
    console.log(`[AUTO-ASSIGN] date=${date} prevDate=${prevDateStr}`);
    console.log(`[AUTO-ASSIGN] prevDay morning_cleaning:`, prevDay['morning_cleaning'] ? [...prevDay['morning_cleaning']] : 'EMPTY');
    console.log(`[AUTO-ASSIGN] byStock morning_cleaning:`, byStock['morning_cleaning'] || []);

    // 3c. Rows that already exist in `assignment` for the TARGET date itself —
    // e.g. added manually via SQL Editor, or left over from a previous partial
    // save. These are treated as already-decided facts: the algorithm must not
    // ignore them, double-book that person into a time-conflicting stock, or
    // move them during the load-balance pass.
    const existingToday = {}; // stock_id → emp_alias[]
    try {
      const er = await db.execute({
        sql:  'SELECT stock_id, emp_alias FROM assignment WHERE date = ?',
        args: [date],
      });
      er.rows.forEach(r => {
        if (!existingToday[r.stock_id]) existingToday[r.stock_id] = [];
        existingToday[r.stock_id].push(r.emp_alias);
      });
    } catch (_) {}

    // 4. Assignment algorithm
    const assignments   = {};
    const skipped       = [];
    const usedTimes     = {}; // alias → Set<slot>
    const usedGroups    = {}; // alias → Set<groupLetter>
    const dailyCount    = {}; // alias → stocks assigned so far today (load balancing)
    const targetDay     = new Date(date + 'T12:00:00');
    const priorityOrder = {}; // sid → [alias,...] pure date-rotation order (sent to client for soft-constraint UI)
    const reasons       = {}; // sid → { alias → human-readable reason this person was picked }
    const setReason = (sid, alias, text) => { if (!reasons[sid]) reasons[sid] = {}; reasons[sid][alias] = text; };

    // Would putting `alias` on `sid` break the whole-day rule (see
    // ALL_DAY_STOCKS) against anything they already hold today — picked
    // live in `assignments` or pre-saved in existingToday?
    const allDayClash = (sid, alias) => {
      if (ALL_DAY_COMPATIBLE.has(sid)) return false;
      const clashes = ([s, list]) => s !== sid && !ALL_DAY_COMPATIBLE.has(s) &&
        (ALL_DAY_STOCKS.has(sid) || ALL_DAY_STOCKS.has(s)) &&
        Array.isArray(list) && list.includes(alias);
      return Object.entries(assignments).some(clashes) || Object.entries(existingToday).some(clashes);
    };

    // Pre-commit existingToday's time/group slots up front (before any stock is
    // processed) so a manual entry for a stock processed LATER in orderedCats
    // still blocks that person from being picked into a conflicting stock
    // processed EARLIER. dailyCount is intentionally left untouched here — it
    // gets incremented once, naturally, when each stock's own commit step below
    // iterates its (now-seeded) `picked` list.
    Object.entries(existingToday).forEach(([sid, aliasesForStock]) => {
      const m = STOCK_META[sid];
      if (!m) return;
      aliasesForStock.forEach(alias => {
        if (!usedTimes[alias])  usedTimes[alias]  = new Set();
        if (!usedGroups[alias]) usedGroups[alias] = new Set();
        m.timing.forEach(t => { if (t !== 'any') usedTimes[alias].add(t); });
        if (m.group) usedGroups[alias].add(m.group);
      });
    });

    // Process morning_cleaning first so its 3 assignees have higher daily counts
    // before the rest of the stocks are distributed — prevents them from accumulating more.
    // Whole-day stocks (CASH) go right after, so their pick is locked out of
    // every later stock instead of being chosen from whoever is still free.
    const orderedCats = [
      ...STOCK_CATEGORIES.filter(c => c.id === 'morning_cleaning' && !INACTIVE_STOCKS.has(c.id)),
      ...STOCK_CATEGORIES.filter(c => ALL_DAY_STOCKS.has(c.id) && !INACTIVE_STOCKS.has(c.id)),
      ...STOCK_CATEGORIES.filter(c => c.id !== 'morning_cleaning' && !ALL_DAY_STOCKS.has(c.id) && !INACTIVE_STOCKS.has(c.id)),
    ];

    for (const cat of orderedCats) {
      const sid  = cat.id;
      const meta = STOCK_META[sid];
      if (!meta) continue;
      if (meta.skip && !autoFillEnabled(sid)) { assignments[sid] = null; continue; } // CASH / STEPS / CHITTAI with auto-fill off

      // Day restriction check
      if (meta.days && !meta.days.includes(dow)) {
        skipped.push(sid);
        assignments[sid] = [];
        continue;
      }

      const count = ENTRY_COUNTS[sid] || 1;

      // Base: exclude employees whose leave conflicts with this stock's timing
      let allEligible = (byStock[sid] || []).filter(a => {
        if (rewardExclSet.has(a)) return false;        // stock-duty-free reward day — hard exclude
        if (ticketSkipMap[sid]?.has(a)) return false;   // spent a skip ticket on this stock — hard exclude
        const lt = onLeaveMap.get(a);
        if (!lt) return true;                          // not on leave
        return !stockConflictsWithLeave(meta, lt);     // only exclude if timing overlaps absent half
      });

      // Morning cleaning / shop_opening: also exclude employees absent in PM yesterday
      // (they weren't there for closing, so they can't do early-morning tasks today)
      if (sid === 'morning_cleaning' || sid === 'shop_opening') {
        const withoutPrevAbsent = allEligible.filter(a => !absentPmPrevDay.has(a));
        if (withoutPrevAbsent.length >= count) allEligible = withoutPrevAbsent;
      }

      const empDates = lastByEmp[sid] || {};

      // Hard-exclude anyone who did THIS stock within the last
      // MIN_REPEAT_GAP_DAYS days, not just "not yesterday" — see the
      // constant's comment for why the narrower rule wasn't enough.
      // empDates only knows about actual *submitted* entries though, so it's
      // blind to "today" when generating tomorrow's schedule before today's
      // Stock Entry has been submitted — prevDay[sid] covers exactly that
      // gap (real entry if one exists yet, else the planned assignment), so
      // both signals combine here. Only fall back to the full pool if no
      // one else exists at all.
      const minGapCutoff = shiftDateStr(date, -MIN_REPEAT_GAP_DAYS);
      const yesterdaySet  = prevDay[sid] || new Set();
      const withoutRecent = allEligible.filter(a => {
        const last = empDates[a];
        const recentActual = last && last >= minGapCutoff;
        return !recentActual && !yesterdaySet.has(a);
      });
      let eligible = withoutRecent.length > 0 ? withoutRecent : allEligible;

      // Conflict check: exclude employees already assigned to a conflicting stock today
      const conflictIds = STOCK_CONFLICTS[sid];
      if (conflictIds?.size) {
        const conflictBusy = new Set();
        for (const cid of conflictIds) (assignments[cid] || []).forEach(a => conflictBusy.add(a));
        const withoutConflict = eligible.filter(a => !conflictBusy.has(a));
        if (withoutConflict.length >= count) eligible = withoutConflict;
      }

      // Sort by three keys:
      //   1. Last-done date (PRIMARY) — whoever did this stock longest ago wins.
      //   2. Group letter (TIEBREAK) — when dates tie, prefer someone without
      //      a same-group stock today. Only a tiebreak, never a skip: skipping
      //      the most-overdue person for it handed repeat turns to people who'd
      //      done the stock more recently (full-rotation rule).
      //   3. Daily load (TIEBREAK) — fewer stocks today wins.
      const groupClash = a => (meta.group && (usedGroups[a] || new Set()).has(meta.group)) ? 1 : 0;
      const sorted = [...eligible].sort((a, b) => {
        const da = empDates[a];
        const db = empDates[b];
        const ca = dailyCount[a] || 0;
        const cb = dailyCount[b] || 0;

        // 1. Primary: never done → highest priority
        if (!da && db)  return -1;
        if (da  && !db) return  1;

        // 2. Both have dates: older date first
        if (da && db && da !== db) return da < db ? -1 : 1;

        // 3. Same date (or both never done): group, then daily count
        if (groupClash(a) !== groupClash(b)) return groupClash(a) - groupClash(b);
        if (ca !== cb) return ca - cb;
        return a.localeCompare(b);
      });

      // Date-only rotation order for client-side soft-constraint display
      // (pure rotation: who did it longest ago = index 0; ignores daily-load scoring)
      priorityOrder[sid] = [...eligible].sort((a, b) => {
        const da = empDates[a], db = empDates[b];
        if (!da && !db) return a.localeCompare(b);
        if (!da) return -1;
        if (!db) return  1;
        return da < db ? -1 : da > db ? 1 : a.localeCompare(b);
      });

      // Fill slots — pass 1: respect group constraint; pass 2 (fallback): ignore it
      const picked    = [];
      const pickedSet = new Set(); // fast dedup guard — same person never fills two slots

      // Rows that already exist for this stock+date (manually entered via SQL
      // Editor, or a previous partial save) are authoritative — keep them and
      // only fill whatever slots remain. Exception: a full-day leave or a
      // disabled employee (onLeaveMap 'FULL') is a hard unavailability that
      // didn't necessarily exist when that row was saved — e.g. the person
      // got disabled afterward — so a stale pick like that must not survive
      // into a regenerate.
      (existingToday[sid] || []).forEach(alias => {
        if (picked.length >= count || pickedSet.has(alias)) return;
        if (onLeaveMap.get(alias) === 'FULL' || rewardExclSet.has(alias)) return;
        picked.push(alias);
        pickedSet.add(alias);
        setReason(sid, alias, 'Already saved for this date');
      });

      // Forced day-of-week: place the named employee first if eligible and not on leave
      const forcedAlias = RULES_ENABLED.forced_sunday_opener !== false ? (FORCED_DOW[sid] || {})[dow] : null;
      if (forcedAlias && eligible.includes(forcedAlias) && picked.length < count && !pickedSet.has(forcedAlias)) {
        picked.push(forcedAlias);
        pickedSet.add(forcedAlias);
        setReason(sid, forcedAlias, `Always does this on ${DAY_NAMES[dow]}`);
      }

      // Pin directives: force in whoever's pinned to this stock via the
      // Workload Directive box — same hard rules still apply (eligible pool,
      // leave, time conflict, same-city-only stocks), it just skips rotation.
      for (const alias of (pinnedMap[sid] || [])) {
        if (picked.length >= count || pickedSet.has(alias)) continue;
        if (!eligible.includes(alias)) continue;
        const empT = usedTimes[alias] || new Set();
        if (meta.timing.some(t => t !== 'any' && empT.has(t))) continue;
        if (allDayClash(sid, alias)) continue;
        if (sameCityRuleActive(sid) && picked.length > 0) {
          const anchorCity = cityByAlias[picked[0]] || 'IN_CITY';
          if ((cityByAlias[alias] || 'IN_CITY') !== anchorCity) continue;
        }
        picked.push(alias);
        pickedSet.add(alias);
        setReason(sid, alias, 'Pinned by workload directive');
      }
      // Daily cap with due-guard: someone already holding DAILY_CAP stocks
      // today is passed over, but only in favour of a person who is properly
      // due (waited at least cycleGapDays for this stock, or never done it).
      // If the next person isn't due yet, the capped person keeps it as an
      // extra — so the cap never cascades down to someone who did it recently.
      const gapNeed  = cycleGapDays(allEligible.length, count, sid);
      const isDue    = a => !empDates[a] || Math.round((targetDay - new Date(empDates[a] + 'T12:00:00')) / 86400000) >= gapNeed;
      const timeFree = a => !meta.timing.some(t => t !== 'any' && (usedTimes[a] || new Set()).has(t));
      const capWait  = []; // capped people passed over, in rotation order
      const seq = [...sorted];
      // Group letter is handled in `sorted` above as a date-tie tiebreak only.
      for (let i = 0; i < seq.length; i++) {
        let alias = seq[i];
        if (picked.length >= count) break;
        if (pickedSet.has(alias)) continue;           // already picked for this stock
        if ((dailyCount[alias] || 0) >= DAILY_CAP && timeFree(alias)) { capWait.push(alias); continue; }
        if (capWait.length && timeFree(alias) && !isDue(alias)) {
          alias = capWait.shift(); // next in line isn't due yet — capped person keeps it
          i--;                     // re-check seq[i] for the next slot
        }
        // Hard constraint: time conflict
        const empT = usedTimes[alias]  || new Set();
        if (meta.timing.some(t => t !== 'any' && empT.has(t))) continue;
        // Hard constraint: whole-day stock (CASH) vs anything else but morning cleaning
        if (allDayClash(sid, alias)) continue;
        // Hard constraint: same-city-only stocks — every slot must match the
        // city category of whoever is already picked (never a mix)
        if (sameCityRuleActive(sid) && picked.length > 0) {
          const anchorCity = cityByAlias[picked[0]] || 'IN_CITY';
          if ((cityByAlias[alias] || 'IN_CITY') !== anchorCity) continue;
        }
        picked.push(alias);
        pickedSet.add(alias);
        if (nudgedMap[sid]?.[alias] === 'increase') {
          // A "decrease" nudge pushes them later, not earlier — it never
          // explains a pick, so only "increase" is worth surfacing here.
          setReason(sid, alias, 'Workload directive: bumped up here');
        } else if (!empDates[alias]) {
          setReason(sid, alias, 'Never done this stock before');
        } else {
          setReason(sid, alias, `Longest since last done (${empDates[alias]})`);
        }
      }
      // Nobody else could take the remaining slots — capped people fill them.
      while (picked.length < count && capWait.length) {
        const alias = capWait.shift();
        if (pickedSet.has(alias)) continue;
        if (allDayClash(sid, alias)) continue;
        if (sameCityRuleActive(sid) && picked.length > 0 &&
            (cityByAlias[alias] || 'IN_CITY') !== (cityByAlias[picked[0]] || 'IN_CITY')) continue;
        picked.push(alias);
        pickedSet.add(alias);
        setReason(sid, alias, empDates[alias] ? `Longest since last done (${empDates[alias]})` : 'Never done this stock before');
      }

      // Commit time, group, and daily-count for assigned employees
      for (const alias of picked) {
        if (!usedTimes[alias])  usedTimes[alias]  = new Set();
        if (!usedGroups[alias]) usedGroups[alias] = new Set();
        meta.timing.forEach(t => { if (t !== 'any') usedTimes[alias].add(t); });
        if (meta.group) usedGroups[alias].add(meta.group);
        dailyCount[alias] = (dailyCount[alias] || 0) + 1; // track load for balancing
      }

      assignments[sid] = picked;
    }

    // ── Phase 2: Load-Balance Pass ──────────────────────────────────────────────
    // After the initial assignment, if any employee has significantly more stocks
    // than the daily average, redistribute their excess to the next eligible person
    // who has done that stock least recently (or never) and has fewer tasks today.
    {
      // Denominator: everyone who could actually receive a stock today (eligible
      // for at least one stock, not on full-day leave/disabled) — not just those
      // Phase 1 happened to already assign. Using only already-assigned people
      // here would inflate the average (and the threshold below) whenever some
      // eligible staff ended up with nothing in Phase 1.
      const availableStaff = new Set();
      Object.values(byStock).forEach(list => list.forEach(a => {
        if (onLeaveMap.get(a) !== 'FULL' && !rewardExclSet.has(a)) availableStaff.add(a);
      }));
      const activeCount = availableStaff.size;
      const totalCount  = Object.values(dailyCount).reduce((s, n) => s + n, 0);
      const avgLoad     = activeCount > 0 ? totalCount / activeCount : 0;
      // Threshold: cap at ceil(avg) stocks per person (e.g. avg=1.58 → max=2).
      // Anyone above that gives up the excess to whoever's eligible, still under
      // the average, and longest overdue for that stock — date priority (below)
      // still decides WHO receives it; this only decides WHO must give one up.
      const maxAllowed  = Math.max(1, Math.ceil(avgLoad));

      // Rebuild actual time-slot usage from the current live assignments array
      const getUsedTimes = () => {
        const times = {};
        for (const [sid, picked] of Object.entries(assignments)) {
          if (!picked || !picked.length) continue;
          const m = STOCK_META[sid];
          if (!m) continue;
          for (const a of picked) {
            if (!times[a]) times[a] = new Set();
            m.timing.forEach(t => { if (t !== 'any') times[a].add(t); });
          }
        }
        return times;
      };

      for (let iter = 0; iter < 5; iter++) {
        // Find employees over the allowed threshold, most-loaded first
        const overloaded = Object.entries(dailyCount)
          .filter(([, n]) => n > maxAllowed)
          .sort(([, a], [, b]) => b - a);
        if (!overloaded.length) break;

        let anyMoved = false;
        const curTimes = getUsedTimes();

        for (const [alias] of overloaded) {
          if ((dailyCount[alias] || 0) <= maxAllowed) continue;

          // All stocks currently held by this employee
          const myStocks = Object.entries(assignments)
            .filter(([, picked]) => Array.isArray(picked) && picked.includes(alias))
            .map(([sid]) => sid);

          // Guarantee exactly one never-done pick survives this pass — the
          // first one Phase 1 gave them for actually never having done it
          // (see the "Never done this stock before" reason set there).
          // Protecting ALL of a brand-new employee's never-done picks would
          // let them monopolize every stock they're eligible for (nothing
          // to redistribute since everything of theirs would look
          // "protected"); protecting just one still ends the "assigned then
          // immediately taken back, forever" cycle without that risk.
          const protectedNeverDoneStock = myStocks.find(sid => reasons[sid]?.[alias] === 'Never done this stock before') || null;

          // Same idea for "more than 3 days overdue": protect only the
          // SINGLE most-overdue stock they hold, not every stock that
          // happens to clear the 3-day bar. Someone who's been on leave (or
          // otherwise skipped) for a while can end up overdue for several
          // categories at once — protecting all of them unconditionally is
          // exactly how one person ends up holding 5 stocks while ten
          // others hold zero. One protected pick still ends the "keeps
          // getting bumped off their most-overdue stock forever" problem;
          // the rest stay fair game for redistribution.
          let protectedOverdueStock = null;
          let mostDaysOverdue = 3;
          for (const sid of myStocks) {
            if (sid === protectedNeverDoneStock) continue;
            const lastDone = (lastByEmp[sid] || {})[alias];
            if (!lastDone) continue;
            const daysSince = Math.round((targetDay - new Date(lastDone + 'T12:00:00')) / 86400000);
            if (daysSince > mostDaysOverdue) { mostDaysOverdue = daysSince; protectedOverdueStock = sid; }
          }

          for (const sid of myStocks) {
            if ((dailyCount[alias] || 0) <= maxAllowed) break;

            // Morning cleaning is locked in during Phase 1 (processed first,
            // on purpose, so its 3 assignees carry a higher daily count into
            // the rest of the run) — the load-balance pass must never undo
            // that by evicting someone from it later.
            if (sid === 'morning_cleaning') continue;

            // Never move a forced day-of-week assignment
            const forcedToday = RULES_ENABLED.forced_sunday_opener !== false ? (FORCED_DOW[sid] || {})[dow] : null;
            if (forcedToday && alias === forcedToday) continue;

            // Never move a pre-existing assignment row (manually entered via
            // SQL Editor, or already saved) — it's a committed fact, not a pick.
            if ((existingToday[sid] || []).includes(alias)) continue;

            const m        = STOCK_META[sid];
            if (!m) continue;
            const empDates = lastByEmp[sid] || {};

            // Their one protected never-done pick and one protected
            // most-overdue pick (see above) are exempt from eviction —
            // everything else they hold is fair game once they're over the
            // daily cap, however overdue it individually looks.
            if (sid === protectedNeverDoneStock || sid === protectedOverdueStock) continue;
            // On-leave/disabled must never be pulled in as a load-balance
            // replacement — byStock is the raw permission pool and doesn't
            // know about leave or disabled status on its own.
            const poolBase = (byStock[sid] || []).filter(a => {
              if (rewardExclSet.has(a)) return false;
              if (ticketSkipMap[sid]?.has(a)) return false; // spent a skip ticket on this stock
              const lt = onLeaveMap.get(a);
              return !lt || !stockConflictsWithLeave(m, lt);
            });
            // Date priority is the hard rule, not "too many stocks" — never
            // swap in someone who did this exact stock within the last
            // MIN_REPEAT_GAP_DAYS days just because they're free today.
            // Only fall back to allowing it if literally everyone eligible
            // is within that window (matches the same fallback the initial
            // pick uses) — otherwise a load-balance swap could reintroduce
            // the same short-cycle repeat Phase 1 was just made to avoid.
            // Same actual-entries-plus-yesterday-plan combo as Phase 1's
            // pick, so a load-balance swap can't reintroduce a same-day/
            // not-yet-entered repeat that the initial pick already avoided.
            // Stricter than Phase 1's MIN_REPEAT_GAP_DAYS: the replacement must
            // be genuinely due (most of a full rotation since their last turn,
            // see cycleGapDays). If nobody is, the stock stays with the
            // overloaded person — rotation fairness outranks load balance.
            // Exception: someone carrying QUEUE_JUMP_MIN_LOAD+ stocks may hand
            // it to the next in line under the plain MIN_REPEAT_GAP_DAYS bar —
            // the oldest-first sort below already makes that the fairest pick.
            const overloadedHard = (dailyCount[alias] || 0) >= QUEUE_JUMP_MIN_LOAD;
            const gapDays        = overloadedHard ? MIN_REPEAT_GAP_DAYS : cycleGapDays(poolBase.length, ENTRY_COUNTS[sid] || 1, sid);
            const gapCutoff      = shiftDateStr(date, -gapDays);
            const yesterdaySet   = prevDay[sid] || new Set();
            const pool = poolBase.filter(a => {
              const last = empDates[a];
              const recentActual = last && last >= gapCutoff;
              return !recentActual && !yesterdaySet.has(a);
            });

            // Find the best replacement: eligible, no time clash, strictly fewer tasks today
            const replacement = pool
              .filter(a => {
                if (a === alias) return false;
                // Full-rotation rule: never hand the stock to someone who did
                // it more recently than the person losing it — a repeat turn
                // ahead of someone still waiting — unless the person losing it
                // already carries QUEUE_JUMP_MIN_LOAD+ stocks today. The sort
                // below then gives it to the next in line.
                if (!hasWaitedAtLeastAsLong(empDates[a], empDates[alias]) &&
                    (dailyCount[alias] || 0) < QUEUE_JUMP_MIN_LOAD) return false;
                // Already occupying another slot of this same stock
                if ((assignments[sid] || []).includes(a)) return false;
                // Hard time conflict
                const empT = curTimes[a] || new Set();
                if (m.timing.some(t => t !== 'any' && empT.has(t))) return false;
                // Hard constraint: whole-day stock (CASH)
                if (allDayClash(sid, a)) return false;
                // Hard constraint: same-city-only stocks — replacement must match
                // the city category of whoever else remains on this stock
                if (sameCityRuleActive(sid)) {
                  const others = (assignments[sid] || []).filter(x => x !== alias);
                  if (others.length) {
                    const anchorCity = cityByAlias[others[0]] || 'IN_CITY';
                    if ((cityByAlias[a] || 'IN_CITY') !== anchorCity) return false;
                  }
                }
                // Only replace with someone who has fewer tasks than the overloaded person
                return (dailyCount[a] || 0) < (dailyCount[alias] || 0);
              })
              .sort((a, b) => {
                const da = empDates[a], db = empDates[b];
                const ca = dailyCount[a] || 0, cb = dailyCount[b] || 0;
                // 1. Never done → highest rotation priority
                if (!da && db)  return -1;
                if (da  && !db) return  1;
                // 2. Both never done → fewest tasks today wins
                if (!da && !db) return ca !== cb ? ca - cb : a.localeCompare(b);
                // 3. Older last-done date first
                if (da !== db) return da < db ? -1 : 1;
                // 4. Same date → fewest tasks today
                return ca !== cb ? ca - cb : a.localeCompare(b);
              })[0];

            if (!replacement) continue;

            // Perform the swap
            const idx = assignments[sid].indexOf(alias);
            if (idx === -1) continue;
            assignments[sid][idx] = replacement;
            if (reasons[sid]) delete reasons[sid][alias];
            setReason(sid, replacement, `Load-balanced in — ${alias} had too many stocks today`);

            // Update daily load counts
            dailyCount[alias]       = (dailyCount[alias]       || 0) - 1;
            dailyCount[replacement] = (dailyCount[replacement] || 0) + 1;

            // Add replacement's new time-slots to curTimes so later iterations
            // correctly detect conflicts (alias's freed slots stay — conservative)
            if (!curTimes[replacement]) curTimes[replacement] = new Set();
            m.timing.forEach(t => { if (t !== 'any') curTimes[replacement].add(t); });

            anyMoved = true;
          }
        }
        if (!anyMoved) break; // nothing moved this iteration — stop early
      }
    }
    // ── End Load-Balance Pass ───────────────────────────────────────────────────

    // ── Phase 3: Ladies Coverage Pass ───────────────────────────────────────────
    // Guarantee every active female employee gets at least one stock today.
    // Date rule is first priority: this pass only ever places someone into a
    // stock that's already open for today (survived the day-restriction check
    // above) — it never overrides STOCK_META.days. Works purely by swapping —
    // never by adding an extra slot — so ENTRY_COUNTS per stock is untouched,
    // and only recruits a donor who still keeps at least one stock afterward,
    // so this pass can never create a new gap while closing another.
    if (RULES_ENABLED.ladies_full_coverage !== false) {
      const femaleRes = await db.execute(
        "SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE COALESCE(is_active,1) = 1 AND gender = 'FEMALE'"
      );
      const openStockIds = STOCK_CATEGORIES
        .filter(cat => !INACTIVE_STOCKS.has(cat.id))
        .map(cat => cat.id)
        .filter(sid => !skipped.includes(sid))            // never a day-restricted stock
        .filter(sid => Array.isArray(assignments[sid]));  // survived the skip check above

      // Donor supply is limited and can run out mid-pass (see the "still
      // uncovered" cases below) — when it does, whoever has gone longest
      // without ANY stock at all (oldest overall last-worked date, never-
      // worked-at-all first) must be tried before someone who worked more
      // recently, not whichever alias the DB happened to list first.
      const overallLastWorked = alias => {
        let latest = null;
        STOCK_CATEGORIES.forEach(cat => {
          const dt = realLastDone[cat.id]?.[alias];
          if (dt && (!latest || dt > latest)) latest = dt;
        });
        return latest; // null = never done anything on record
      };
      const candidates = femaleRes.rows
        .map(r => r.alias)
        .filter(alias => onLeaveMap.get(alias) !== 'FULL' && !rewardExclSet.has(alias)) // not working at all today
        .filter(alias => (dailyCount[alias] || 0) === 0) // already has something → skip
        .sort((a, b) => {
          const da = overallLastWorked(a), db_ = overallLastWorked(b);
          if (!da && db_) return -1;       // never worked at all → highest priority
          if (da && !db_) return 1;
          if (!da && !db_) return 0;
          return da < db_ ? -1 : da > db_ ? 1 : 0; // older date first
        });

      // Is `alias` the next in line for `sid` once `donor` gives it up — i.e.
      // nobody else who could take it right now (available, under
      // QUEUE_JUMP_MIN_LOAD stocks, no time clash, outside the repeat gap,
      // same city where required) has waited longer for it than she has?
      const isNextInLine = (sid, alias, donor) => {
        const m = STOCK_META[sid];
        const sidDates = lastByEmp[sid] || {};
        const gapCutoff = shiftDateStr(date, -MIN_REPEAT_GAP_DAYS);
        const remaining = (assignments[sid] || []).filter(a => a !== donor);
        const anchorCity = sameCityRuleActive(sid) && remaining.length ? (cityByAlias[remaining[0]] || 'IN_CITY') : null;
        const busyAt = {};
        for (const [s, picked] of Object.entries(assignments)) {
          (picked || []).forEach(a => {
            if (!busyAt[a]) busyAt[a] = new Set();
            (STOCK_META[s]?.timing || []).forEach(t => { if (t !== 'any') busyAt[a].add(t); });
          });
        }
        return !(byStock[sid] || []).some(q => {
          if (q === alias || remaining.includes(q) || q === donor) return false;
          if (rewardExclSet.has(q) || ticketSkipMap[sid]?.has(q)) return false;
          const lt = onLeaveMap.get(q);
          if (lt && stockConflictsWithLeave(m, lt)) return false;
          if ((dailyCount[q] || 0) >= QUEUE_JUMP_MIN_LOAD) return false;
          if (m.timing.some(t => t !== 'any' && busyAt[q]?.has(t))) return false;
          if ((sidDates[q] && sidDates[q] >= gapCutoff) || prevDay[sid]?.has(q)) return false;
          if (anchorCity && (cityByAlias[q] || 'IN_CITY') !== anchorCity) return false;
          return !hasWaitedAtLeastAsLong(sidDates[alias], sidDates[q]); // q waited strictly longer
        });
      };

      for (const alias of candidates) {
        const eligibleOpen = openStockIds.filter(sid => {
          if (!(byStock[sid] || []).includes(alias)) return false;
          if (ticketSkipMap[sid]?.has(alias)) return false; // spent a skip ticket on this stock
          const lt = onLeaveMap.get(alias);
          return !lt || !stockConflictsWithLeave(STOCK_META[sid], lt);
        });

        // How far through this stock's own rotation she is (days since her
        // last turn ÷ the stock's cycle gap, see cycleGapDays) — compares
        // fairly across stocks with very different pool sizes, unlike a raw
        // last-done date. Never done = Infinity (most due).
        const cycleRatio = sid => {
          const lastDone = (lastByEmp[sid] || {})[alias];
          if (!lastDone) return Infinity;
          const daysSince = Math.round((targetDay - new Date(lastDone + 'T12:00:00')) / 86400000);
          const poolSize = (byStock[sid] || []).filter(a => onLeaveMap.get(a) !== 'FULL' && !rewardExclSet.has(a)).length;
          return daysSince / cycleGapDays(poolSize, ENTRY_COUNTS[sid] || 1, sid);
        };
        // Try the stocks she's furthest through the rotation for first. Which
        // ones she may actually take is decided by the full-rotation donor
        // check below — e.g. the old flat 3-day bar let this pass land her on
        // a 13-day-cycle stock she'd done 4 days earlier, ahead of the person
        // it was taken from.
        const orderedCandidates = [...eligibleOpen].sort((a, b) => cycleRatio(b) - cycleRatio(a));

        for (const sid of orderedCandidates) {
          // Morning cleaning is locked in during Phase 1 — never donate a
          // slot away from it here either (same rule as the Load-Balance
          // Pass above).
          if (sid === 'morning_cleaning') continue;

          const meta = STOCK_META[sid];

          // Hard constraint: time conflict
          const empT = usedTimes[alias] || new Set();
          if (meta.timing.some(t => t !== 'any' && empT.has(t))) continue;
          if (allDayClash(sid, alias)) continue;

          // Hard constraint: same-city-only stocks
          if (sameCityRuleActive(sid) && assignments[sid].length) {
            const anchorCity = cityByAlias[assignments[sid][0]] || 'IN_CITY';
            if ((cityByAlias[alias] || 'IN_CITY') !== anchorCity) continue;
          }

          // Find a donor already on this stock who can safely give up their
          // slot: not a committed row, not today's forced day-of-week pick,
          // and still keeps at least one other stock afterward.
          const forcedToday = RULES_ENABLED.forced_sunday_opener !== false ? (FORCED_DOW[sid] || {})[dow] : null;
          // King condition: whoever did THIS exact stock most recently is the
          // fairest person to lose it — recency for this specific stock
          // outranks total daily load, same as everywhere else in this file.
          // Never-done-it-before is the least fair to bump (sorts last);
          // daily load only breaks an exact date tie.
          const sidDates = lastByEmp[sid] || {};
          const donors = assignments[sid]
            .filter(a => a !== alias)
            .filter(a => !(existingToday[sid] || []).includes(a))
            .filter(a => a !== forcedToday)
            .filter(a => (dailyCount[a] || 0) > 1)
            // Full-rotation rule (outranks coverage): she may only take a
            // slot from someone who did this stock at least as recently as
            // she did — or, per QUEUE_JUMP_MIN_LOAD, from someone already
            // carrying 3+ stocks today, provided she's next in line among
            // everyone else free for it. If no stock passes, she's left
            // uncovered and shows in the page's "no stock today" list.
            .filter(a => hasWaitedAtLeastAsLong(sidDates[alias], sidDates[a]) ||
                         ((dailyCount[a] || 0) >= QUEUE_JUMP_MIN_LOAD && isNextInLine(sid, alias, a)))
            .sort((a, b) => {
              const da = sidDates[a], db_ = sidDates[b];
              if (!da && db_) return 1;    // a never done it → a is a worse (less fair) donor
              if (da && !db_) return -1;   // b never done it → a is the better donor
              if (!da && !db_) return (dailyCount[b] || 0) - (dailyCount[a] || 0);
              if (da !== db_) return da > db_ ? -1 : 1; // more recent date first = best donor to bump
              return (dailyCount[b] || 0) - (dailyCount[a] || 0);
            });

          if (!donors.length) continue;
          const donor = donors[0];

          const idx = assignments[sid].indexOf(donor);
          assignments[sid][idx] = alias;
          if (reasons[sid]) delete reasons[sid][donor];
          setReason(sid, alias, 'Ensured at least one stock today (ladies coverage)');

          dailyCount[donor] = (dailyCount[donor] || 0) - 1;
          dailyCount[alias] = (dailyCount[alias] || 0) + 1;

          if (!usedTimes[alias]) usedTimes[alias] = new Set();
          meta.timing.forEach(t => { if (t !== 'any') usedTimes[alias].add(t); });

          break;
        }
      }
    }
    // ── End Ladies Coverage Pass ────────────────────────────────────────────────

    const leaveTypes = Object.fromEntries(onLeaveMap);
    res.json({ date, dayName: DAY_NAMES[dow], dayOfWeek: dow, assignments, skipped, priorityOrder,
               onLeave: [...onLeaveMap.keys()], leaveTypes, reasons, lastDone: realLastDone,
               // Who is on each stock the day before (entry or plan) — lets the
               // dropdown say "Assigned today" instead of a stale last-done date
               prevDayDate: prevDateStr,
               prevDay: Object.fromEntries(Object.entries(prevDay).map(([k, s]) => [k, [...s]])) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Entry API ─────────────────────────────────────────────────────────────────

// Staff count (how many slots per stock per day)
const ENTRY_COUNTS = {
  cash: 1, steps: 1, chittai: 1, collection: 1, chain_stock: 1, drops_stock: 1,
  ring_stock: 1, metty_mookuthi: 1, pathiram_stock: 2, sl_stock: 2,
  kolusu_stock: 4, chain_arrange: 1, drops_arrange: 2, tray_arrange: 2,
  silver_arrange: 2, morning_cleaning: 3, tea: 2, dustbin_cleaning: 2,
  evening_cleaning: 1, dustbin_checking: 2, shop_closing: 2, shop_opening: 1,
  purse_bag_stock: 2, fan_cleaning: 2, maadi_cleaning: 4, pathiram_sl_box: 2,
};

// GET all assignments grouped by stock  {stock_id: [alias, ...]}
app.get('/api/assignments/all-by-stock', async (req, res) => {
  try {
    const r = await db.execute('SELECT stock_id, emp_alias FROM stock_assignments ORDER BY emp_alias');
    const map = {};
    r.rows.forEach(row => {
      if (!map[row.stock_id]) map[row.stock_id] = [];
      map[row.stock_id].push(row.emp_alias);
    });
    res.json(map);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET today's limit status  ?date=YYYY-MM-DD  →  {stock_id: bool}
app.get('/api/entry/limits', async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const counts = {};
    await Promise.all(
      Object.keys(ENTRY_COUNTS).map(async catId => {
        try {
          const r = await db.execute({ sql: `SELECT COUNT(*) as n FROM stock_${catId} WHERE date = ?`, args: [date] });
          counts[catId] = Number(r.rows[0]?.n || 0);
        } catch (_) { counts[catId] = 0; }
      })
    );
    // Today's actual roster (Auto-Assign, "+ Add extra" picks included) can
    // exceed the stock's normal slot count — a stock isn't really "full"
    // until every person actually assigned today has an entry, so the cap
    // used here must never be lower than that real headcount.
    const rosterCounts = {};
    const ar = await db.execute({ sql: "SELECT stock_id, COUNT(*) as n FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN' GROUP BY stock_id", args: [date] });
    ar.rows.forEach(row => { rosterCounts[row.stock_id] = Number(row.n); });
    const pairs = Object.entries(ENTRY_COUNTS).map(([catId, maxCount]) => {
      const effectiveMax = Math.max(maxCount, rosterCounts[catId] || 0);
      return [catId, (counts[catId] || 0) >= effectiveMax];
    });
    res.json(Object.fromEntries(pairs));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE all saved entries for a date (used by re-assign to clear before re-saving)
app.delete('/api/entry/date/:date', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' }); // only auto-assign.html's re-assign flow calls this
  const { date } = req.params;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Invalid date format' });
  }
  try {
    await db.execute({ sql: "DELETE FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN'", args: [date] });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT replace assignments for a specific stock+date (owner only)
app.put('/api/assignment/:date/:stock_id', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { date, stock_id } = req.params;
  const { aliases } = req.body;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  if (!Array.isArray(aliases)) return res.status(400).json({ error: 'aliases array required' });
  const meta = STOCK_META[stock_id];
  if (!meta) return res.status(400).json({ error: 'Invalid stock' });
  if (aliases.filter(Boolean).length) {
    const dayErr = dayRestrictionError(stock_id, date);
    if (dayErr) return res.status(400).json({ error: dayErr });
  }
  try {
    // Other stocks saved for this date — used only for the STOCK_CONFLICTS check.
    const otherRes = await db.execute({
      sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ? AND stock_id != ?',
      args: [date, stock_id],
    });

    // Time-slot clashes are NOT blocked here — owner saves go through directly,
    // same as claims and swaps (which never reject on timing).
    for (const alias of aliases.filter(Boolean)) {
      if (STOCK_CONFLICTS[stock_id]?.size) {
        const conflictStock = otherRes.rows.find(r => r.emp_alias === alias && STOCK_CONFLICTS[stock_id].has(r.stock_id));
        if (conflictStock) {
          const label = STOCK_CATEGORIES.find(c => c.id === conflictStock.stock_id)?.label || conflictStock.stock_id;
          return res.status(409).json({
            error: `${alias} cannot be in both this stock and ${label} — they are set as conflicting stocks.`,
          });
        }
      }
    }

    // Ticket skips (see ticket_skips) — an alias who spent their skip ticket
    // on this stock can never be saved into it, manual override or not,
    // until every other staff member on the roster has had a turn since
    // (tracked below, after this save actually goes through).
    const activeSkipRows = (await db.execute({
      sql:  'SELECT id, alias FROM ticket_skips WHERE stock_id = ? AND active = 1',
      args: [stock_id],
    })).rows;
    for (const alias of aliases.filter(Boolean)) {
      const skip = activeSkipRows.find(r => r.alias === alias);
      if (skip) {
        const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
        return res.status(409).json({ error: `${alias} is skipping ${label} with a ticket — cannot be assigned until their rotation cycle completes.` });
      }
    }

    // Same-city-only stocks — every slot must share one city category, never a
    // mix. This endpoint is OWNER-only (see top of handler), so any violation
    // reaching here is always an admin action — bypass the block and notify
    // owners by push instead of rejecting the save (same policy as
    // /api/entry/submit above).
    let cityBypassAlert = null;
    if (sameCityRuleActive(stock_id)) {
      const cleanAliases = aliases.filter(Boolean);
      if (cleanAliases.length > 1) {
        const cityRows = await db.execute({
          sql: `SELECT COALESCE(alias_name, name) AS alias, COALESCE(city_category,'IN_CITY') AS city_category FROM employees WHERE COALESCE(alias_name, name) IN (${cleanAliases.map(() => '?').join(',')})`,
          args: cleanAliases,
        });
        const cityMap = {};
        cityRows.rows.forEach(r => { cityMap[r.alias] = r.city_category; });
        const cities = new Set(cleanAliases.map(a => cityMap[a] || 'IN_CITY'));
        if (cities.size > 1) {
          const label = STOCK_CATEGORIES.find(c => c.id === stock_id)?.label || stock_id;
          cityBypassAlert = `${label} cannot mix In City and Out of City staff — pick staff from the same city category.`;
        }
      }
    }

    await db.execute({ sql: "DELETE FROM assignment WHERE date = ? AND stock_id = ?", args: [date, stock_id] });
    for (const alias of aliases.filter(Boolean)) {
      await db.execute({
        sql: "INSERT OR IGNORE INTO assignment (date, stock_id, emp_alias, source) VALUES (?, ?, ?, 'AUTO-ASSIGN')",
        args: [date, stock_id, alias],
      });
    }

    // Advance any active ticket-skip's "everyone else had a turn" progress
    // against this real save — see ticket_skips / ticket_skip_progress.
    // Only counted here, never against an auto-assign preview, so it always
    // reflects what actually happened.
    if (activeSkipRows.length) {
      const savedAliases = aliases.filter(Boolean);
      const rosterCount = Number((await db.execute({
        sql:  'SELECT COUNT(*) AS n FROM stock_assignments WHERE stock_id = ?',
        args: [stock_id],
      })).rows[0]?.n || 0);
      for (const skip of activeSkipRows) {
        const othersNeeded = Math.max(0, rosterCount - 1); // roster minus the skipper
        for (const alias of savedAliases) {
          await db.execute({
            sql:  'INSERT OR IGNORE INTO ticket_skip_progress (skip_id, alias) VALUES (?, ?)',
            args: [skip.id, alias],
          });
        }
        const progressCount = Number((await db.execute({
          sql:  'SELECT COUNT(*) AS n FROM ticket_skip_progress WHERE skip_id = ?',
          args: [skip.id],
        })).rows[0]?.n || 0);
        if (othersNeeded === 0 || progressCount >= othersNeeded) {
          await db.execute({ sql: 'UPDATE ticket_skips SET active = 0 WHERE id = ?', args: [skip.id] });
        }
      }
    }

    res.json({ ok: true });

    if (cityBypassAlert) {
      const d     = new Date(date + 'T12:00:00');
      const label = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
      getOwnerAliases().then(owners => {
        owners.forEach(owner => {
          pushToAlias(owner, {
            title: 'City Category Mismatch',
            body:  `${cityBypassAlert} (${label})`,
            url:   '/dashboard.html',
            tag:   `same-city-bypass-${date}-${stock_id}`,
          }).catch(() => {});
        });
      }).catch(() => {});
    }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin Entry feature — writes directly to the dedicated stock_<id> table
// (the real "who did this work" history), not the assignment/plan table, so
// the owner can backfill or correct actual entry history for any date.
//
// POST /api/entry-record/:date/:stock_id/add — Admin Entry's "add names" action.
// Pure append: inserts each new alias if not already recorded for that
// date+stock, never touches or deletes existing rows. Deliberately not a
// delete-then-reinsert of the whole set — that used to require the client to
// perfectly resubmit every existing name to avoid losing it, which broke
// whenever the pre-filled state didn't round-trip exactly. Removing a wrong
// entry is a separate, explicit action (DELETE below).
app.post('/api/entry-record/:date/:stock_id/add', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { date, stock_id } = req.params;
  const { aliases } = req.body;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  if (!Array.isArray(aliases)) return res.status(400).json({ error: 'aliases array required' });
  if (aliases.filter(Boolean).length) {
    const dayErr = dayRestrictionError(stock_id, date);
    if (dayErr) return res.status(400).json({ error: dayErr });
  }
  try {
    const enteredBy = req.session?.name || 'ADMIN';
    const existingRes = await db.execute({ sql: `SELECT stock FROM stock_${stock_id} WHERE date = ?`, args: [date] });
    const existing = new Set(existingRes.rows.map(r => r.stock));
    let added = 0;
    for (const alias of aliases.filter(Boolean)) {
      if (existing.has(alias)) continue; // already recorded — don't duplicate
      await db.execute({
        sql: `INSERT INTO stock_${stock_id} (date, stock, entry_by) VALUES (?, ?, ?)`,
        args: [date, alias, enteredBy],
      });
      existing.add(alias);
      added++;
    }
    res.json({ ok: true, added });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/entry-record/:date/:stock_id/:alias — remove one specific
// recorded name (correcting a mistaken entry), leaving every other name for
// that date+stock untouched.
app.delete('/api/entry-record/:date/:stock_id/:alias', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { date, stock_id, alias } = req.params;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!VALID_IDS.has(stock_id)) return res.status(400).json({ error: 'Invalid stock' });
  try {
    await db.execute({ sql: `DELETE FROM stock_${stock_id} WHERE date = ? AND stock = ?`, args: [date, alias] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET all saved data for a date  ?date=YYYY-MM-DD[&source=ENTRY]  →  [{stock_id, label, aliases:[]}]
// source=ENTRY  → reads from dedicated stock_* tables (actual work done)
// default       → reads from assignment table (auto-assigned/planned)
app.get('/api/entry/all', async (req, res) => {
  const { date, source } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    if (source === 'ENTRY') {
      const map = {};
      await Promise.all(
        STOCK_CATEGORIES.map(async cat => {
          try {
            const r = await db.execute({ sql: `SELECT stock FROM stock_${cat.id} WHERE date = ? ORDER BY id`, args: [date] });
            const names = r.rows.map(row => row.stock).filter(Boolean);
            if (names.length) map[cat.id] = names;
          } catch (_) {}
        })
      );
      const result = STOCK_CATEGORIES
        .filter(cat => map[cat.id]?.length)
        .map(cat => ({ stock_id: cat.id, label: cat.label, aliases: map[cat.id] }));
      return res.json(result);
    }

    // Default: auto-assign planned data
    const r = await db.execute({
      sql:  "SELECT stock_id, emp_alias, is_extra FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN' ORDER BY id",
      args: [date],
    });
    const map      = {};
    const extraMap = {}; // stock_id -> [alias,...] — the "+" helper subset of aliases, for print/UI to grey out
    r.rows.forEach(({ stock_id, emp_alias, is_extra }) => {
      if (!map[stock_id]) map[stock_id] = [];
      if (emp_alias) map[stock_id].push(emp_alias);
      if (emp_alias && is_extra) {
        if (!extraMap[stock_id]) extraMap[stock_id] = [];
        extraMap[stock_id].push(emp_alias);
      }
    });
    const result = STOCK_CATEGORIES
      .filter(cat => map[cat.id]?.length)
      .map(cat => ({ stock_id: cat.id, label: cat.label, aliases: map[cat.id], extraAliases: extraMap[cat.id] || [] }));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST bulk submit  body: { date, entries: {stock_id: [alias, ...]}, notifyAliases?: string[] }
app.post('/api/entry/submit', async (req, res) => {
  // entry.html is OWNER-only; stock-entry.html additionally allows the
  // narrow STOCK_ENTRY_ACCESS_IDS grant (see auth.js page-access check and
  // hasStockEntryAccess) — enforce the same thing server-side, since this
  // writes real "who did this" completion records for any date/employee.
  if (!hasStockEntryAccess(req.session.userId, req.session.role)) {
    return res.status(403).json({ error: 'Owner role required' });
  }
  const { date, entries, manualPicks, extraPicks } = req.body;
  if (!date || !entries) return res.status(400).json({ error: 'date and entries required' });

  const errors = [];
  const writes = [];
  const source = req.body.source || 'ENTRY';

  try {
    const validEntries = Object.entries(entries)
      .filter(([catId, aliases]) => VALID_IDS.has(catId) && Array.isArray(aliases) && aliases.length);

    const validEntryIds = validEntries.map(([catId]) => catId);

    validEntryIds.forEach(catId => {
      const dayErr = dayRestrictionError(catId, date);
      if (dayErr) errors.push(dayErr);
    });

    if (source === 'AUTO-ASSIGN') {
      // Extra "+" helper picks (auto-assign.html) are real assignments —
      // just excluded from the stock's normal slot-count cap below.
      const extraSet = new Set();
      if (extraPicks && typeof extraPicks === 'object') {
        Object.entries(extraPicks).forEach(([catId, aliases]) => {
          (Array.isArray(aliases) ? aliases : []).forEach(alias => {
            const clean = alias?.trim();
            if (clean) extraSet.add(`${catId}|${clean}`);
          });
        });
      }

      // Count check against assignment table
      const placeholders = validEntryIds.map(() => '?').join(',');
      const countRows = validEntryIds.length
        ? (await db.execute({
            sql:  `SELECT stock_id, COUNT(*) as n FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN' AND stock_id IN (${placeholders}) AND is_extra = 0 GROUP BY stock_id`,
            args: [date, ...validEntryIds],
          })).rows
        : [];
      const currentCounts = {};
      countRows.forEach(r => { currentCounts[r.stock_id] = Number(r.n); });
      validEntries.forEach(([catId, aliases]) => {
        const maxCount     = ENTRY_COUNTS[catId] || 3;
        const current      = currentCounts[catId] || 0;
        const clean         = aliases.filter(a => a?.trim());
        const normalAliases = clean.filter(a => !extraSet.has(`${catId}|${a.trim()}`));
        const extraAliases  = clean.filter(a => extraSet.has(`${catId}|${a.trim()}`));
        if (current + normalAliases.length > maxCount) {
          const cat = STOCK_CATEGORIES.find(c => c.id === catId);
          errors.push(`${cat ? cat.label : catId}: already has ${current}/${maxCount} entries for this date.`);
        } else {
          normalAliases.forEach(alias => writes.push({ catId, alias: alias.trim(), isExtra: false }));
          extraAliases.forEach(alias => writes.push({ catId, alias: alias.trim(), isExtra: true }));
        }
      });
    } else {
      // ENTRY — count check against each dedicated stock_* table
      const currentCounts = {};
      await Promise.all(
        validEntryIds.map(async catId => {
          try {
            const r = await db.execute({ sql: `SELECT COUNT(*) as n FROM stock_${catId} WHERE date = ?`, args: [date] });
            currentCounts[catId] = Number(r.rows[0]?.n || 0);
          } catch (_) { currentCounts[catId] = 0; }
        })
      );
      // Today's actual roster (Auto-Assign, "+ Add extra" picks included)
      // can exceed the stock's normal slot count — the cap here must never
      // be lower than however many people are really assigned today, or a
      // legitimate Stock Entry submission covering an extra helper would
      // get wrongly rejected as "already full".
      const rosterCounts = {};
      if (validEntryIds.length) {
        const rPlaceholders = validEntryIds.map(() => '?').join(',');
        const ar = await db.execute({
          sql:  `SELECT stock_id, COUNT(*) as n FROM assignment WHERE date = ? AND source = 'AUTO-ASSIGN' AND stock_id IN (${rPlaceholders}) GROUP BY stock_id`,
          args: [date, ...validEntryIds],
        });
        ar.rows.forEach(row => { rosterCounts[row.stock_id] = Number(row.n); });
      }
      validEntries.forEach(([catId, aliases]) => {
        const maxCount = Math.max(ENTRY_COUNTS[catId] || 3, rosterCounts[catId] || 0);
        const current  = currentCounts[catId] || 0;
        if (current + aliases.length > maxCount) {
          const cat = STOCK_CATEGORIES.find(c => c.id === catId);
          errors.push(`${cat ? cat.label : catId}: already has ${current}/${maxCount} entries for this date.`);
        } else {
          aliases.forEach(alias => { if (alias?.trim()) writes.push({ catId, alias: alias.trim() }); });
        }
      });

    }

  } catch (err) {
    return res.status(500).json({ error: true, messages: [err.message] });
  }

  if (errors.length) return res.json({ error: true, messages: errors });

  // Conflict check — same person cannot be in two conflicting stocks on the same day
  const conflictErrors = [];
  const aliasStockMap = {}; // alias → [stockLabel, ...]
  for (const { catId, alias } of writes) {
    if (!aliasStockMap[alias]) aliasStockMap[alias] = [];
    aliasStockMap[alias].push(catId);
  }
  // Same-timing double-booking on the ENTRY page (manual "what actually
  // happened" record) is a soft warning, not a hard block — the owner may
  // know the same person genuinely covered both stocks that day. Only
  // AUTO-ASSIGN (planned scheduling) keeps this as a hard rule, since the
  // scheduling algorithm itself already avoids same-timing overlaps.
  const timingWarnings = [];
  for (const [alias, stockIds] of Object.entries(aliasStockMap)) {
    for (let i = 0; i < stockIds.length; i++) {
      for (let j = i + 1; j < stockIds.length; j++) {
        const a = stockIds[i], b = stockIds[j];
        const labelA = STOCK_CATEGORIES.find(c => c.id === a)?.label || a;
        const labelB = STOCK_CATEGORIES.find(c => c.id === b)?.label || b;
        if (STOCK_CONFLICTS[a]?.has(b)) {
          conflictErrors.push(`${alias} cannot be in both ${labelA} and ${labelB} — they are set as conflicting stocks.`);
          continue;
        }
        // Same-timing overlap. Catches cases like Chain Stock + Drops Stock
        // (both 1700) that aren't in the manually-curated STOCK_CONFLICTS table
        // but still happen at the same time.
        const metaA = STOCK_META[a], metaB = STOCK_META[b];
        if (metaA && metaB && metaA.timing.some(t => t !== 'any' && metaB.timing.includes(t))) {
          if (source === 'AUTO-ASSIGN') {
            conflictErrors.push(`${alias} cannot be in both ${labelA} and ${labelB} — they happen at the same time.`);
          } else {
            timingWarnings.push(`${alias} is assigned to both ${labelA} and ${labelB} — they happen at the same time.`);
          }
        }
      }
    }
  }
  // Conflicting-stock / same-time double-booking is a hard block by default,
  // but the owner can force it through (e.g. auto-assign.html's "Save
  // Anyway") the same way consecutive-day warnings already work.
  if (conflictErrors.length && !req.body.force) {
    return res.json({ error: false, conflictWarnings: conflictErrors });
  }

  // Same-city-only stocks — every slot must share one city category, never a mix.
  // On manual ENTRY saves, stocks in SAME_CITY_ENTRY_EXEMPT skip this check —
  // the rule only constrains AUTO-ASSIGN's own picks for those stocks.
  const cityErrors = [];
  // Admin can force a mismatch through (e.g. a genuine one-off exception) —
  // same confirm-then-force flow as conflictWarnings/consecutiveWarnings
  // below, not a silent bypass. Owners still get a push notification once
  // it's actually saved, so other owners aren't caught unaware. Non-admin
  // users still hard-block with no way through.
  const cityBypassAlerts = [];
  const isAdminReq = !!(req.session?.isAdmin || req.session?.role === 'OWNER');
  const sameCityCatIds = [...new Set(writes.map(w => w.catId))].filter(catId => {
    if (!sameCityRuleActive(catId)) return false;
    if (source !== 'AUTO-ASSIGN' && SAME_CITY_ENTRY_EXEMPT.has(catId)) return false;
    return true;
  });
  if (sameCityCatIds.length) {
    const allAliases = [...new Set(writes.filter(w => sameCityCatIds.includes(w.catId)).map(w => w.alias))];
    const cityRows = await db.execute({
      sql: `SELECT COALESCE(alias_name, name) AS alias, COALESCE(city_category,'IN_CITY') AS city_category FROM employees WHERE COALESCE(alias_name, name) IN (${allAliases.map(() => '?').join(',')})`,
      args: allAliases,
    });
    const cityMap = {};
    cityRows.rows.forEach(r => { cityMap[r.alias] = r.city_category; });
    for (const catId of sameCityCatIds) {
      const catAliases = writes.filter(w => w.catId === catId).map(w => w.alias);
      const cities = new Set(catAliases.map(a => cityMap[a] || 'IN_CITY'));
      if (cities.size > 1) {
        const cat = STOCK_CATEGORIES.find(c => c.id === catId);
        const msg = `${cat ? cat.label : catId} cannot mix In City and Out of City staff — pick staff from the same city category.`;
        if (isAdminReq) {
          cityBypassAlerts.push(msg);
        } else {
          cityErrors.push(msg);
        }
      }
    }
  }
  if (cityBypassAlerts.length && !req.body.force) {
    return res.json({ error: false, cityWarnings: cityBypassAlerts });
  }
  if (cityErrors.length) return res.json({ error: true, messages: cityErrors });

  // Consecutive-day check — same person cannot be assigned the same stock two days in a row.
  // Actual submitted entries (stock_* tables) are the source of truth whenever
  // they exist for a stock — a plan in `assignment` that a different person's
  // entry has since overridden must never trigger this warning. But prevDate
  // can be "today" relative to the date being saved (e.g. saving tomorrow's
  // auto-assign before today's entries are all submitted), so for any stock
  // with no entry yet for prevDate, fall back to the planned assignment.
  // Client can pass force:true to override with a confirmed warning
  const consecutiveWarnings = req.body.force ? [] : [...timingWarnings];
  if (!req.body.force) {
    const prevDate = (() => {
      const d = new Date(date + 'T12:00:00');
      const p = new Date(d.getTime() - 86400000);
      return `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}-${String(p.getDate()).padStart(2, '0')}`;
    })();
    const prevDayMap = {};
    const prevDayHasEntry = new Set();
    try {
      const batchPrev = await db.batch(
        STOCK_CATEGORIES.map(cat => ({ sql: `SELECT stock FROM stock_${cat.id} WHERE date = ?`, args: [prevDate] })),
        'read'
      );
      STOCK_CATEGORIES.forEach((cat, i) => {
        const rows = batchPrev[i]?.rows || [];
        if (rows.length) prevDayHasEntry.add(cat.id);
        rows.forEach(r => {
          if (!r.stock) return;
          if (!prevDayMap[cat.id]) prevDayMap[cat.id] = new Set();
          prevDayMap[cat.id].add(r.stock);
        });
      });
      const ar = await db.execute({ sql: 'SELECT stock_id, emp_alias FROM assignment WHERE date = ?', args: [prevDate] });
      ar.rows.forEach(r => {
        if (prevDayHasEntry.has(r.stock_id)) return; // real entry already recorded — trust that instead
        if (!prevDayMap[r.stock_id]) prevDayMap[r.stock_id] = new Set();
        prevDayMap[r.stock_id].add(r.emp_alias);
      });
    } catch (_) {}

    for (const { catId, alias } of writes) {
      if (prevDayMap[catId]?.has(alias)) {
        const cat = STOCK_CATEGORIES.find(c => c.id === catId);
        consecutiveWarnings.push(`${alias} was assigned to ${cat?.label || catId} yesterday.`);
      }
    }
  }

  if (consecutiveWarnings.length) return res.json({ error: false, consecutiveWarnings });

  try {
    if (source === 'AUTO-ASSIGN') {
      // Planned assignment — save to assignment table
      await db.batch(
        writes.map(({ catId, alias, isExtra }) => ({
          sql:  "INSERT OR IGNORE INTO assignment (date, stock_id, emp_alias, entry_by, source, is_extra) VALUES (?, ?, ?, ?, 'AUTO-ASSIGN', ?)",
          args: [date, catId, alias, '', isExtra ? 1 : 0],
        })),
        'write'
      );
    } else {
      // Actual work done — save to each dedicated stock_* table
      // stock = employee who did the work, entry_by = user who submitted
      const submittedBy = req.session?.name || '';
      for (const { catId, alias } of writes) {
        await db.execute({
          sql:  `INSERT OR IGNORE INTO stock_${catId} (date, stock, entry_by) VALUES (?, ?, ?)`,
          args: [date, alias, submittedBy],
        });
        // Recording it here is itself proof the stock got done, even without
        // a real Mark Done tap (gents/always-autofill picks, or a hand-typed
        // entry) — clear any pending overdue nag for it, same as an actual
        // Mark Done tap does.
        cancelPendingStockReminders(date, catId, alias);
      }

      // Log which of these writes were manual picks (validated against the
      // monthly cap above) so next month's count includes them.
      if (manualPicks && typeof manualPicks === 'object') {
        const manualSet = new Set();
        Object.entries(manualPicks).forEach(([catId, aliases]) => {
          (Array.isArray(aliases) ? aliases : []).forEach(alias => {
            const clean = alias?.trim();
            if (clean) manualSet.add(`${catId}|${clean}`);
          });
        });
        const manualWrites = writes.filter(w => manualSet.has(`${w.catId}|${w.alias}`));
        if (manualWrites.length) {
          await db.batch(
            manualWrites.map(({ catId, alias }) => ({
              sql:  'INSERT INTO manual_entry_log (date, stock_id, alias, entry_by) VALUES (?, ?, ?, ?)',
              args: [date, catId, alias, submittedBy],
            })),
            'write'
          );
        }
      }
    }
    res.json({ error: false });

    // A non-OWNER submitted this — only reachable via the narrow
    // stockEntryAccess grant (STOCK_ENTRY_ACCESS_IDS), since entry.html
    // itself is OWNER-only client-side. Let the real owner(s) know Stock
    // Entry was submitted on their behalf and by whom.
    if (source !== 'AUTO-ASSIGN' && req.session.role !== 'OWNER' && writes.length) {
      const submitterName = req.session?.name || 'Someone';
      const d     = new Date(date + 'T12:00:00');
      const label = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
      getOwnerAliases().then(owners => {
        owners.forEach(owner => {
          pushToAlias(owner, {
            title: 'Stock Entry Submitted',
            body:  `Stock entered by ${submitterName} (${label})`,
            url:   '/stock-entry.html',
            tag:   `stock-entry-submitted-${date}-${submitterName}`,
          }).catch(() => {});
        });
      }).catch(() => {});
    }

    // Same-city city-mismatch — admin confirmed through the cityWarnings
    // prompt above and the save went through mixing In City / Out of City
    // staff on a same-city stock. Notify other owners by push too, so it
    // doesn't go unnoticed by whoever wasn't the one confirming it.
    if (cityBypassAlerts.length) {
      const d     = new Date(date + 'T12:00:00');
      const label = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
      getOwnerAliases().then(owners => {
        owners.forEach(owner => {
          cityBypassAlerts.forEach((msg, i) => {
            pushToAlias(owner, {
              title: 'City Category Mismatch',
              body:  `${msg} (${label})`,
              url:   '/dashboard.html',
              tag:   `same-city-bypass-${date}-${i}`,
            }).catch(() => {});
          });
        });
      }).catch(() => {});
    }

    // ── Push notifications — run after response is sent so errors never cause a
    //    double-response crash. Each send is individually awaited + caught so one
    //    failed subscription never blocks the rest.
    if (source === 'AUTO-ASSIGN' && (webpush || firebaseAdmin)) {
      setImmediate(async () => {
        try {
          const d     = new Date(date + 'T12:00:00');
          const label = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });

          // Fresh assign → notify everyone. Re-assign → only newly added employees.
          const notifySet = Array.isArray(req.body.notifyAliases) && req.body.notifyAliases.length
            ? new Set(req.body.notifyAliases)
            : null;

          // Group stocks by employee
          const byEmp = {};
          writes.forEach(({ catId, alias }) => {
            if (notifySet && !notifySet.has(alias)) return;
            const cat = STOCK_CATEGORIES.find(c => c.id === catId);
            if (!byEmp[alias]) byEmp[alias] = [];
            byEmp[alias].push(cat ? cat.label : catId);
          });

          const targets = Object.keys(byEmp);
          if (!targets.length) return;
          console.log(`[PUSH] Auto-assign ${date} — notifying ${targets.length} employees:`, targets);

          // 1. Web push (VAPID) — browsers / PWA
          if (webpush) {
            const subs = await db.execute('SELECT endpoint, p256dh, auth, emp_alias FROM push_subscriptions').catch(() => ({ rows: [] }));
            for (const sub of subs.rows) {
              const stocks = byEmp[sub.emp_alias];
              if (!stocks?.length) continue;
              const payload = JSON.stringify({
                title: `📋 Your Stocks — ${label}`,
                body:  stocks.join(' · '),
                url:   '/entry.html',
                tag:   `aj-assign-${date}`,
              });
              try {
                await webpush.sendNotification(
                  { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                  payload
                );
                console.log(`[WEB-PUSH] ✅ ${sub.emp_alias}`);
              } catch (e) {
                console.error(`[WEB-PUSH] ❌ ${sub.emp_alias}: ${e.statusCode} ${e.message}`);
                if (e.statusCode === 410 || e.statusCode === 404) {
                  await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] }).catch(() => {});
                }
              }
            }
          }

          // 2. FCM (Firebase Admin) — native Android app
          if (firebaseAdmin) {
            const fcmRows = await db.execute('SELECT emp_alias, token FROM fcm_tokens').catch(() => ({ rows: [] }));
            for (const row of fcmRows.rows) {
              const stocks = byEmp[row.emp_alias];
              if (!stocks?.length) continue;
              try {
                await firebaseAdmin.messaging().send({
                  token:        row.token,
                  notification: { title: `📋 Your Stocks — ${label}`, body: stocks.join(' · ') },
                  data:         { url: '/entry.html', tag: `aj-assign-${date}` },
                  android:      { priority: 'high', notification: { channelId: 'default', sound: 'default' } },
                });
                console.log(`[FCM] ✅ ${row.emp_alias}`);
              } catch (e) {
                console.error(`[FCM] ❌ ${row.emp_alias}: ${e.message}`);
                if (e.code === 'messaging/registration-token-not-registered') {
                  await db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [row.token] }).catch(() => {});
                }
              }
            }
          }
        } catch (e) {
          console.error('[PUSH] Unexpected notification error:', e.message);
        }
      });
    }
  } catch (err) {
    res.json({ error: true, messages: [err.message] });
  }
});

// ─── Admin / SQL Editor API ────────────────────────────────────────────────────

// POST /api/admin/sql — run arbitrary SQL query, return rows + columns
app.post('/api/admin/sql', async (req, res) => {
  const { sql } = req.body;
  if (!sql || typeof sql !== 'string' || !sql.trim()) {
    return res.status(400).json({ error: 'sql is required' });
  }
  // Safety: block DROP of employees table
  const up = sql.trim().toUpperCase();
  if (up.includes('DROP') && up.includes('EMPLOYEES')) {
    return res.status(400).json({ error: 'Dropping the employees table is not allowed.' });
  }
  try {
    const r = await db.execute(sql.trim());
    res.json({
      columns:      r.columns      || [],
      rows:         r.rows         || [],
      rowsAffected: r.rowsAffected ?? 0,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/admin/clear-daily — delete all daily entries (keeps employees + stock_assignments)
app.delete('/api/admin/clear-daily', async (req, res) => {
  try {
    const r = await db.execute('DELETE FROM assignment');
    res.json({ ok: true, totalDeleted: r.rowsAffected || 0 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/admin/reseed — re-insert default stock_assignments (INSERT OR IGNORE, safe to run anytime)
app.post('/api/admin/reseed', async (req, res) => {
  try {
    let inserted = 0;
    for (const emp of INITIAL_ASSIGNMENTS) {
      for (const sid of emp.stocks) {
        const r = await db.execute({
          sql:  'INSERT OR IGNORE INTO stock_assignments (stock_id, emp_alias) VALUES (?, ?)',
          args: [sid, emp.alias],
        });
        inserted += r.rowsAffected || 0;
      }
    }
    const total = await db.execute('SELECT COUNT(*) as n FROM stock_assignments');
    res.json({ ok: true, inserted, totalNow: Number(total.rows[0].n) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/clear-all — delete everything except the employees table
app.delete('/api/admin/clear-all', async (req, res) => {
  let totalDeleted = 0;
  const details = [];
  // Clear daily assignment table
  try {
    const r = await db.execute('DELETE FROM assignment');
    const n = r.rowsAffected || 0;
    totalDeleted += n;
    if (n > 0) details.push({ table: 'assignment', deleted: n });
  } catch (_) {}
  // Clear permanent assignments
  try {
    const r = await db.execute('DELETE FROM stock_assignments');
    const n = r.rowsAffected || 0;
    totalDeleted += n;
    if (n > 0) details.push({ table: 'stock_assignments', deleted: n });
  } catch (_) {}
  res.json({ ok: true, totalDeleted, details });
});

// GET /api/admin/feedback — staff feedback inbox, newest first
app.get('/api/admin/feedback', async (req, res) => {
  try {
    const r = await db.execute('SELECT id, emp_alias, message, created_at, is_read FROM feedback ORDER BY id DESC');
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/admin/feedback/:id/read — mark a feedback entry as read
app.post('/api/admin/feedback/:id/read', async (req, res) => {
  try {
    await db.execute({ sql: 'UPDATE feedback SET is_read = 1 WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/admin/feedback/:id — dismiss a feedback entry
app.delete('/api/admin/feedback/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM feedback WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/activity-log?limit=100 — recent activity across the app, merged
// and sorted newest-first: actual stock entries, planned assignments, and leave
// bookings. Read-only; protected by the /api/admin requireAdmin middleware above.
app.get('/api/admin/activity-log', async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  try {
    const events = [];

    // Actual completed work — the real "who did this stock" history
    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute({
          sql:  `SELECT date, stock, entry_by, created_at FROM stock_${cat.id} ORDER BY id DESC LIMIT ?`,
          args: [limit],
        });
        r.rows.forEach(row => {
          events.push({
            type:  'entry',
            label: cat.label,
            date:  row.date,
            alias: row.stock,
            by:    row.entry_by || '',
            at:    row.created_at,
          });
        });
      } catch (_) {}
    }));

    // Planned assignments — auto-assign saves and manual "Change Specific Tasks" edits
    try {
      const r = await db.execute({
        sql:  'SELECT date, stock_id, emp_alias, entry_by, source, created_at FROM assignment ORDER BY id DESC LIMIT ?',
        args: [limit],
      });
      r.rows.forEach(row => {
        const cat = STOCK_CATEGORIES.find(c => c.id === row.stock_id);
        events.push({
          type:  'assignment',
          label: cat?.label || row.stock_id,
          date:  row.date,
          alias: row.emp_alias,
          by:    row.entry_by || row.source || '',
          at:    row.created_at,
        });
      });
    } catch (_) {}

    // Leave bookings — who booked leave for whom
    try {
      const r = await db.execute({
        sql:  'SELECT date, emp_alias, booked_by, booked_at FROM leave_bookings ORDER BY booked_at DESC LIMIT ?',
        args: [limit],
      });
      r.rows.forEach(row => {
        events.push({
          type:  'leave',
          label: 'Leave',
          date:  row.date,
          alias: row.emp_alias,
          by:    row.booked_by || '',
          at:    row.booked_at,
        });
      });
    } catch (_) {}

    // Newest first (created_at strings are 'YYYY-MM-DD HH:MM:SS', sort correctly as text)
    events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    res.json(events.slice(0, limit));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/stock-alerts — flags stocks that haven't been done in longer
// than their own eligible-staff count in days. The idea: a stock with N people
// who can do it should realistically cycle back to any one of them within
// roughly N days — if it's gone longer than that with nobody doing it at all,
// that's worth a look regardless of who's "due." Also flags stocks with zero
// eligible staff (misconfigured — nobody CAN do it) and stocks never done.
app.get('/api/admin/stock-alerts', async (req, res) => {
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const activeCats = STOCK_CATEGORIES.filter(c => {
      const m = STOCK_META[c.id];
      return m && !m.skip && !INACTIVE_STOCKS.has(c.id);
    });

    const results = await Promise.all(activeCats.map(async cat => {
      const poolRes = await db.execute({
        sql:  'SELECT COUNT(DISTINCT emp_alias) AS n FROM stock_assignments WHERE stock_id = ?',
        args: [cat.id],
      });
      const poolSize = Number(poolRes.rows[0]?.n || 0);

      let lastDate = null;
      try {
        const r = await db.execute(`SELECT MAX(date) AS last_date FROM stock_${cat.id}`);
        lastDate = r.rows[0]?.last_date || null;
      } catch (_) {}

      let daysSince = null;
      if (lastDate) {
        daysSince = Math.round((new Date(todayIST + 'T00:00:00') - new Date(lastDate + 'T00:00:00')) / 86400000);
      }

      let status = 'OK', overdueBy = 0;
      if (poolSize === 0)        status = 'NO_STAFF';
      else if (lastDate === null) status = 'NEVER_DONE';
      else if (daysSince > poolSize) { status = 'OVERDUE'; overdueBy = daysSince - poolSize; }

      return { stock_id: cat.id, label: cat.label, poolSize, lastDate, daysSince, status, overdueBy };
    }));

    res.json(results);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/staff-alerts — same idea as stock-alerts, mirrored per staff
// member: for each employee, average "days since I personally last did it"
// across every stock they're eligible for (stocks never done are counted
// separately, not folded into the average, or they'd make the number
// meaningless for someone with just one or two never-done stocks). That
// personal average is then compared against the team's average — "overdue"
// means worse than everyone else right now, not a fixed cutoff — so this
// stays meaningful without hand-tuned thresholds as staffing/stock count changes.
app.get('/api/admin/staff-alerts', async (req, res) => {
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const rotatedCats = STOCK_CATEGORIES.filter(c => {
      const m = STOCK_META[c.id];
      return m && !m.skip && !INACTIVE_STOCKS.has(c.id);
    });
    const rotatedIds = new Set(rotatedCats.map(c => c.id));

    const empRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE COALESCE(is_active,1) = 1");
    const aliases = empRes.rows.map(r => r.alias);

    const asgnRes = await db.execute('SELECT stock_id, emp_alias FROM stock_assignments');
    const stocksByAlias = {};
    asgnRes.rows.forEach(r => {
      if (!rotatedIds.has(r.stock_id)) return;
      if (!stocksByAlias[r.emp_alias]) stocksByAlias[r.emp_alias] = [];
      stocksByAlias[r.emp_alias].push(r.stock_id);
    });

    // Personal last-done date per stock, per employee — same source of truth
    // auto-assign and fairness use (actual submitted entries, not the plan).
    const lastDoneByStock = {}; // stock_id -> { alias -> last_date }
    await Promise.all(rotatedCats.map(async cat => {
      lastDoneByStock[cat.id] = {};
      try {
        const r = await db.execute({
          sql:  `SELECT stock, MAX(date) AS last_date FROM stock_${cat.id} WHERE date < ? GROUP BY stock`,
          args: [todayIST],
        });
        r.rows.forEach(row => { if (row.stock) lastDoneByStock[cat.id][row.stock] = row.last_date; });
      } catch (_) {}
    }));

    const dayMs   = 86400000;
    const today0  = new Date(todayIST + 'T00:00:00');

    const perStaff = aliases.map(alias => {
      const eligible = stocksByAlias[alias] || [];
      if (!eligible.length) return { alias, status: 'NO_STOCKS', eligibleCount: 0, neverDoneCount: 0 };

      const doneDays = [];
      let neverDoneCount = 0;
      eligible.forEach(sid => {
        const last = lastDoneByStock[sid]?.[alias];
        if (!last) { neverDoneCount++; return; }
        doneDays.push(Math.round((today0 - new Date(last + 'T00:00:00')) / dayMs));
      });

      if (!doneDays.length) return { alias, status: 'NEVER_DONE', eligibleCount: eligible.length, neverDoneCount };

      const avgDays = doneDays.reduce((s, n) => s + n, 0) / doneDays.length;
      return { alias, status: 'PENDING', eligibleCount: eligible.length, neverDoneCount, avgDays };
    });

    // Team baseline — only from staff with real rotation history; staff still
    // in NO_STOCKS/NEVER_DONE are already flagged under their own, more
    // serious category and would only skew this number if folded in here.
    const withHistory = perStaff.filter(p => p.status === 'PENDING');
    const teamAvg = withHistory.length
      ? withHistory.reduce((s, p) => s + p.avgDays, 0) / withHistory.length
      : 0;

    const results = perStaff.map(p => {
      if (p.status !== 'PENDING') {
        return { alias: p.alias, status: p.status, eligibleCount: p.eligibleCount, neverDoneCount: p.neverDoneCount };
      }
      const overdueBy = Math.round(p.avgDays - teamAvg);
      return {
        alias:          p.alias,
        status:         overdueBy > 0 ? 'OVERDUE' : 'OK',
        eligibleCount:  p.eligibleCount,
        neverDoneCount: p.neverDoneCount,
        avgDays:        Math.round(p.avgDays * 10) / 10,
        teamAvg:        Math.round(teamAvg * 10) / 10,
        overdueBy:      Math.max(0, overdueBy),
      };
    });

    res.json(results);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/fairness — rotation fairness per stock (each eligible employee's
// real last-done date, oldest-first — same source of truth auto-assign uses) plus
// a 30-day workload summary across all stocks, so uneven distribution is visible
// before it turns into a complaint.
app.get('/api/admin/fairness', async (req, res) => {
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

    // Employee lookup — used to omit deleted/inactive staff from the workload
    // summary (a deleted employee simply has no row here; a temporarily
    // disabled one has is_active=0) and to tag each entry with gender for the
    // male/female filter.
    const empRes = await db.execute(
      "SELECT COALESCE(alias_name, name) AS alias, gender, COALESCE(is_active,1) AS is_active FROM employees"
    );
    const empMap = {};
    empRes.rows.forEach(r => { empMap[r.alias] = { gender: r.gender || null, is_active: !!r.is_active }; });

    const stocks = await Promise.all(
      STOCK_CATEGORIES.filter(cat => !STOCK_META[cat.id]?.skip).map(async cat => {
        const poolRes = await db.execute({
          sql:  'SELECT emp_alias FROM stock_assignments WHERE stock_id = ? ORDER BY emp_alias',
          args: [cat.id],
        });
        const aliases = poolRes.rows.map(r => r.emp_alias);

        let lastRows = [];
        try {
          const r = await db.execute({
            sql:  `SELECT stock, MAX(date) AS last_date FROM stock_${cat.id} WHERE date < ? GROUP BY stock`,
            args: [todayIST],
          });
          lastRows = r.rows;
        } catch (_) {}
        const lastMap = {};
        lastRows.forEach(r => { if (r.stock) lastMap[r.stock] = r.last_date; });

        const people = aliases
          .map(alias => ({ alias, last_done: lastMap[alias] || null }))
          .sort((a, b) => {
            if (!a.last_done && !b.last_done) return a.alias.localeCompare(b.alias);
            if (!a.last_done) return -1;
            if (!b.last_done) return 1;
            return a.last_done < b.last_done ? -1 : a.last_done > b.last_done ? 1 : a.alias.localeCompare(b.alias);
          });

        return { stock_id: cat.id, label: cat.label, people };
      })
    );

    // Workload: total actual entries ALL-TIME per employee, normalized into a
    // tasks-per-day rate since each person's own first entry, then expressed
    // as a percentage of the team's average rate. A raw total (or even a
    // fixed recent window) unfairly makes a recently added employee look
    // under-loaded next to someone who's been here for months — dividing by
    // each person's own tenure so far puts everyone on the same footing:
    // 100% = pulling their fair share, regardless of how long they've been
    // on the roster.
    const totalCount = {}; // alias -> total entries all-time
    const firstDate  = {}; // alias -> earliest entry date all-time
    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute(`SELECT stock, COUNT(*) as n, MIN(date) as first FROM stock_${cat.id} WHERE stock IS NOT NULL GROUP BY stock`);
        r.rows.forEach(row => {
          if (!row.stock) return;
          totalCount[row.stock] = (totalCount[row.stock] || 0) + Number(row.n);
          if (!firstDate[row.stock] || row.first < firstDate[row.stock]) firstDate[row.stock] = row.first;
        });
      } catch (_) {}
    }));

    const todayDateObj = new Date(todayIST + 'T12:00:00');
    const activeAliases = Object.keys(empMap).filter(a => empMap[a].is_active);
    const rateByAlias = {};
    activeAliases.forEach(alias => {
      const total = totalCount[alias] || 0;
      if (!total) { rateByAlias[alias] = 0; return; }
      const first = new Date(firstDate[alias] + 'T12:00:00');
      const daysSinceStart = Math.max(1, Math.round((todayDateObj - first) / 86400000) + 1);
      rateByAlias[alias] = total / daysSinceStart;
    });
    // Scale against the busiest person's rate, not the average — so the
    // percentage always reads out of 100% (the most-loaded person sits at
    // 100%, everyone else shows where they stand relative to that) instead
    // of a scale that can run past 100%.
    const maxRate = activeAliases.reduce((m, a) => Math.max(m, rateByAlias[a]), 0);

    const workloadList = activeAliases
      .map(alias => ({
        alias,
        count:   totalCount[alias] || 0,
        percent: maxRate > 0 ? Math.round((rateByAlias[alias] / maxRate) * 100) : 0,
        gender:  empMap[alias]?.gender || null,
      }))
      .sort((a, b) => b.percent - a.percent);

    res.json({ stocks, workload: workloadList });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/daily-workload?start=YYYY-MM-DD&end=YYYY-MM-DD — per-employee
// daily stock-entry counts across every stock_<id> table (actual completed
// work, i.e. what someone actually entered — never the assignment/plan
// table), plus each employee's longest run of consecutive calendar days with
// zero entries in the range. Each free streak is cross-checked against the
// `leaves` table so it can be told apart as an approved leave vs. an
// unexplained gap (days they weren't on leave but also entered nothing).
// Defaults to the trailing 30 days; range is capped at 180 days. OWNER only.
app.get('/api/admin/daily-workload', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    // Local-time parse in, local getters out — self-consistent regardless of
    // the server's own timezone, same convention findReplacement()'s
    // prevDate helper uses (never mix this with Intl/UTC formatting).
    const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    let { start, end } = req.query;
    if (!end || !/^\d{4}-\d{2}-\d{2}$/.test(end)) end = todayIST;
    if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      const s = new Date(end + 'T12:00:00'); s.setDate(s.getDate() - 29);
      start = ymd(s);
    }
    if (start > end) { const t = start; start = end; end = t; }

    const endObj = new Date(end + 'T12:00:00');
    let startObj = new Date(start + 'T12:00:00');
    const MAX_RANGE_DAYS = 180;
    if ((endObj - startObj) / 86400000 + 1 > MAX_RANGE_DAYS) {
      startObj = new Date(endObj); startObj.setDate(startObj.getDate() - (MAX_RANGE_DAYS - 1));
      start = ymd(startObj);
    }

    const dates = [];
    for (let d = new Date(startObj); d <= endObj; d.setDate(d.getDate() + 1)) {
      dates.push(ymd(d));
    }

    const empRes = await db.execute(
      "SELECT COALESCE(alias_name, name) AS alias FROM employees WHERE COALESCE(is_active,1) = 1 ORDER BY COALESCE(alias_name, name)"
    );
    const counts = {}; // alias -> { date -> count }
    empRes.rows.forEach(r => { counts[r.alias] = {}; });

    await Promise.all(STOCK_CATEGORIES.map(async cat => {
      try {
        const r = await db.execute({
          sql:  `SELECT date, stock FROM stock_${cat.id} WHERE date >= ? AND date <= ? AND stock IS NOT NULL`,
          args: [start, end],
        });
        r.rows.forEach(row => {
          if (!counts[row.stock]) counts[row.stock] = {}; // deleted/renamed alias — still surfaced
          counts[row.stock][row.date] = (counts[row.stock][row.date] || 0) + 1;
        });
      } catch (_) {}
    }));

    const leaveRes = await db.execute({
      sql: 'SELECT emp_alias, date FROM leaves WHERE date >= ? AND date <= ?',
      args: [start, end],
    });
    const leaveSet = new Set(leaveRes.rows.map(r => `${r.emp_alias}|${r.date}`));

    // Reward days (see rollForwardStreak / releasePendingRewards) are a real,
    // deliberate explanation for a zero-entry day — without this, a reward
    // day would otherwise get misreported below as an UNEXPLAINED_GAP.
    const rewardRes = await db.execute({
      sql: 'SELECT alias, reward_date FROM reward_days WHERE reward_date >= ? AND reward_date <= ?',
      args: [start, end],
    });
    const rewardSet = new Set(rewardRes.rows.map(r => `${r.alias}|${r.reward_date}`));

    const employees = Object.keys(counts).sort().map(alias => {
      const dailyCounts = dates.map(date => ({
        date, count: counts[alias][date] || 0,
        onLeave: leaveSet.has(`${alias}|${date}`),
        onReward: rewardSet.has(`${alias}|${date}`),
      }));
      const total      = dailyCounts.reduce((s, d) => s + d.count, 0);
      const daysActive = dailyCounts.filter(d => d.count > 0).length;

      // Longest run of consecutive free (zero-entry) calendar days
      let best = { len: 0, start: null, end: null };
      let curLen = 0, curStart = null;
      dailyCounts.forEach(d => {
        if (d.count === 0) {
          if (curLen === 0) curStart = d.date;
          curLen++;
          if (curLen > best.len) best = { len: curLen, start: curStart, end: d.date };
        } else {
          curLen = 0;
        }
      });

      let reason = null;
      if (best.len > 0) {
        const streakDates    = dates.filter(d => d >= best.start && d <= best.end);
        const rewardCount    = streakDates.filter(d => rewardSet.has(`${alias}|${d}`)).length;
        const explainedCount = streakDates.filter(d => leaveSet.has(`${alias}|${d}`) || rewardSet.has(`${alias}|${d}`)).length;
        reason = explainedCount === 0                  ? 'UNEXPLAINED_GAP'
               : explainedCount < streakDates.length    ? 'MIXED'
               : rewardCount === streakDates.length      ? 'REWARD'
               : rewardCount > 0                          ? 'REWARD_AND_LEAVE'
               :                                            'ON_LEAVE';
      }

      return { alias, total, daysActive, longestFreeStreak: best.len ? best : null, reason, dailyCounts };
    });

    res.json({ start, end, rangeDays: dates.length, employees });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/employee-stock-summary/:alias — every stock category and this
// employee's own last-done date for it (or null if they've never done it),
// for the Employee History sidebar tool. OWNER only.
app.get('/api/admin/employee-stock-summary/:alias', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const alias = req.params.alias;
  try {
    const cats = STOCK_CATEGORIES.filter(cat => !STOCK_META[cat.id]?.skip);
    const rows = await Promise.all(cats.map(async cat => {
      let lastDone = null;
      try {
        const r = await db.execute({
          sql:  `SELECT MAX(date) AS last_date FROM stock_${cat.id} WHERE stock = ?`,
          args: [alias],
        });
        lastDone = r.rows[0]?.last_date || null;
      } catch (_) {}
      return { stock_id: cat.id, label: cat.label, last_done: lastDone };
    }));
    rows.sort((a, b) => {
      if (!a.last_done && !b.last_done) return a.label.localeCompare(b.label);
      if (!a.last_done) return -1;
      if (!b.last_done) return 1;
      return a.last_done < b.last_done ? -1 : a.last_done > b.last_done ? 1 : a.label.localeCompare(b.label);
    });
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/employee-stock-entries/:alias/:stockId — this employee's actual
// completed entries for one stock over the last 30 days, newest first. OWNER only.
app.get('/api/admin/employee-stock-entries/:alias/:stockId', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { alias, stockId } = req.params;
  if (!VALID_IDS.has(stockId)) return res.status(400).json({ error: 'Invalid stock' });
  try {
    const since = new Date(Date.now() - 30 * 86400000);
    const sinceStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(since);
    const r = await db.execute({
      sql:  `SELECT date, entry_by, created_at FROM stock_${stockId} WHERE stock = ? AND date >= ? ORDER BY date DESC`,
      args: [alias, sinceStr],
    });
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/backup — full JSON export of every data table, for the owner
// to download and keep as a manual backup. Read-only; excludes `sessions`
// (transient login state, not meaningful to restore).
// GET /api/admin/staff-activity — every employee's last login + last seen
// (recent activity, throttled via touchLastSeen above), for the Insights
// "Staff Activity" section: who's online now, who's been active recently,
// and who has never logged into the app at all.
app.get('/api/admin/staff-activity', async (_req, res) => {
  try {
    const r = await db.execute(
      `SELECT id, name, alias_name, last_login, last_seen_at, COALESCE(is_active,1) AS is_active
       FROM employees ORDER BY COALESCE(alias_name, name) ASC`
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/staff-streaks (OWNER only) — every in-scope employee's
// current Mark Done streak percentage, for the "Staff Streaks" sidebar
// modal. Reads streak_state as-is (kept fresh once daily by
// rollForwardStreak during auto-assign generation — see there) rather than
// rolling forward on demand, so opening this list stays instant. Staff who
// have never had enough stocks assigned to be in scope (see
// IN_SCOPE_MIN_STOCKS) simply have no streak_state row and are omitted.
app.get('/api/admin/staff-streaks', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute(
      // only staff who are working now — disabled (HOLD), LEFT, or no longer in
      // Staff Master (removed / renamed) keep their saved streak but are not listed
      `SELECT s.alias, s.progress_percent, 1 AS is_active
       FROM streak_state s
       JOIN employees e ON COALESCE(e.alias_name, e.name) = s.alias
       WHERE COALESCE(e.is_active,1) = 1 AND (e.leaving_date IS NULL OR e.leaving_date = '')
       ORDER BY s.progress_percent DESC, s.alias ASC`
    );
    res.json(r.rows.map(row => ({
      alias:            row.alias,
      progress_percent: Math.round(Number(row.progress_percent) || 0),
      is_active:        row.is_active,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/streak-log/:alias (OWNER only) — one employee's full
// day-by-day streak history (same event feed as /api/my-streak-log, just
// for any alias rather than the logged-in session's own), powering the
// per-employee drill-down in the "Staff Streaks" modal.
app.get('/api/admin/streak-log/:alias', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute({
      sql:  'SELECT date, event, delta, detail FROM streak_log WHERE alias = ? ORDER BY date DESC, id DESC LIMIT 90',
      args: [req.params.alias],
    });
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/device-permissions (OWNER only) — every employee who has
// granted at least one of Camera/Storage/Location on the native app (see
// POST /api/me/device-permissions), for the Nebula page. An employee with
// all three still NOT ALLOWED is omitted entirely — nothing to show.
app.get('/api/admin/device-permissions', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const r = await db.execute(
      `SELECT COALESCE(alias_name, name) AS alias,
              COALESCE(camera,'NOT ALLOWED')   AS camera,
              COALESCE(storage,'NOT ALLOWED')  AS storage,
              COALESCE(location,'NOT ALLOWED') AS location
       FROM employees
       WHERE camera = 'ALLOWED' OR storage = 'ALLOWED' OR location = 'ALLOWED'
       ORDER BY alias ASC`
    );
    res.json(r.rows.map(row => ({
      alias:    row.alias,
      camera:   row.camera === 'ALLOWED',
      storage:  row.storage === 'ALLOWED',
      location: row.location === 'ALLOWED',
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/streak-usage (OWNER only) — for the "Streak Usage" sidebar
// view: every alias with either an unused, unexpired ticket (shows its
// expiry date) or a history of stocks they've skipped with one (active or
// already cycled back — see ticket_skips). An alias can have both at once
// (used a ticket before, since earned a new unused one).
app.get('/api/admin/streak-usage', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const [ticketRes, skipRes] = await Promise.all([
      db.execute("SELECT alias, expiry_date FROM staff_tickets WHERE count > 0"),
      db.execute("SELECT alias, stock_id, active, created_at FROM ticket_skips ORDER BY created_at DESC"),
    ]);

    const ticketByAlias = {};
    ticketRes.rows.forEach(r => {
      if (!r.expiry_date || todayIST <= r.expiry_date) ticketByAlias[r.alias] = r.expiry_date;
    });

    const skipsByAlias = {};
    skipRes.rows.forEach(r => {
      const label = STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id;
      (skipsByAlias[r.alias] || (skipsByAlias[r.alias] = [])).push({
        stock_id:   r.stock_id,
        label,
        active:     !!r.active,
        created_at: r.created_at,
      });
    });

    const aliases = new Set([...Object.keys(ticketByAlias), ...Object.keys(skipsByAlias)]);
    const result = [...aliases].sort().map(alias => ({
      alias,
      pending_expiry: ticketByAlias[alias] || null,
      skips:          skipsByAlias[alias] || [],
    }));
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/backup', async (req, res) => {
  try {
    const tables = [
      'employees', 'stock_assignments', 'assignment', 'entries', 'leaves',
      'leave_bookings', 'leave_cancel_requests', 'stock_conflicts',
      'push_subscriptions', 'fcm_tokens', 'custom_stocks', 'workload_bias', 'pin_directives', 'assignment_rules',
      ...STOCK_CATEGORIES.map(c => `stock_${c.id}`),
    ];
    const dump = {};
    for (const t of tables) {
      try {
        const r = await db.execute(`SELECT * FROM ${t}`);
        dump[t] = r.rows;
      } catch (_) { /* table may not exist (e.g. custom_stocks) — skip it */ }
    }
    const filename = `appachi-backup-${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/json');
    res.json({ exportedAt: new Date().toISOString(), tables: dump });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Assignment Rules — owner-toggleable on/off switches, shown as checkboxes
// in the Assignment Rules popup on the Auto-Assign page ─────────────────────

// GET /api/admin/assignment-rules — list all fixed rules with current state.
// gents_only_shop is derived live from GENTS_STOCKS rather than stored in
// assignment_rules, so it always reflects reality even if someone changes it
// from the Stocks page edit modal instead of this popup — one source of truth.
app.get('/api/admin/assignment-rules', (_req, res) => {
  res.json(ASSIGNMENT_RULE_DEFS.map(def => ({
    id: def.id, label: def.label,
    enabled: def.id === 'gents_only_shop'
      ? (GENTS_STOCKS.has('shop_opening') && GENTS_STOCKS.has('shop_closing'))
      : RULES_ENABLED[def.id] !== false,
  })));
});

// POST /api/admin/assignment-rules/:id/toggle — OWNER only
app.post('/api/admin/assignment-rules/:id/toggle', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { id } = req.params;
  const def = ASSIGNMENT_RULE_DEFS.find(d => d.id === id);
  if (!def) return res.status(404).json({ error: 'Unknown rule' });
  try {
    if (id === 'gents_only_shop') {
      // Drives the real `gents` flag for these two built-in stocks — the same
      // mechanism the Stocks page edit modal uses.
      const nowEnabled = !(GENTS_STOCKS.has('shop_opening') && GENTS_STOCKS.has('shop_closing'));
      for (const sid of ['shop_opening', 'shop_closing']) {
        const cat = STOCK_CATEGORIES.find(c => c.id === sid);
        const meta = STOCK_META[sid];
        await db.execute({
          sql:  `INSERT INTO custom_stocks (id, label, timing, slots, gents, days) VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET gents=excluded.gents`,
          args: [sid, cat?.label || sid, (meta?.timing || ['any'])[0], ENTRY_COUNTS[sid] || 1, nowEnabled ? 1 : 0, meta?.days?.join(',') || null],
        });
        if (nowEnabled) GENTS_STOCKS.add(sid); else GENTS_STOCKS.delete(sid);
      }
      return res.json({ ok: true, id, enabled: nowEnabled });
    }

    const nowEnabled = RULES_ENABLED[id] === false; // flip
    await db.execute({
      sql:  `INSERT INTO assignment_rules (id, enabled) VALUES (?, ?)
             ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, updated_at=datetime('now','localtime')`,
      args: [id, nowEnabled ? 1 : 0],
    });
    RULES_ENABLED[id] = nowEnabled;
    res.json({ ok: true, id, enabled: nowEnabled });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/admin/workload-directive — parse a free-text instruction (e.g.
// "increase work for Chinnammal slightly for 1 week" or "put Raji-2 in Ring
// Stock for the next 10 days") into structured directives and save them.
// Parsing is fully local (see parseDirectives above) — no external API, no cost.
app.post('/api/admin/workload-directive', async (req, res) => {
  const text = (req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  try {
    const empRes = await db.execute("SELECT COALESCE(alias_name, name) AS alias FROM employees");
    const knownAliases = empRes.rows.map(r => r.alias).filter(Boolean);

    const { workloadDirectives, pinDirectives, unparsed } = parseDirectives(text, knownAliases);
    if (!workloadDirectives.length && !pinDirectives.length) {
      return res.json({ ok: true, saved: [], pinned: [], unparsed: unparsed.length ? unparsed : [text] });
    }

    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const createdBy = req.session?.name || 'ADMIN';

    const saved = [];
    for (const d of workloadDirectives) {
      const expiresAt = shiftDateStr(todayIST, d.duration_days);
      await db.execute({
        sql:  `INSERT INTO workload_bias (emp_alias, direction, intensity, duration_days, raw_text, created_by, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [d.alias, d.direction, d.intensity, d.duration_days, d.raw_text, createdBy, expiresAt],
      });
      saved.push({ ...d, expires_at: expiresAt });
    }

    const pinned = [];
    for (const d of pinDirectives) {
      const expiresAt = shiftDateStr(todayIST, d.duration_days);
      await db.execute({
        sql:  `INSERT INTO pin_directives (emp_alias, stock_id, raw_text, created_by, expires_at)
               VALUES (?, ?, ?, ?, ?)`,
        args: [d.alias, d.stock_id, d.raw_text, createdBy, expiresAt],
      });
      pinned.push({ ...d, expires_at: expiresAt });
    }

    res.json({ ok: true, saved, pinned, unparsed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/workload-directive — list currently active (non-expired)
// nudges AND pins together, tagged with `type` so the client can render/cancel each
app.get('/api/admin/workload-directive', async (_req, res) => {
  try {
    const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const [wr, pr] = await Promise.all([
      db.execute({
        sql:  'SELECT id, emp_alias, direction, intensity, duration_days, raw_text, created_by, created_at, expires_at FROM workload_bias WHERE expires_at >= ? ORDER BY id DESC',
        args: [todayIST],
      }),
      db.execute({
        sql:  'SELECT id, emp_alias, stock_id, raw_text, created_by, created_at, expires_at FROM pin_directives WHERE expires_at >= ? ORDER BY id DESC',
        args: [todayIST],
      }),
    ]);
    const workload = wr.rows.map(r => ({ ...r, type: 'workload' }));
    const pinned = pr.rows.map(r => ({
      ...r, type: 'pin',
      stock_label: STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id,
    }));
    res.json([...workload, ...pinned]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/admin/workload-directive/:id — cancel a workload nudge early
app.delete('/api/admin/workload-directive/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM workload_bias WHERE id = ?', args: [req.params.id] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/admin/pin-directive/:id — cancel a pin directive early
app.delete('/api/admin/pin-directive/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM pin_directives WHERE id = ?', args: [req.params.id] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Push Notification API ─────────────────────────────────────────────────────

// GET /api/push/public-key  — returns VAPID public key for client subscription
app.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
});

// POST /api/push/subscribe  — save a push subscription linked to the logged-in employee
app.post('/api/push/subscribe', async (req, res) => {
  const { endpoint, keys } = req.body;
  if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
  const empAlias = req.session?.name || null;
  try {
    await db.execute({
      sql:  `INSERT INTO push_subscriptions (endpoint, p256dh, auth, emp_alias) VALUES (?, ?, ?, ?)
             ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, emp_alias=excluded.emp_alias`,
      args: [endpoint, keys?.p256dh || '', keys?.auth || '', empAlias],
    });
    // Remembered so /api/logout can delete exactly this device's subscription
    // server-side, without depending on the client's own unsubscribe call.
    if (req.session) req.session.pushEndpoint = endpoint;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/push/unsubscribe  — remove a push subscription
app.delete('/api/push/unsubscribe', async (req, res) => {
  const { endpoint } = req.body;
  if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
  try {
    await db.execute({
      sql:  'DELETE FROM push_subscriptions WHERE endpoint = ?',
      args: [endpoint],
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/push/notify — broadcasts to EVERY subscribed device with fully
// caller-supplied title/body/url. Had no role check at all, and no current
// client calls it (the "called by client after key events" comment is
// stale) — anyone with any logged-in session could've blasted arbitrary
// content company-wide. OWNER only.
app.post('/api/push/notify', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { title, body, url, tag } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'title and body required' });
  await broadcastPush({ title, body, url: url || '/', tag: tag || 'aj-stocks' });
  res.json({ ok: true });
});

// POST /api/push/test-me  — send a test notification to ALL devices of the logged-in user
app.post('/api/push/test-me', requireAuth, async (req, res) => {
  if (!webpush) return res.status(503).json({ error: 'Push not configured on server' });
  const empAlias = req.session?.name;
  if (!empAlias) return res.status(400).json({ error: 'Session has no name' });
  try {
    const r = await db.execute({ sql: 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE emp_alias = ?', args: [empAlias] });
    if (!r.rows.length) return res.status(404).json({ error: `No subscription found for "${empAlias}" — open the app/browser and reload a page first.` });
    const payload = JSON.stringify({ title: '✦ APPACHI Test', body: `Hello ${empAlias} — notifications working!`, url: '/', tag: 'aj-test' });
    let sent = 0, failed = 0;
    for (const sub of r.rows) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        console.log(`[PUSH] test-me ✅ sent to ${empAlias} @ ${sub.endpoint.slice(0,60)}`);
        sent++;
      } catch (err) {
        console.error(`[PUSH] test-me ❌ ${empAlias}: ${err.statusCode} ${err.message}`);
        failed++;
        if (err.statusCode === 410 || err.statusCode === 404) {
          await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] }).catch(() => {});
        }
      }
    }
    // Also send via FCM to native Android app
    if (firebaseAdmin) {
      const fcmRows = await db.execute({ sql: 'SELECT token FROM fcm_tokens WHERE emp_alias = ?', args: [empAlias] });
      for (const row of fcmRows.rows) {
        try {
          await firebaseAdmin.messaging().send({
            token: row.token,
            notification: { title: '✦ APPACHI Test', body: `Hello ${empAlias} — notifications working!` },
            data: { url: '/' },
            android: { priority: 'high', notification: { channelId: 'default', sound: 'default' } },
          });
          console.log(`[FCM] test-me ✅ sent to ${empAlias}`);
          sent++;
        } catch (err) {
          console.error(`[FCM] test-me ❌ ${empAlias}: ${err.message}`);
          failed++;
          if (err.code === 'messaging/registration-token-not-registered') {
            await db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [row.token] }).catch(() => {});
          }
        }
      }
    }

    res.json({ ok: sent > 0, sent, failed, total: r.rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/next-to-attend/sync — client (any logged-in dashboard) computes the
// "who's overdue to attend the next sale" ranking from the Sales app's Firestore
// data and submits it here on every Sales-tab load. We're the source of truth for
// who was already in each queue, so an alias only gets pushed a notification the
// moment they newly enter their category's top 5 — repeated identical submits
// from multiple viewers' dashboards are no-ops.
app.post('/api/next-to-attend/sync', requireAuth, async (req, res) => {
  const groups = {
    S01: Array.isArray(req.body.s01) ? req.body.s01.filter(Boolean).slice(0, 5) : [],
    S02: Array.isArray(req.body.s02) ? req.body.s02.filter(Boolean).slice(0, 5) : [],
    S03: Array.isArray(req.body.s03) ? req.body.s03.filter(Boolean).slice(0, 5) : [],
  };

  const notified = new Set();
  try {
    for (const staffType of ['S01', 'S02', 'S03']) {
      const aliases = groups[staffType];
      const prevRows = await db.execute({ sql: 'SELECT alias FROM next_to_attend WHERE staff_type = ?', args: [staffType] });
      const prevSet = new Set(prevRows.rows.map(r => r.alias));

      await db.execute({ sql: 'DELETE FROM next_to_attend WHERE staff_type = ?', args: [staffType] });
      for (let rank = 0; rank < aliases.length; rank++) {
        await db.execute({ sql: 'INSERT INTO next_to_attend (staff_type, rank, alias) VALUES (?, ?, ?)', args: [staffType, rank, aliases[rank]] });
        if (!prevSet.has(aliases[rank])) notified.add(aliases[rank]);
      }
    }

    for (const alias of notified) {
      await pushToAlias(alias, {
        title: "You're next to attend",
        body: "It's been a while since your last sale — you're next in line to attend a customer.",
        url: '/',
        tag: 'next-to-attend',
      }).catch(() => {});
    }

    res.json({ ok: true, notified: [...notified] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/push/subscribed-employees — list distinct aliases that have at least one push subscription
app.get('/api/push/subscribed-employees', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const [webRows, fcmRows] = await Promise.all([
      db.execute('SELECT DISTINCT emp_alias FROM push_subscriptions WHERE emp_alias IS NOT NULL'),
      db.execute('SELECT DISTINCT emp_alias FROM fcm_tokens WHERE emp_alias IS NOT NULL'),
    ]);
    const names = new Set([
      ...webRows.rows.map(r => r.emp_alias),
      ...fcmRows.rows.map(r => r.emp_alias),
    ]);
    res.json([...names].sort());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/push/greet — send personalised greeting to selected employees (OWNER only)
app.post('/api/push/greet', requireAuth, async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { message, employees } = req.body;
  if (!message || !Array.isArray(employees) || !employees.length)
    return res.status(400).json({ error: 'message and employees[] are required' });
  if (!webpush && !firebaseAdmin) return res.status(503).json({ error: 'Push not configured on server' });
  let sent = 0, failed = 0;
  for (const alias of employees) {
    const body    = `Hi ${alias} - ${message}`;
    const payload = JSON.stringify({ title: 'APPACHI JEWELLERY', body, url: '/', tag: 'aj-greet' });
    if (webpush) {
      const r = await db.execute({ sql: 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE emp_alias = ?', args: [alias] });
      for (const sub of r.rows) {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
          sent++;
        } catch (err) {
          failed++;
          if (err.statusCode === 410 || err.statusCode === 404)
            await db.execute({ sql: 'DELETE FROM push_subscriptions WHERE endpoint = ?', args: [sub.endpoint] }).catch(() => {});
        }
      }
    }
    if (firebaseAdmin) {
      const fcmRows = await db.execute({ sql: 'SELECT token FROM fcm_tokens WHERE emp_alias = ?', args: [alias] });
      for (const row of fcmRows.rows) {
        try {
          await firebaseAdmin.messaging().send({
            token: row.token,
            notification: { title: 'APPACHI JEWELLERY', body },
            data: { url: '/' },
            android: { priority: 'high', notification: { channelId: 'default', sound: 'default' } },
          });
          sent++;
        } catch (err) {
          failed++;
          if (err.code === 'messaging/registration-token-not-registered')
            await db.execute({ sql: 'DELETE FROM fcm_tokens WHERE token = ?', args: [row.token] }).catch(() => {});
        }
      }
    }
  }
  res.json({ ok: sent > 0, sent, failed });
});

// POST /api/push/fcm-token  — save FCM device token for native Android push
app.post('/api/push/fcm-token', requireAuth, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token required' });
  const empAlias = req.session?.name;
  if (!empAlias) return res.status(400).json({ error: 'Not authenticated' });
  try {
    await db.execute({
      sql:  `INSERT INTO fcm_tokens (emp_alias, token) VALUES (?, ?)
             ON CONFLICT(token) DO UPDATE SET emp_alias = excluded.emp_alias`,
      args: [empAlias, token],
    });
    // Remembered so /api/logout can delete exactly this device's token
    // server-side, without depending on the client's own cleanup call.
    req.session.fcmToken = token;
    console.log(`[FCM] Token saved for ${empAlias}`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/push/count  — how many devices subscribed
app.get('/api/push/count', async (_req, res) => {
  try {
    const r = await db.execute('SELECT COUNT(*) as n FROM push_subscriptions');
    res.json({ count: Number(r.rows[0].n) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Leaves API ───────────────────────────────────────────────────────────────

// GET /api/leaves — joins leave_bookings to always return the correct booked_by
app.get('/api/leaves', async (req, res) => {
  // OWNER sees everyone; COMPUTER (leaves.html is also usable by that role,
  // just switched into a self-booking view) gets the same full set back and
  // filters to their own client-side — matches existing client behavior,
  // just excludes plain STAFF who can't reach this page at all.
  if (!hasPage(req.session.userId, req.session.role, 'leaves')) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { date, alias } = req.query;
  try {
    let sql = `
      SELECT l.id, l.date, l.emp_alias,
             COALESCE(l.leave_type, 'FULL') AS leave_type,
             COALESCE(lb.booked_by, 'ADMIN') AS booked_by
      FROM   leaves l
      LEFT JOIN leave_bookings lb
             ON lb.date = l.date AND lb.emp_alias = l.emp_alias`;
    const args = [];
    if (date)       { sql += ' WHERE l.date = ?';       args.push(date);  }
    else if (alias) { sql += ' WHERE l.emp_alias = ?';  args.push(alias); }
    sql += ' ORDER BY l.date DESC, l.emp_alias ASC';
    const r = await db.execute({ sql, args });
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/leaves — admin-booked leaves
app.post('/api/leaves', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  const { date, aliases, alias, dates, leave_type } = req.body;
  const lt = ['FULL','HALF_AM','HALF_PM'].includes(leave_type) ? leave_type : 'FULL';
  // pairs: [date, alias, leave_type]
  const pairs = [];

  if (date && Array.isArray(aliases)) {
    for (const a of aliases) if (a?.trim()) pairs.push([date, a.trim(), lt]);
  } else if (alias && Array.isArray(dates)) {
    // dates may be strings or {date, leave_type} objects
    for (const d of dates) {
      if (!d) continue;
      if (typeof d === 'string' && d.trim()) pairs.push([d.trim(), alias.trim(), lt]);
      else if (d.date?.trim()) pairs.push([d.date.trim(), alias.trim(), ['FULL','HALF_AM','HALF_PM'].includes(d.leave_type) ? d.leave_type : lt]);
    }
  } else {
    return res.status(400).json({ error: 'Provide {date, aliases:[]} or {alias, dates:[]}' });
  }

  if (!pairs.length) return res.status(400).json({ error: 'No valid entries provided' });

  try {
    let inserted = 0;
    let totalReassigned = 0;
    for (const [d, a, type] of pairs) {
      const r = await db.execute({
        sql:  `INSERT INTO leaves (date, emp_alias, leave_type) VALUES (?, ?, ?)
               ON CONFLICT(date, emp_alias) DO UPDATE SET leave_type = excluded.leave_type`,
        args: [d, a, type],
      });
      const isNew = (r.rowsAffected || 0) > 0;
      await db.execute({
        sql:  'INSERT OR REPLACE INTO leave_bookings (date, emp_alias, booked_by) VALUES (?, ?, ?)',
        args: [d, a, 'ADMIN'],
      });
      if (isNew) inserted++;
      if (isNew) {
        const reassigned = await reassignSlotsForLeave(d, a, type);
        totalReassigned += reassigned.length;
      }
    }
    res.json({ ok: true, inserted, skipped: pairs.length - inserted, reassigned: totalReassigned });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/leaves/sync-assignments  body:{date}  — OWNER only
// For every employee on leave that date, reassigns their assignment slots
app.post('/api/leaves/sync-assignments', async (req, res) => {
  // Was checking req.session.user.role, but sessions store role directly as
  // req.session.role (see /api/login) — session.user never existed, so this
  // check always failed and the endpoint 403'd for everyone, owners included.
  if (req.session?.role !== 'OWNER') return res.status(403).json({ error: 'Forbidden' });
  const { date } = req.body;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const leaveR = await db.execute({
      sql:  'SELECT DISTINCT emp_alias FROM leaves WHERE date = ?',
      args: [date],
    });
    let total = 0;
    for (const { emp_alias } of leaveR.rows) {
      const r = await reassignSlotsForLeave(date, emp_alias);
      total += r.length;
    }
    res.json({ ok: true, reassigned: total });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/leaves/:id — also cleans up leave_bookings
app.delete('/api/leaves/:id', async (req, res) => {
  if (req.session.role !== 'OWNER') return res.status(403).json({ error: 'Owner only' });
  try {
    const check = await db.execute({ sql: 'SELECT date, emp_alias FROM leaves WHERE id = ?', args: [Number(req.params.id)] });
    let reassignments = [];
    if (check.rows.length) {
      const { date, emp_alias } = check.rows[0];
      await db.execute({ sql: 'DELETE FROM leave_bookings WHERE date = ? AND emp_alias = ?', args: [date, emp_alias] });

      // Same as approving a leave-cancel request (POST /api/leave-cancel-requests/:id/approve) —
      // cancelling the leave here has no effect on whatever stock it already caused to be
      // reassigned, so surface those rows for the owner to optionally restore.
      const reassignRows = (await db.execute({
        sql:  "SELECT id, stock_id, to_alias FROM leave_reassignments WHERE leave_date = ? AND emp_alias = ? AND reason = 'LEAVE' AND restored = 0",
        args: [date, emp_alias],
      })).rows;
      reassignments = reassignRows.map(r => ({
        id:       r.id,
        stock_id: r.stock_id,
        label:    STOCK_CATEGORIES.find(c => c.id === r.stock_id)?.label || r.stock_id,
        to_alias: r.to_alias,
      }));
    }
    await db.execute({ sql: 'DELETE FROM leaves WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true, reassignments });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Pages ─────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(__dirname + '/dashboard.html'));

const PORT = process.env.PORT || 3000;
initDB().then(() => {
  app.listen(PORT, () => console.log(`🚀 Server running at http://localhost:${PORT}`));
  // Started only after initDB() so stock_reminders (and every other table
  // it queries) is guaranteed to already exist.
  checkStockReminders();
  setInterval(checkStockReminders, 60 * 1000);
  checkOverdueStockReminders();
  setInterval(checkOverdueStockReminders, 60 * 1000);
  checkStaleSwapRequests();
  setInterval(checkStaleSwapRequests, 60 * 1000);
  checkMorningDigest();
  setInterval(checkMorningDigest, 60 * 1000);
  checkStockEntryReminder();
  setInterval(checkStockEntryReminder, 60 * 1000);
  checkLeaveReminders();
  setInterval(checkLeaveReminders, 60 * 1000);
  checkEveningPreview();
  setInterval(checkEveningPreview, 60 * 1000);
}).catch(err => { console.error('DB init failed:', err); process.exit(1); });
