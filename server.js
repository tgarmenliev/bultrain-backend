const express = require('express');
const cors = require('cors');
const path = require('path');
const cookieParser = require('cookie-parser');

// override: true is load-bearing, not tidiness.
//
// dotenv leaves an already-set variable alone, and `pm2 restart --update-env`
// copies the CURRENT SHELL into the process. So an `export IOS_API_KEY=...`
// typed once for a curl test silently outlives the shell: every later restart
// re-injects it, dotenv declines to correct it, and the server authenticates
// against that value instead of .env — which took the whole API down with
// "Invalid API key" for every client at once, twice.
//
// On this machine .env is the single source of truth, so it wins outright.
require('dotenv').config({ override: true });

// ── Database bootstrap ──────────────────────────────────────────────────────
// Must run before any route module below, because they open the database
// readonly at require() time — a readonly connection against a stale schema
// fails as soon as a controller queries a column that migration hasn't added
// yet, and a readonly connection cannot set WAL mode either way.
//
// Migrating here (not just relying on the daily GTFS refresh, which happens
// to run `node database/migrate.js` as its own first step) is the fix for a
// real incident: POST /arm started throwing 500 for every caller right after
// migration 015 shipped, because `pm2 restart` alone does not apply new
// migrations — only the nightly timer did, and only once it next ran. A
// migration that ships and deploys in the same sitting, ahead of that timer,
// left the column missing for however long stood in between.
// Explicit path, not the bare no-arg call: migrate.js's own default falls
// back to process.argv[2] (its CLI-arg convention), which here would be
// whatever server.js itself happened to be launched with — not a database
// path at all in the normal case. BULTRAIN_DB stays the one override, same
// as every other module in this codebase.
require('./database/migrate')(process.env.BULTRAIN_DB || path.join(__dirname, 'bultrain.sqlite'));
require('./database/ensureWal')();

// ── Middleware ──────────────────────────────────────────────────────────────
const verifyMobileClient = require('./middleware/verifyMobileClient');

// ── Import routes ──────────────────────────────────────────────────────────
const liveRoutes = require('./routes/live');
const trainInfoRoutes = require('./routes/trainInfo');
const scheduleRoutes = require('./routes/schedule');
const scheduleSecRoutes = require('./routes/schedule-sec');
const guide = require('./routes/guide');
const guideTopics = require('./routes/guide-topics');
const translator = require('./routes/translator');
const stats = require('./routes/stats');
const stationsRoutes = require('./routes/stations');
const realtimeRoutes = require('./routes/realtime');
const routeShapeRoutes = require('./routes/routeShape');
const routeShapesRoutes = require('./routes/routeShapes');
const networkRoutes = require('./routes/network');
const liveActivityRoutes = require('./routes/liveActivity');
const articlesAppRoutes = require('./routes/articles');
const adminRoutes = require('./routes/admin');

const app = express();
const port = process.env.PORT || 3000;

// ── Public network snapshot (for the website) ───────────────────────────────
// Mounted BEFORE the global CORS below: that one rejects any origin it does not
// know with an error, while this endpoint answers the website's origin itself.
// Key-less by design; served from memory (see services/network/snapshot.js).
app.use('/api/network', networkRoutes);

// ── CORS configuration ────────────────────────────────────────────────────
const allowedOrigins = [
  'http://localhost:5173', // За твоя Mac (Vite)
  'http://localhost:3000', // За локални тестове
  process.env.ADMIN_ORIGIN // За живия сървър (от .env файла)
];

app.use(cors({
  origin: (origin, callback) => {
    // Разрешаваме мобилното приложение и сървър-към-сървър заявки
    if (!origin) return callback(null, true);
    
    // Проверяваме дали адресът е в позволения списък
    if (allowedOrigins.includes(origin)) return callback(null, true);
    
    // Блокираме всичко останало
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));

// ── Body parsing & cookies ─────────────────────────────────────────────────
app.use(express.json());
app.use(cookieParser());

// ── Health check (public — for external uptime monitoring) ──────────────────
const healthController = require('./controllers/healthController');
app.get('/health', healthController.getHealth);

// ── Serve static guide images ──────────────────────────────────────────────
app.use('/guide/images', express.static(path.join(__dirname, 'guide', 'images')));

// ── API-wide rate limiting ──────────────────────────────────────────────────
// One shared ceiling ahead of every /api/* route, so a route added later can't
// silently ship without protection the way every route except live-activity's
// register endpoints did until now. Deliberately generous — normal app usage
// (a cold-start burst of station/schedule/guide/realtime calls, then scattered
// requests while browsing) is nowhere near 120/min; this exists to stop a
// scraping loop or a runaway client, not to throttle real traffic. Per-route
// limiters (like live-activity's tighter 20/min register limit) still apply on
// top of this — both must pass, so the tighter one continues to govern there.
//
// Accurate per-IP behaviour depends on nginx forwarding X-Forwarded-For (see
// rateLimit.js); without it every request behind the proxy collapses into one
// bucket per API key, which is still a real ceiling, just a coarser one.
const { createRateLimit } = require('./middleware/rateLimit');
const apiLimiter = createRateLimit({
  windowMs: 60_000,
  max: 120,
  message: 'Too many requests. Slow down.',
});
// The live map polls /api/realtime/vehicles every few seconds while it is open, and mobile
// carriers put many phones behind one public IP — so that one cheap, in-memory route has its
// own, higher ceiling (routes/realtime.js) and does not eat into this shared one.
app.use('/api', (req, res, next) => (req.path === '/realtime/vehicles' ? next() : apiLimiter(req, res, next)));

// ── Public API routes (protected by mobile client verification) ────────────
app.use('/api/live', verifyMobileClient, liveRoutes);
app.use('/api/train-info', verifyMobileClient, trainInfoRoutes);
app.use('/api/schedule', verifyMobileClient, scheduleRoutes);
app.use('/api/schedule', verifyMobileClient, scheduleSecRoutes);
app.use('/api/guide', verifyMobileClient, guide);
app.use('/api/guide', verifyMobileClient, guideTopics);
app.use('/api/translator', verifyMobileClient, translator);
app.use('/api/stats', verifyMobileClient, stats);
app.use('/api/stations', verifyMobileClient, stationsRoutes);
app.use('/api/realtime', verifyMobileClient, realtimeRoutes);
app.use('/api/route-shape', verifyMobileClient, routeShapeRoutes);
app.use('/api/route-shapes', verifyMobileClient, routeShapesRoutes);
app.use('/api/live-activity', verifyMobileClient, liveActivityRoutes);
app.use('/api/articles', verifyMobileClient, articlesAppRoutes);

// ── Admin routes (JWT-protected via route-level middleware) ─────────────────
app.use('/api/admin', adminRoutes);

// ── Serve public files ──────────────────────────────────────────────────────
app.use(express.static('public'));

// ── Admin UI (Production) ───────────────────────────────────────────────────
// Serve the built React static files
const adminBuildPath = path.join(__dirname, 'admin-ui', 'dist');
app.use('/admin', express.static(adminBuildPath));

// Catch-all for React Router on the admin side
app.get('/admin/*splat', (req, res) => {
  res.sendFile(path.join(adminBuildPath, 'index.html'));
});

// ── Start server ───────────────────────────────────────────────────────────
app.listen(port, () => {
  console.log(`Server is listening at http://localhost:${port}`);

  // Say out loud which client keys are loaded. When authentication breaks, the
  // symptom is a blanket 401 with no clue whether the key list is wrong, short,
  // or missing entirely — this one line answers that at a glance. Only counts
  // and a fingerprint are printed; never the keys themselves.
  const fingerprint = (v) => {
    const keys = String(v || '').split(',').map(k => k.trim()).filter(Boolean);
    if (!keys.length) return 'NONE';
    return `${keys.length} key(s): ` + keys.map(k => `${k.slice(0, 4)}…${k.slice(-4)}`).join(', ');
  };
  console.log(`[auth] IOS_API_KEY     ${fingerprint(process.env.IOS_API_KEY)}`);
  console.log(`[auth] ANDROID_API_KEY ${fingerprint(process.env.ANDROID_API_KEY)}`);
  console.log(`[auth] SCREEN_API_KEY  ${fingerprint(process.env.SCREEN_API_KEY)}`);
});

// ── Realtime poller ──────────────────────────────────────────────────────────
// Gated behind REALTIME=on so the code can be deployed and verified before the
// poller starts fetching. Isolated: if it fails, the rest of the API is fine.
if (process.env.REALTIME === 'on') {
  require('./services/realtime/poller').start();
  // The public network snapshot reads the poller's cache; isolated like the rest.
  try { require('./services/network/snapshot').start(); }
  catch (err) { console.error('[network] snapshot failed to start:', err.message); }
  // Quiet delay-history accumulation (independent flag).
  if (process.env.RT_HISTORY === 'on') {
    require('./services/realtime/history').start();
  }
}

// ── Live Activity push worker ────────────────────────────────────────────────
// Diffs the in-memory realtime state and pushes ActivityKit updates over APNs.
// Needs the realtime cache to be populated, so it only runs alongside the
// poller. Registration endpoints work regardless — they only touch the DB.
if (process.env.LIVE_ACTIVITY === 'on') {
  if (process.env.REALTIME !== 'on') {
    console.warn('[la] LIVE_ACTIVITY=on but REALTIME is off — there is no realtime data to push');
  }
  require('./services/liveactivity/worker').start();
}

// ── Self-monitoring ──────────────────────────────────────────────────────────
// Watches metrics.js for the failure pattern that bit us once already (a
// device silently stuck sending pushes to the wrong APNs environment) and
// emails when it recognizes it. Independent of the push pipeline it watches —
// see services/alerts/email.js for why. Also emails when the daily timetable
// refresh fails or the saved timetable is about to run out.
if (process.env.SELF_MONITOR === 'on') {
  if (process.env.LIVE_ACTIVITY !== 'on') {
    console.warn('[selfcheck] SELF_MONITOR=on but LIVE_ACTIVITY is off — only the timetable is watched');
  }
  require('./services/liveactivity/selfCheck').start();
}
