/* =========================================================
   D'Cal backend — Express + MongoDB
   Serves the static storefront AND a central API so that
   orders/customers from every device land in one database.
   Falls back gracefully: if MONGODB_URI is missing the site
   still serves, but data endpoints return 503 (the frontend
   then keeps using the browser's localStorage).
   ========================================================= */
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

const User = require('./models/User');
const Order = require('./models/Order');
const Dealer = require('./models/Dealer');
const Counter = require('./models/Counter');
// the read-only partner API (server/partner.js). Loaded defensively for the same
// reason as the voice modules below: an outside reader must never be the thing
// that takes the store down.
let partner = null;
try { partner = require('./partner'); } catch (e) { console.error('✗ partner API unavailable:', e && e.message); }
// the blog (server/blog.js), loaded the same way: a missing markdown-it after a
// bad install must cost the blog, not checkout
let blog = null;
try { blog = require('./blog'); } catch (e) { console.error('✗ blog unavailable:', e && e.message); }
// the Demo Kit campaign's measuring (14 Nov 2026), each loaded the same way: Meta's
// Conversions API (server/meta.js), where an order came from (server/attribution.js)
// and the read-only orders export (server/export.js). None of them may stop an order.
let meta = null, attribution = null, exportApi = null;
try { meta = require('./meta'); } catch (e) { console.error('✗ Meta Conversions API unavailable:', e && e.message); }
try { attribution = require('./attribution'); } catch (e) { console.error('✗ order attribution unavailable:', e && e.message); }
try { exportApi = require('./export'); } catch (e) { console.error('✗ orders export unavailable:', e && e.message); }

const app = express();
app.set('trust proxy', 1);   // Render is a SINGLE proxy: req.protocol=https AND req.ip is the real client (not a spoofable X-Forwarded-For left value)

/* ---------- one address: dcal.co.in ----------
   dcal.co.in is the only live site. Every other name this service answers to moves
   on for good (301) to the same page there, with the query (?utm_…, ?fbclid=)
   riding along: www.dcal.co.in, the Render address dcal-tgjl.onrender.com, the old
   Shopify domain dcalwater.com, and any domain pointed at this service later.
   dcalwater.com was the Shopify store, still taking orders in Nov 2026 (#1197,
   23 Nov) that never reached this site; its Shopify links (/products/<handle>,
   /pages/<handle>, /policies/<handle>) land on this site's page for them.
   Left alone, served wherever they arrive:
   - /api/ — the Razorpay webhook, the blog ingest and the partner and export
     readers may be set up with the Render address, and a redirect would drop
     their POST body or their key
   - anything but GET and HEAD, for the same reason
   - a request with no real domain (localhost, an IP address, Render's internal
     health check), so local runs and the platform keep working
   The address is fixed here, not read from SITE_URL: Render already moves
   www.dcal.co.in to dcal.co.in, so a SITE_URL of www would bounce forever. */
const SITE_HOST = 'dcal.co.in';
const SITE = 'https://' + SITE_HOST;
const SHOPIFY_HOSTS = new Set(['dcalwater.com', 'www.dcalwater.com']);
function isDomainName(h) {
  return h.indexOf('.') > 0 && !/^[\d.]+$/.test(h) && h.indexOf(':') < 0 &&
    h !== 'localhost' && !/\.localhost$/.test(h);
}
const SHOPIFY_PATHS = {
  '/products/dcal-hard-water-softener':  '/product/water-conditioner',   // the same ₹3,960 product
  '/products/dcal-shower-head-filter':   '/product/shower-filter',
  '/products/dcal-tap-filter':           '/product/tap-filter',
  '/products/dcal-washing-machine-ball': '/product/washing-ball',
  '/products/dcal-tap-tile-cleaner':     '/product/tap-tile-cleaner',
  '/pages/about': '/about', '/pages/contact': '/contact', '/pages/faq': '/faq', '/pages/legal': '/legal',
  '/pages/shipping': '/shipping-returns', '/pages/track-order': '/track-order',
  '/policies/privacy-policy': '/privacy-policy', '/policies/terms-of-service': '/legal',
  '/policies/refund-policy': '/shipping-returns', '/policies/shipping-policy': '/shipping-returns'
};
function oldDomainTarget(p) {
  const key = (p.toLowerCase().replace(/\/+$/, '') || '/')
    .replace(/^\/collections\/[^/]+(?=\/products\/)/, '');   // /collections/all/products/x -> /products/x
  if (SHOPIFY_PATHS[key]) return SHOPIFY_PATHS[key];
  if (/^\/(collections|products)(\/|$)/.test(key)) return '/collections';
  if (/^\/blogs(\/|$)/.test(key)) return '/blog';
  if (/^\/cart\//.test(key)) return '/cart';                  // Shopify cart permalinks
  // Shopify-only pages with nothing like them here: other pages and policies, the
  // account area, checkout, and order-status links (/<shop id>/orders/…)
  if (/^\/(pages|policies|account|checkouts?|\d+)(\/|$)/.test(key)) return '/';
  return p;
}
app.use((req, res, next) => {
  const host = String(req.hostname || '').toLowerCase().replace(/\.$/, '');
  if (host === SITE_HOST || !isDomainName(host)) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (/^\/api(\/|$)/i.test(req.path)) return next();
  const qs = req.originalUrl.slice(req.path.length);
  const to = SHOPIFY_HOSTS.has(host) ? oldDomainTarget(req.path) : req.path;
  res.redirect(301, SITE + to + qs);
});
// CORS: allow same-origin/no-origin (the storefront, curl, server-to-server) and an
// explicit allowlist of our own domains — not every website on the internet.
const CORS_ALLOW = [process.env.PUBLIC_BASE_URL, 'http://localhost:' + (process.env.PORT || 3000), 'http://127.0.0.1:' + (process.env.PORT || 3000)]
  .filter(Boolean).map((s) => s.replace(/\/+$/, ''));
app.use(cors({
  origin: function (origin, cb) { if (!origin || CORS_ALLOW.indexOf(origin) > -1) return cb(null, true); return cb(null, false); },
  credentials: true
}));
// the export key is read only: any write that carries it is refused here, before any route
if (exportApi) app.use(exportApi.blockWrites);
// Befach Creatives → blog. Signed over the exact bytes sent, so it takes its own
// raw parser and must stay ABOVE the global express.json: once that has parsed the
// body, nothing re-serialised from it will match the signature. Not rate-limited —
// a bad signature costs one HMAC, and the app's own retries must never hit a 429.
if (blog) app.post('/api/blog/ingest', express.raw({ type: '*/*', limit: '1mb' }), blog.ingest(() => dbReady));
// keep the raw body so we can verify the Razorpay webhook HMAC signature
app.use(express.json({ limit: '3mb', verify: function (req, _res, buf) { req.rawBody = buf; } }));

/* ---------- security: block NoSQL injection ----------
   Strip any Mongo operator keys ($gt, $ne, …) and dotted keys from every
   request body/query/params, so a payload like {"mobile":{"$ne":null}} can
   never reach a query and dump other users' data. */
function stripMongoOperators(obj, depth) {
  if (!obj || typeof obj !== 'object' || depth > 6) return;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.')) { delete obj[key]; continue; }
    stripMongoOperators(obj[key], (depth || 0) + 1);
  }
}
app.use((req, _res, next) => {
  stripMongoOperators(req.body, 0);
  stripMongoOperators(req.query, 0);
  stripMongoOperators(req.params, 0);
  next();
});

/* ---------- lightweight per-IP rate limiting (no external dependency) ----------
   In-memory, per-process (resets on restart, not shared across instances) — a
   meaningful brake on brute-force / OTP-flooding without adding a dependency. */
function rateLimit(opts) {
  const windowMs = opts.windowMs, max = opts.max, tag = opts.tag || '', hits = new Map();
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.reset) hits.delete(k); }, windowMs);
  if (timer.unref) timer.unref();
  return function (req, res, next) {
    const key = (req.ip || 'x') + '|' + tag;
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || now > rec.reset) { rec = { count: 0, reset: now + windowMs }; hits.set(key, rec); }
    if (++rec.count > max) return res.status(429).json({ error: 'Too many attempts. Please wait a moment and try again.' });
    next();
  };
}

// Generic 500: log the real error server-side, return a safe message to the client
// (never leak internal exception text / DB / driver details to the browser).
function serverErr(res, e) { try { console.error('server error:', e && e.message); } catch (x) {} return res.status(500).json({ error: 'Something went wrong. Please try again.' }); }

/* ---------- optional voice modules ----------
   assistant.js / tts.js / stt.js are the AI voice assistant. A plain require()
   of these at the top of the file means one missing or broken file takes the
   WHOLE STORE down with it — checkout included — for a feature that is meant to
   be optional. (That is exactly what a deploy missing server/stt.js would do.)
   So load them defensively: if one cannot be loaded we stand a disabled stub in
   its place, which answers 503 / {enabled:false} — the two things the browser
   widget already treats as "fall back to the free offline engine". */
function optionalVoiceModule(modulePath, label) {
  try { return require(modulePath); }
  catch (e) {
    try { console.error('⚠ ' + label + ' failed to load (' + modulePath + '):', e && e.message); } catch (x) {}
    function off(_req, res) { return res.status(503).json({ error: 'unavailable' }); }
    function dead() { throw new Error(label + ' unavailable'); }
    return {
      ENABLED: false, MODEL: null,
      handle: off, handleAddress: off,
      health: function (_req, res) { return res.json({ enabled: false, model: null }); },
      warm: function () {},              // fire-and-forget TTS warm-up: do nothing
      answer: dead, transcribe: dead, extractAddress: dead,   // never reached: ENABLED false short-circuits /api/ask
      normalizeLang: function () { return 'en'; }
    };
  }
}

/* ---------- AI voice assistant (OpenRouter) ----------
   Powers the mic assistant on every page. Rate-limited so a runaway page or
   abuse can't rack up API cost. If no key is set (or a call fails), the browser
   widget automatically falls back to its free offline engine. */
const assistant = optionalVoiceModule('./assistant', 'AI voice assistant');
app.get('/api/assistant/health', assistant.health);
app.post('/api/assistant', rateLimit({ windowMs: 60 * 1000, max: 20, tag: 'assistant' }), assistant.handle);
// The checkout's address form, filled by voice: what they said -> the form's fields.
app.post('/api/assistant/address', rateLimit({ windowMs: 60 * 1000, max: 20, tag: 'address' }), assistant.handleAddress);
console.log(assistant.ENABLED ? ('✓ AI voice assistant enabled via OpenRouter (' + assistant.MODEL + ')') : 'ℹ AI voice assistant off (set OPENROUTER_API_KEY) — widget uses free offline engine');

// ElevenLabs natural Indian voice (Telugu / Hindi / English). Key stays server-side.
// If unset or a call fails, the widget falls back to the free browser voice.
const tts = optionalVoiceModule('./tts', 'ElevenLabs voice');
app.get('/api/tts/health', tts.health);
// GET is the low-latency path: the widget points an <audio> straight at this URL
// and starts playing while the server is still streaming the voice out of
// ElevenLabs. POST stays for replies too long to fit in a URL, and as a fallback.
app.get('/api/tts', rateLimit({ windowMs: 60 * 1000, max: 60, tag: 'tts' }), tts.handle);
app.post('/api/tts', rateLimit({ windowMs: 60 * 1000, max: 60, tag: 'tts' }), tts.handle);
console.log(tts.ENABLED ? ('✓ ElevenLabs voice enabled (' + tts.MODEL + ')') : 'ℹ ElevenLabs voice off (set ELEVENLABS_API_KEY + ELEVENLABS_VOICE_ID) — widget uses free browser voice');

// ElevenLabs Scribe speech-to-text. This is what DETECTS which language the
// customer is speaking — the browser's own recogniser cannot. Body is raw audio,
// so it needs its own parser (the global express.json would reject it).
const stt = optionalVoiceModule('./stt', 'Speech-to-text');
app.get('/api/stt/health', stt.health);
app.post('/api/stt',
  rateLimit({ windowMs: 60 * 1000, max: 30, tag: 'stt' }),
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '6mb' }),
  stt.handle);
console.log(stt.ENABLED ? ('✓ Speech-to-text + language detection enabled (' + stt.MODEL + ')') : 'ℹ Speech-to-text off (set ELEVENLABS_API_KEY) — widget uses the browser recogniser, no auto language detect');

/* ---------- ONE TURN, ONE REQUEST ----------
   The widget used to make two round trips for every question: send the audio,
   wait, read the text, send the text back, wait again. On a phone that is a
   whole network round trip of pure silence in the middle of the turn.
   This does both here: transcribe, answer, and start making the voice — so the
   only thing the browser waits for is the finished reply. */
app.post('/api/ask',
  rateLimit({ windowMs: 60 * 1000, max: 30, tag: 'ask' }),
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '6mb' }),
  async (req, res) => {
    if (!stt.ENABLED || !assistant.ENABLED) return res.status(503).json({ error: 'ask_disabled' });
    try {
      const audio = req.body;
      if (!Buffer.isBuffer(audio) || !audio.length) return res.status(400).json({ error: 'empty' });

      const heard = await stt.transcribe(audio, req.get('Content-Type'));
      if (!heard.text) return res.json({ text: '', lang: heard.lang, reply: null, go: null });
      // Telugu letters are Telugu, whatever the detector guessed.
      if (assistant.langOfScript) heard.lang = assistant.langOfScript(heard.text, heard.lang);

      // The customer's words go back NOW, as the first line of the answer,
      // while the brain is still thinking: the widget lights up the product
      // they named a whole model round before she has anything to say about
      // it. Only when the widget asks for it (Accept: application/x-ndjson) —
      // anything else still gets the single JSON object below.
      if (/ndjson/i.test(req.get('Accept') || '')) {
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.write(JSON.stringify({ text: heard.text, lang: heard.lang }) + '\n');
      }

      // History rides along in a header: the body is the raw audio, and
      // base64-ing the audio into JSON instead would inflate the upload by a
      // third on the exact connection we are trying to save time on.
      let history = [];
      try {
        const raw = req.get('X-Dcal-History');
        if (raw) history = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      } catch (e) { history = []; }

      // The customer's situation (page, cart, signed in) rides in a second
      // small header the same way, so "add this" and "what is in my cart"
      // can be answered in this same single round trip.
      let state = null;
      try {
        const raw = req.get('X-Dcal-State');
        if (raw) state = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      } catch (e) { state = null; }

      // The checkout's address form is on their screen: what they said is
      // their details, so it becomes the form's fields, not a chat answer.
      if (req.get('X-Dcal-Form') === 'address') {
        const form = await assistant.extractAddress(heard.text);
        const fbody = { text: heard.text, lang: heard.lang, reply: null, go: null, form: form };
        if (res.headersSent) return res.end(JSON.stringify(fbody) + '\n');
        return res.json(fbody);
      }

      // A language they asked for earlier ("explain in Telugu", said in
      // English) and still want while they go on speaking the same way:
      // "te:en" = answer in Telugu while they speak English.
      let pref = null;
      const lp = /^([a-z]{2}):([a-z]{2})$/.exec(req.get('X-Dcal-Lang-Pref') || '');
      if (lp) pref = { want: lp[1], spoke: lp[2] };

      const out = await assistant.answer(heard.text, heard.lang, history, state, pref);
      // lang = the language of the ANSWER; spoke = the one they spoke in
      const body = { text: heard.text, lang: out.lang || heard.lang, spoke: heard.lang, asked: out.asked || null,
                     reply: out.reply, go: out.go, act: out.act || null };
      if (res.headersSent) return res.end(JSON.stringify(body) + '\n');   // the second, last line
      res.json(body);
    } catch (e) {
      try { console.error('ask error:', e && e.message); } catch (x) {}
      // Already streaming: the status is sent, so the error has to be a line.
      if (res.headersSent) return res.end(JSON.stringify({ error: 'ask_error' }) + '\n');
      res.status(502).json({ error: 'ask_error' });   // widget falls back to the two-step path
    }
  });

const ROOT = path.join(__dirname, '..');                 // project root (where index.html lives)
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'dcal-admin-2026';
const MONGODB_URI = process.env.MONGODB_URI || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';   // OAuth client id for Google Sign-In
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || ''; // OAuth client secret — enables the cross-browser redirect flow
const SMTP_HOST = process.env.SMTP_HOST || '';                 // email OTP sender (any SMTP provider)
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';     // e.g. https://yourdomain.com (for email images)
// Razorpay Magic Checkout (one-click) is DISABLED. The store uses the standard
// 3-step checkout (Address -> Order Summary -> Payment) with regular Razorpay.
// Force-off regardless of the MAGIC_CHECKOUT env so it can't be turned on by mistake.
const MAGIC_CHECKOUT = false;
// COD in Magic Checkout is controlled from the Razorpay Dashboard
// (Magic Checkout -> COD settings), NOT from code — Razorpay's Orders API has no
// per-order COD switch, and the shipping-info API route that could toggle it also
// forces a "Delivery Options" step into the modal, which we don't want.

/* ---------- customer sessions (signed httpOnly cookie) ----------
   A logged-in customer carries a signed token in an httpOnly cookie. Every
   customer endpoint reads identity from this token via authCustomer() — the
   client-supplied `mobile` is never trusted. This closes the IDOR where anyone
   could read another customer's orders by guessing their phone number.

   PHASE 1 NOTE: the token is currently minted by the existing login flow, which
   still trusts the phone number (the OTP is client-side). The lock is in place;
   real verification (Google Sign-In / email OTP) gets wired to the mint point in
   the next phases, which is what makes guessing a number stop working. */
const SESSION_COOKIE = 'dcal_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;            // 30 days
// "prod" = NODE_ENV=production (Render sets this). NOT based on PUBLIC_BASE_URL,
// which is the live domain even in the local .env (would break http://localhost).
const IS_PROD = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET
  || crypto.randomBytes(32).toString('hex');               // random per-boot fallback (dev only)
if (!process.env.SESSION_SECRET) {
  if (IS_PROD) { console.error('✗ SESSION_SECRET is required in production. Refusing to start.'); process.exit(1); }
  console.warn('⚠ SESSION_SECRET not set — using a random per-boot secret (logins reset on restart). Set it in .env for production.');
}
// Secure cookies: honour COOKIE_SECURE if set, else default ON for an https site.
const COOKIE_SECURE = process.env.COOKIE_SECURE
  ? /^(1|true|on|yes)$/i.test(String(process.env.COOKIE_SECURE))
  : IS_PROD;
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64urlDecode(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(); }
function signSession(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(body).digest());
  return body + '.' + sig;
}
function verifySession(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 1) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(body).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecode(body)); } catch (e) { return null; }
  if (!payload || !payload.exp || Date.now() > payload.exp) return null;
  return payload;
}
function parseCookies(req) {
  const out = {}; const h = req.headers && req.headers.cookie; if (!h) return out;
  h.split(';').forEach((p) => { const i = p.indexOf('='); if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function issueSession(res, mobile) {
  const token = signSession({ mobile: String(mobile), iat: Date.now(), exp: Date.now() + SESSION_TTL_MS });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE,
    maxAge: SESSION_TTL_MS, path: '/'
  });
}
function clearSession(res) { res.clearCookie(SESSION_COOKIE, { path: '/' }); }
// gate a route: require a valid session, expose req.customerMobile, ignore any client-sent mobile
function authCustomer(req, res, next) {
  const payload = verifySession(parseCookies(req)[SESSION_COOKIE]);
  if (!payload || !payload.mobile) return res.status(401).json({ error: 'Please sign in to continue.' });
  req.customerMobile = String(payload.mobile);
  next();
}

/* ---------- Google Sign-In verification ----------
   Verify a Google ID token (the `credential` the browser's Google button returns)
   server-side via Google's tokeninfo endpoint, then confirm it was issued for OUR
   app (aud === GOOGLE_CLIENT_ID) and that the email is verified. This is what makes
   a login real: the client can no longer just claim to be a phone number — it must
   present a token Google signed for this app. Returns the verified profile or null.
   (For high traffic, switch to local JWKS verification / google-auth-library.) */
async function verifyGoogleCredential(credential) {
  if (!GOOGLE_CLIENT_ID || !credential || typeof credential !== 'string') return null;
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    if (!r.ok) return null;
    const p = await r.json();
    if (p.aud !== GOOGLE_CLIENT_ID) return null;                                    // token must be for THIS app
    if (p.iss !== 'accounts.google.com' && p.iss !== 'https://accounts.google.com') return null;
    if (String(p.email_verified) !== 'true') return null;                          // only verified emails
    if (!p.sub) return null;
    return { sub: String(p.sub), email: String(p.email || '').toLowerCase(), name: p.name || '', picture: p.picture || '' };
  } catch (e) { return null; }
}

/* ---------- Google Sign-In (cross-browser redirect flow) ----------
   The button/One-Tap flow (google.accounts.id) relies on third-party cookies /
   FedCM, so it only works reliably in Chrome. This full-page OAuth redirect uses
   a normal top-level navigation to accounts.google.com and back, so it works in
   Safari, Firefox, Brave, Edge and mobile in-app browsers too. Requires the
   client SECRET (to exchange the code) — falls back to the button flow if unset. */
const GOOGLE_REDIRECT_ENABLED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
// Build the callback URL from the request's OWN origin so it matches whichever
// domain the user is on (each must be registered in the Google Console).
function oauthRedirectUri(req) { return req.protocol + '://' + req.get('host') + '/api/auth/google/callback'; }

/* ---------- email OTP (free fallback for customers without a Google account) ----------
   We generate a 6-digit code, email it, and store only its HMAC hash + expiry in
   memory (codes are short-lived; losing them on restart is fine). Verified emails
   then carry a short-lived signed "ticket" into the phone-binding step. SMTP is
   provider-agnostic — Gmail app-password, Brevo, Resend, etc. all work. */
let mailer = null;
if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
  const nodemailer = require('nodemailer');
  mailer = nodemailer.createTransport({ host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } });
  console.log('✓ Email OTP enabled (SMTP ' + SMTP_HOST + ')');
}
// once a real verification method exists, we stop minting sessions from a bare phone number
function secureAuthAvailable() { return !!GOOGLE_CLIENT_ID || !!mailer; }
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const emailOtps = new Map();                 // email -> { hash, exp, attempts, lastSent }
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;
function otpHash(email, code) { return crypto.createHmac('sha256', SESSION_SECRET).update(email + '|' + code).digest('hex'); }
function sweepOtps() { const now = Date.now(); for (const [k, v] of emailOtps) if (now > v.exp) emailOtps.delete(k); }
async function sendOtpEmail(to, code) {
  const subject = "Your D'Cal sign-in code";
  const text = "Your D'Cal verification code is " + code + ". It expires in 10 minutes. If you didn't request this, you can ignore this email.";
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:440px;margin:auto;padding:8px">'
    + '<h2 style="color:#0077B6;margin:0 0 8px">D\'Cal</h2>'
    + '<p style="color:#0B1220;margin:0 0 6px">Your verification code is:</p>'
    + '<p style="font-size:30px;font-weight:800;letter-spacing:6px;color:#0B1220;margin:0 0 10px">' + code + '</p>'
    + '<p style="color:#64748B;font-size:13px;margin:0">This code expires in 10 minutes. If you didn\'t request it, ignore this email.</p></div>';
  if (!mailer) { console.log('[email-otp DEV] code for ' + to + ' = ' + code + '  (set SMTP_* in .env to actually send)'); return; }
  await mailer.sendMail({ from: MAIL_FROM, to: to, subject: subject, text: text, html: html });
}

/* ---------- transactional emails (order lifecycle) ----------
   Fire-and-forget: a failed email must NEVER break an order. Customers are mailed
   at their account email (if we have one); the store gets a copy of new orders and
   cancellations at STORE_NOTIFY_EMAIL (defaults to the From address). */
const STORE_NOTIFY_EMAIL = process.env.STORE_NOTIFY_EMAIL || MAIL_FROM;
function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function sendMail(opts) {
  if (!mailer) { console.log('[mail DEV] to=' + opts.to + ' | subject=' + opts.subject); return Promise.resolve(); }
  return mailer.sendMail({ from: MAIL_FROM, to: opts.to, subject: opts.subject, text: opts.text || '', html: opts.html || '' });
}
// build an absolute, email-safe URL; pass through full URLs, prefix relative ones
function absUrl(base, u) {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (!base) return '';
  return base.replace(/\/+$/, '') + '/' + String(u).replace(/^(\.\.?\/)+/, '').replace(/^\/+/, '');
}
// site origin for email images: PUBLIC_BASE_URL if set, else derive from the request
function baseUrlFrom(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL.replace(/\/+$/, '');
  try { return req.protocol + '://' + req.get('host'); } catch (e) { return ''; }
}
function mailLayout(heading, inner, logoUrl) {
  const wordmark = '<span style="color:#fff;font-size:22px;font-weight:800;letter-spacing:.3px;vertical-align:middle">D\'Cal</span>';
  const brand = logoUrl
    ? '<img src="' + logoUrl + '" alt="" height="34" style="height:34px;width:auto;border:0;vertical-align:middle;margin-right:10px">' + wordmark
    : wordmark;
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:auto;color:#0B1220">'
    + '<div style="background:linear-gradient(135deg,#0077B6,#00B4D8);padding:18px 22px;border-radius:14px 14px 0 0">'
    + brand + '</div>'
    + '<div style="border:1px solid #E2E8F0;border-top:0;border-radius:0 0 14px 14px;padding:22px">'
    + '<h2 style="margin:0 0 12px;font-size:19px">' + heading + '</h2>' + inner
    + '<p style="color:#94A3B8;font-size:12px;margin:22px 0 0">D\'Cal · automated message, please don\'t reply.</p>'
    + '</div></div>';
}
function logoFor(base) { return absUrl(base, 'img/dcal-logo.png'); }
// Outlook can't render .webp — if a .jpg/.jpeg/.png twin exists on disk, use it
function preferRasterImage(rel) {
  if (!rel || /^https?:\/\//i.test(rel)) return rel;
  const clean = String(rel).replace(/^(\.\.?\/)+/, '').replace(/^\/+/, '');
  if (!/\.webp$/i.test(clean)) return clean;
  const stem = clean.replace(/\.webp$/i, '');
  for (const ext of ['.jpg', '.jpeg', '.png']) {
    try { if (fs.existsSync(path.join(ROOT, stem + ext))) return stem + ext; } catch (e) {}
  }
  return clean;
}
function productImgHtml(base, order) {
  const raw = order && order.image;
  const src = (raw && /^https?:\/\//i.test(raw)) ? raw : absUrl(base, preferRasterImage(raw));
  return src ? '<img src="' + src + '" alt="" width="260" style="border-radius:12px;margin:10px 0;width:260px;max-width:100%;height:auto;border:1px solid #F1F5F9">' : '';
}
function orderItemsHtml(order) {
  const items = order.items || [];
  if (!items.length) return '';
  return '<table style="width:100%;border-collapse:collapse;margin:10px 0">'
    + items.map((it) => '<tr><td style="padding:6px 0;border-bottom:1px solid #F1F5F9;font-size:14px">' + escHtml(it.title || 'Item') + ' &times; ' + (it.qty || 1) + '</td></tr>').join('')
    + '</table>';
}
function addressHtml(a) {
  a = a || {};
  const parts = [a.name, a.line, [a.city, a.state, a.pincode].filter(Boolean).join(', '), a.phone].filter(Boolean);
  return parts.length ? '<p style="margin:6px 0;color:#475569;font-size:14px">' + parts.map(escHtml).join('<br>') + '</p>' : '';
}
async function emailForMobile(mobile) {
  try { const u = await User.findOne({ mobile }); return (u && u.email) ? u.email : ''; }
  catch (e) { return ''; }
}
const STATUS_MSG = {
  'Confirmed': "We've received your order and it's confirmed.",
  'Processing': 'Your order is being prepared for dispatch.',
  'Shipped': 'Good news — your order has shipped!',
  'Out for Delivery': 'Your order is out for delivery and arriving soon.',
  'Delivered': 'Your order has been delivered. Thank you for shopping with D\'Cal!',
  'Cancelled': 'Your order has been cancelled.'
};
async function notifyOrderPlaced(order, base) {
  const logo = logoFor(base);
  const inner = '<p style="margin:0 0 6px">Hi ' + escHtml(order.customerName || 'there') + ', thanks for your order!</p>'
    + '<p style="margin:0 0 4px;color:#475569;font-size:14px">Order <b>#' + escHtml(order.orderId) + '</b> · ' + escHtml(order.total) + (order.paid ? ' · Paid' : ' · Pay on delivery') + '</p>'
    + productImgHtml(base, order)
    + orderItemsHtml(order)
    + (order.shipping > 0 ? '<p style="margin:0 0 4px;color:#475569;font-size:14px">Delivery: ' + escHtml(money(order.shipping)) + '</p>' : '')
    + (order.walletUsed > 0 ? '<p style="margin:0 0 4px;color:#0B6E4F;font-size:14px">Paid from your D\'Cal wallet: ' + escHtml(money(order.walletUsed)) + '</p>' : '')
    + (order.walletCredit > 0 ? '<p style="margin:10px 0;padding:10px 14px;background:#ECFDF5;border-radius:10px;color:#065F46;font-size:14px"><b>' + escHtml(money(order.walletCredit)) + ' is now in your D\'Cal wallet.</b> Minimum order of ' + escHtml(money(WALLET_MIN_ORDER)) + ' to use your wallet amount. <a href="' + (base || '') + '/wallet" style="color:#0077B6">See your wallet</a></p>' : '')
    + addressHtml(order.address)
    + '<p style="margin:16px 0 6px"><a href="' + (base || '') + '/track-order?order=' + encodeURIComponent(order.orderId) + '" style="display:inline-block;background:#0077B6;color:#fff;text-decoration:none;font-weight:700;padding:11px 22px;border-radius:999px;font-size:14px">Track your order →</a></p>'
    + '<p style="margin:8px 0 0;color:#475569;font-size:14px">We\'ll email you as your order progresses.</p>';
  const email = await emailForMobile(order.mobile);
  if (email) sendMail({ to: email, subject: "Your D'Cal order #" + order.orderId + ' is confirmed', html: mailLayout('Order confirmed 🎉', inner, logo), text: 'Order #' + order.orderId + ' confirmed. Total ' + order.total }).catch((e) => console.warn('order-confirm email failed:', e.message));
  if (STORE_NOTIFY_EMAIL) sendMail({ to: STORE_NOTIFY_EMAIL, subject: 'New order #' + order.orderId + ' (' + order.total + ')', html: mailLayout('New order received', inner + '<p style="font-size:13px;color:#475569">Customer mobile: ' + escHtml(order.mobile) + '</p>', logo) }).catch(() => {});
}
async function notifyStatusChange(order, base) {
  const logo = logoFor(base);
  const msg = STATUS_MSG[order.status] || ('Your order status is now: ' + order.status + '.');
  const inner = '<p style="margin:0 0 8px">' + escHtml(msg) + '</p>'
    + '<p style="margin:0 0 4px;color:#475569;font-size:14px">Order <b>#' + escHtml(order.orderId) + '</b> — status: <b>' + escHtml(order.status) + '</b></p>'
    + productImgHtml(base, order)
    + orderItemsHtml(order)
    + '<p style="margin:16px 0 0"><a href="' + (base || '') + '/track-order?order=' + encodeURIComponent(order.orderId) + '" style="display:inline-block;background:#0077B6;color:#fff;text-decoration:none;font-weight:700;padding:11px 22px;border-radius:999px;font-size:14px">Track your order →</a></p>';
  const email = await emailForMobile(order.mobile);
  if (email) sendMail({ to: email, subject: "D'Cal order #" + order.orderId + ': ' + order.status, html: mailLayout('Order update', inner, logo), text: 'Order #' + order.orderId + ' is now ' + order.status }).catch((e) => console.warn('status email failed:', e.message));
}
async function notifyOrderCancelled(order, base) {
  const logo = logoFor(base);
  const inner = '<p style="margin:0 0 8px">Your order <b>#' + escHtml(order.orderId) + '</b> has been cancelled.</p>'
    + productImgHtml(base, order)
    + orderItemsHtml(order)
    + (order.refundStatus ? '<p style="margin:8px 0 4px;color:#475569;font-size:14px">Refund: ' + escHtml(order.refundStatus) + '</p>' : '')
    + (order.cancelReason ? '<p style="margin:0;color:#475569;font-size:14px">Reason: ' + escHtml(order.cancelReason) + '</p>' : '');
  const email = await emailForMobile(order.mobile);
  if (email) sendMail({ to: email, subject: "D'Cal order #" + order.orderId + ' cancelled', html: mailLayout('Order cancelled', inner, logo), text: 'Order #' + order.orderId + ' cancelled.' }).catch(() => {});
  if (STORE_NOTIFY_EMAIL) sendMail({ to: STORE_NOTIFY_EMAIL, subject: 'Order #' + order.orderId + ' cancelled', html: mailLayout('Order cancelled', inner + '<p style="font-size:13px;color:#475569">Customer mobile: ' + escHtml(order.mobile) + '</p>', logo) }).catch(() => {});
}
// label/value table for dealership notifications (skips empty fields)
function detailTable(rows) {
  return '<table style="width:100%;border-collapse:collapse;font-size:14px">'
    + rows.filter((r) => r[1]).map((r) => '<tr><td style="padding:5px 10px 5px 0;color:#64748B;white-space:nowrap;vertical-align:top">' + escHtml(r[0]) + '</td><td style="padding:5px 0;color:#0B1220">' + escHtml(r[1]) + '</td></tr>').join('')
    + '</table>';
}
async function notifyNewDealer(dealer, base) {
  const logo = logoFor(base);
  const inner = detailTable([
    ['Name', dealer.fullName], ['Business', dealer.businessName], ['Mobile', dealer.mobile], ['Email', dealer.email],
    ['City', dealer.city], ['State', dealer.state], ['Pincode', dealer.pincode], ['Business type', dealer.businessType],
    ['Current products', dealer.currentProducts], ['Experience', dealer.experience], ['Message', dealer.message]
  ]);
  if (STORE_NOTIFY_EMAIL) sendMail({ to: STORE_NOTIFY_EMAIL, subject: 'New dealership application: ' + (dealer.fullName || dealer.businessName || dealer.mobile), html: mailLayout('New dealership application', inner, logo) }).catch(() => {});
  if (dealer.email) sendMail({ to: dealer.email, subject: "We've received your D'Cal dealership application", html: mailLayout('Application received 🤝', '<p>Hi ' + escHtml(dealer.fullName || 'there') + ", thanks for your interest in becoming a D'Cal dealer! Our team will review your application and reach out soon.</p>", logo) }).catch(() => {});
}

/* ---------- database ---------- */
let dbReady = false;
if (MONGODB_URI) {
  mongoose.connect(MONGODB_URI)
    .then(() => { dbReady = true; console.log('✓ MongoDB connected'); })
    .catch((err) => console.error('✗ MongoDB connection error:', err.message));
} else {
  console.warn('⚠ No MONGODB_URI set — running storefront only (no central data).');
}

function requireDB(res) { if (!dbReady) { res.status(503).json({ error: 'Database not connected' }); return false; } return true; }
function toNum(s) { const n = parseFloat(String(s).replace(/[^0-9.]/g, '')); return isNaN(n) ? 0 : n; }

/* ---------- Razorpay (real payments) ---------- */
const RZP_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
let razorpay = null;
if (RZP_KEY_ID && RZP_KEY_SECRET) {
  try {
    const Razorpay = require('razorpay');
    razorpay = new Razorpay({ key_id: RZP_KEY_ID, key_secret: RZP_KEY_SECRET });
    console.log('✓ Razorpay enabled');
  } catch (e) { console.error('✗ Razorpay init failed:', e.message); }
} else {
  console.warn('⚠ Razorpay keys not set — online payment runs in demo mode.');
}

/* ---------- health ---------- */
app.get('/api/health', (req, res) => res.json({ ok: true, db: dbReady, payments: !!razorpay,
  partner: partner ? partner.keyStatus() : { configured: false, hint: 'server/partner.js failed to load' },
  export: exportApi ? exportApi.keyStatus() : { configured: false, hint: 'server/export.js failed to load' },
  // whether Meta took the last event and the last Purchase (never the token)
  meta: meta ? meta.status() : { configured: false, hint: 'server/meta.js failed to load' } }));

/* ---------- payments (Razorpay) ---------- */
app.get('/api/payment/config', (req, res) => res.json({ enabled: !!razorpay, keyId: RZP_KEY_ID, magic: !!razorpay && MAGIC_CHECKOUT }));

// 1) create a Razorpay order. The amount is computed by the SERVER from the cart
//    items + coupon (never taken from the client), so it can't be tampered.
app.post('/api/payment/create-order', rateLimit({ windowMs: 10 * 60 * 1000, max: 40, tag: 'createorder' }), async (req, res) => {
  if (!razorpay) return res.status(503).json({ error: 'Razorpay not configured' });
  try {
    const { items, coupon, mobile, useWallet } = req.body || {};
    // Bind this payment to the VERIFIED session identity (not the client-sent mobile),
    // so a payment can only ever be claimed by the customer who actually made it.
    const verified = (verifySession(parseCookies(req)[SESSION_COOKIE]) || {}).mobile || '';
    const payerMobile = verified || String(mobile || '');
    // price with the SAME (verified) identity that /api/orders re-quotes with, so a
    // once-per-user coupon can't make the two disagree and save a paid order as unpaid.
    // The wallet is money, so only a signed-in session spends it — never a typed
    // number — and only when they ticked "Use wallet" in the cart.
    const q = await quoteOrder(items, coupon, payerMobile, verified && useWallet === true ? { mobile: verified } : null);
    const gone = soldOutIn(q.lines);                     // before any money moves
    if (gone.length) return res.status(409).json({ error: soldOutError(gone) });
    if (!q.ok) return res.status(400).json({ error: 'Some items could not be priced. Please refresh your cart.' });
    if (!q.total || q.total <= 0) return res.status(400).json({ error: 'empty or invalid cart' });
    // refuse BEFORE money moves: a paid order that /api/orders then rejects
    // for a second free kit would leave a payment with no order behind it
    const kp = await kitProblem(q.lines, payerMobile);
    if (kp) return res.status(409).json({ error: kp });
    const orderOpts = {
      amount: Math.round(q.total * 100),    // Razorpay works in paise
      currency: 'INR',
      receipt: 'dcal_' + Date.now(),
      // stamp the payer + total onto the Razorpay order itself, so payment can be
      // reconciled from Razorpay after a server restart (in-memory pending is lost).
      // The wallet amount too: the charge was made net of it, so the order saved
      // from this payment must spend exactly that, whatever the wallet says by then.
      // Where they came from rides along too (server/attribution.js), for an order
      // the webhook has to recover without the browser that placed it.
      notes: Object.assign({ mobile: payerMobile, total: String(q.total), wallet: String(q.wallet), shipping: String(q.shipping) },
        attribution ? attribution.toNotes(attributionOf(req), { ua: req.get('user-agent'), ip: req.ip }) : {})
    };
    // Magic Checkout: hand Razorpay the cart contents so its modal can show the
    // items and collect the address itself. Built from the SERVER-priced lines so
    // the amounts stay tamper-proof. (Coupons for Magic are configured in the
    // Razorpay Dashboard, so we price without an app coupon here.)
    if (MAGIC_CHECKOUT) {
      const base = baseUrlFrom(req);
      orderOpts.line_items_total = Math.round(q.total * 100);
      orderOpts.shipping_fee = 0;   // free shipping (Pay Online path only; COD is manual)
      orderOpts.line_items = (q.lines || []).map((l) => {
        const p = CATALOG[l.slug] || {};
        return {
          sku: l.slug,
          name: p.title || l.slug,
          description: p.desc || '',
          price: Math.round((p.price != null ? p.price : l.price) * 100),
          offer_price: Math.round(l.price * 100),
          quantity: l.qty,
          image_url: p.img ? absUrl(base, 'images/' + p.img) : '',
          product_url: base + '/product'
        };
      });
    }
    const order = await razorpay.orders.create(orderOpts);
    // remember exactly what we charged for, so verify + order-save can trust it
    pendingPayments.set(order.id, { total: q.total, discount: q.discount, code: q.code, wallet: q.wallet, amount: order.amount, mobile: payerMobile, verified: false });
    res.json({ keyId: RZP_KEY_ID, orderId: order.id, amount: order.amount, currency: order.currency });
  } catch (e) { serverErr(res, e); }
});

// 2) verify the payment signature, then mark this order_id as paid-for so the
//    order-save step can trust it. Returns the server total for display.
app.post('/api/payment/verify', async (req, res) => {
  if (!RZP_KEY_SECRET) return res.status(503).json({ error: 'Razorpay not configured' });
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return res.status(400).json({ error: 'missing fields' });
  const expected = crypto.createHmac('sha256', RZP_KEY_SECRET)
    .update(razorpay_order_id + '|' + razorpay_payment_id).digest('hex');
  const valid = expected === razorpay_signature;
  if (!valid) return res.json({ valid: false });
  // Magic Checkout COD returns a valid signature + payment id too, but the payment
  // METHOD is 'cod' and no money is captured — so a COD order must NOT be "paid".
  let cod = false, methodKnown = true;
  try { if (razorpay) { const pay = await razorpay.payments.fetch(razorpay_payment_id); cod = !!(pay && pay.method === 'cod'); } else { methodKnown = false; } }
  catch (e) { methodKnown = false; }   // couldn't read the method -> don't guess "paid"
  const pending = pendingPayments.get(razorpay_order_id);
  // Only trust the pending as verified when we KNOW the method. If the fetch failed,
  // leave it unverified so /api/orders reconciles paid/COD from Razorpay's real
  // capture status instead of defaulting a COD payment to paid.
  if (pending && methodKnown) { pending.verified = true; pending.paymentId = razorpay_payment_id; pending.cod = cod; }
  res.json({ valid: true, cod: cod, methodKnown: methodKnown, total: pending ? pending.total : null });
});

// 3) Magic Checkout: after payment/COD, fetch the address the customer entered in
//    Razorpay's modal so we can save it with the order (Magic collects it, not us).
app.get('/api/payment/magic-address/:orderId', authCustomer, async (req, res) => {
  if (!razorpay) return res.status(503).json({ error: 'Razorpay not configured' });
  try {
    const oid = String(req.params.orderId);
    const o = await razorpay.orders.fetch(oid);
    // OWNERSHIP: this order must belong to the requesting customer (via the pending
    // record or the mobile we stamped into the order notes) — no fetching strangers'
    // addresses by enumerating order ids.
    const pend = pendingPayments.get(oid);
    const owner = (pend && pend.mobile) || String((o && o.notes && o.notes.mobile) || '');
    if (!owner || owner !== req.customerMobile) return res.status(403).json({ error: 'This order is not associated with your account.' });
    const cd = (o && o.customer_details) || {};
    const sa = cd.shipping_address || cd.billing_address || {};
    const address = {
      name: cd.name || sa.name || '',
      phone: cd.contact || sa.contact || '',
      line: [sa.line1, sa.line2].filter(Boolean).join(', ') || sa.line || '',
      city: sa.city || '',
      state: sa.state || '',
      pincode: sa.zipcode || sa.zip || sa.pincode || '',
      landmark: sa.landmark || ''
    };
    res.json({ address, cod: cd.cod === true });
  } catch (e) { serverErr(res, e); }
});

/* ---------- Razorpay webhook: source of truth for prepaid payments ----------
   Signature-verified. On order.paid, if the browser never made it back to
   /api/orders (closed tab / dropped network / server restart), we recover the
   order here from the Razorpay order itself, so a real payment is never lost.
   Idempotent: skips if an order for this razorpay id / payment id already exists.
   Inactive until RAZORPAY_WEBHOOK_SECRET is set (from the Dashboard webhook). */
app.post('/api/webhooks/razorpay', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
  if (!secret) return res.status(503).end();
  const sig = String(req.headers['x-razorpay-signature'] || '');
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.from('')).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(400).end();
  res.json({ ok: true });   // ack immediately, then process
  try {
    if (!dbReady || !razorpay) return;
    const body = req.body || {};
    if (body.event !== 'order.paid') return;
    const roid = ((((body.payload || {}).order || {}).entity) || {}).id;
    const paymentId = ((((body.payload || {}).payment || {}).entity) || {}).id || '';
    if (!roid) return;
    if (await Order.findOne({ razorpayOrderId: roid })) return;         // client already saved it
    if (paymentId && await Order.findOne({ paymentId })) return;
    const full = await razorpay.orders.fetch(roid);
    const mobile = String(((full && full.notes) || {}).mobile || '');
    if (!mobile) return;
    // order.paid fires for COD too (a method:'cod' payment, no cash captured) — that
    // must NOT be recorded as paid. Read the payment method to classify it.
    let isCod = false;
    try { if (paymentId) { const pay = await razorpay.payments.fetch(paymentId); isCod = !!(pay && pay.method === 'cod'); } } catch (e) { isCod = true; }   // unknown -> safer to treat as unpaid COD
    const items = ((full && full.line_items) || []).map((li) => ({ slug: li.sku, id: li.sku, title: li.name, qty: li.quantity || 1, price: (li.offer_price || li.price || 0) / 100 }));
    const q = await quoteOrder(items, '', mobile);                      // re-price from the catalog
    const total = q.ok ? q.total : (full.amount || 0) / 100;
    const cd = (full && full.customer_details) || {};
    const sa = cd.shipping_address || cd.billing_address || {};
    const address = { name: cd.name || sa.name || '', phone: cd.contact || sa.contact || '',
      line: [sa.line1, sa.line2].filter(Boolean).join(', ') || sa.line || '',
      city: sa.city || '', state: sa.state || '', pincode: sa.zipcode || sa.zip || sa.pincode || '' };
    const notes = (full && full.notes) || {};
    // where they came from, and their browser for Meta, as create-order wrote them on the notes
    const from = attribution ? attribution.fromNotes(notes) : { attr: {}, client: {} };
    const order = await Order.create({
      orderId: await genOrderId(items), mobile, customerName: address.name || '',
      title: items.length ? (items[0].title + (items.length > 1 ? ' + ' + (items.length - 1) + ' more' : '')) : 'Order',
      total: money(total), totalNum: total, image: '', items, address,
      payment: isCod ? 'Cash on Delivery' : 'Prepaid (Razorpay)', coupon: '', discount: 0,
      // what create-order charged net of: the wallet it spent and the delivery it added
      walletUsed: Number(notes.wallet) || 0, shipping: Number(notes.shipping) || 0,
      paid: !isCod, paymentId, razorpayOrderId: roid, attribution: from.attr, status: 'Confirmed', date: Date.now(),
      statusHistory: [{ status: 'Confirmed', at: Date.now() }]
    });
    notifyOrderPlaced(order, baseUrlFrom(req)).catch(() => {});
    // no browser came back, so the server's Purchase is the only one Meta gets
    sendPurchase(order, q.ok ? q.lines : [], async () => ({ mobile, email: await emailForMobile(mobile), fbc: from.attr.fbc, fbp: from.attr.fbp,
      ip: from.client.ip, ua: from.client.ua }), baseUrlFrom(req) + '/cart');
    console.log('razorpay webhook: recovered order', order.orderId, 'for', roid);
  } catch (e) { console.error('razorpay webhook error:', e.message); }
});

/* ---------- auth (phone-only, no password) ---------- */
// returns { isNew:true } if the phone isn't registered yet, else logs the login and returns the user
app.post('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 120, tag: 'login' }), async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const { mobile, resume } = req.body || {};
    if (!mobile) return res.status(400).json({ error: 'mobile required' });
    const user = await User.findOne({ mobile });
    if (!user) return res.json({ isNew: true });
    // `resume` just refreshes the session cookie on page load — don't double-count it as a login
    if (!resume) {
      user.logins = (user.logins || 0) + 1;
      user.lastLogin = Date.now();
      await user.save();
    }
    // Phone login is UNVERIFIED (no SMS), so it NEVER mints a session — the only way
    // to get a session cookie is a real Google / email-OTP verification. The user is
    // returned for display only; every protected endpoint requires the verified cookie.
    res.json({ isNew: false, user });
  } catch (e) { serverErr(res, e); }
});

// clear the session cookie
app.post('/api/logout', (req, res) => { clearSession(res); res.json({ ok: true }); });

// public front-end config (the Google client id is public by design)
app.get('/api/config', (req, res) => { res.json({ googleClientId: GOOGLE_CLIENT_ID, googleRedirect: GOOGLE_REDIRECT_ENABLED, emailLogin: !!mailer }); });

// soft session check (no 401) — lets the client reconcile a stale local login.
// Also returns the user profile so the client can restore its header/drawer after
// the Google redirect (where it never saw a login response body).
app.get('/api/session/me', async (req, res) => {
  const p = verifySession(parseCookies(req)[SESSION_COOKIE]);
  if (!p || !p.mobile) return res.json({ loggedIn: false, mobile: null, user: null });
  let user = null;
  if (dbReady) { try { user = await User.findOne({ mobile: p.mobile }); } catch (e) {} }
  res.json({ loggedIn: true, mobile: p.mobile, user: user || null });
});

/* Email OTP: request a code -> verify it -> (first time) bind a phone number. */
app.post('/api/auth/email/request', rateLimit({ windowMs: 10 * 60 * 1000, max: 30, tag: 'emailotp' }), async (req, res) => {
  if (!requireDB(res)) return;
  try {
    sweepOtps();
    const email = String((req.body || {}).email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 160) return res.status(400).json({ error: 'Enter a valid email address.' });
    const prev = emailOtps.get(email);
    if (prev && Date.now() - prev.lastSent < OTP_RESEND_MS) return res.status(429).json({ error: 'Please wait a few seconds before requesting another code.' });
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    emailOtps.set(email, { hash: otpHash(email, code), exp: Date.now() + OTP_TTL_MS, attempts: 0, lastSent: Date.now() });
    try { await sendOtpEmail(email, code); }
    catch (e) { emailOtps.delete(email); return res.status(502).json({ error: 'Could not send the email. Please try again.' }); }
    res.json({ ok: true });
  } catch (e) { serverErr(res, e); }
});

app.post('/api/auth/email/verify', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const email = String((req.body || {}).email || '').trim().toLowerCase();
    const code = String((req.body || {}).code || '').replace(/[^0-9]/g, '');
    const rec = emailOtps.get(email);
    if (!rec || Date.now() > rec.exp) { emailOtps.delete(email); return res.status(400).json({ error: 'Code expired. Please request a new one.' }); }
    if (rec.attempts >= OTP_MAX_ATTEMPTS) { emailOtps.delete(email); return res.status(429).json({ error: 'Too many attempts. Please request a new code.' }); }
    rec.attempts++;
    if (code.length !== 6) return res.status(400).json({ error: 'Enter the 6-digit code.' });
    const ok = crypto.timingSafeEqual(Buffer.from(rec.hash), Buffer.from(otpHash(email, code)));
    if (!ok) return res.status(400).json({ error: 'Incorrect code. Please try again.' });
    emailOtps.delete(email);                 // consume on success
    const user = await User.findOne({ email });
    if (user) { issueSession(res, user.mobile); return res.json({ user }); }
    const ticket = signSession({ email: email, purpose: 'email', iat: Date.now(), exp: Date.now() + 10 * 60 * 1000 });
    res.json({ needPhone: true, ticket: ticket, profile: { email: email } });
  } catch (e) { serverErr(res, e); }
});

app.post('/api/auth/email/bind', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const payload = verifySession(b.ticket);
    if (!payload || payload.purpose !== 'email' || !payload.email) return res.status(401).json({ error: 'Verification expired. Please sign in again.' });
    const email = String(payload.email).toLowerCase();
    const existing = await User.findOne({ email });            // linked since the ticket was issued
    if (existing) { issueSession(res, existing.mobile); return res.json({ user: existing }); }
    const mobile = String(b.mobile || '').replace(/[^0-9]/g, '').slice(0, 10);
    if (mobile.length !== 10 || !/^[6-9]/.test(mobile)) return res.status(400).json({ error: 'A valid 10-digit mobile number is required.' });
    const taken = await User.findOne({ mobile });
    if (taken) return res.status(409).json({ error: 'This mobile number is already registered. Please sign in with that number instead.' });
    const user = await User.create({ mobile, email, name: '', provider: 'email', logins: 1, lastLogin: Date.now() });
    issueSession(res, mobile);
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

/* Google Sign-In: verify the credential, then either log the existing user in or,
   for a first-time Google user, tell the client to collect a phone number to bind
   (we key orders by mobile, and need it for delivery). */
app.post('/api/auth/google', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const info = await verifyGoogleCredential((req.body || {}).credential);
    if (!info) return res.status(401).json({ error: 'Google sign-in could not be verified.' });
    const user = await User.findOne({ googleId: info.sub });
    if (user) {
      user.logins = (user.logins || 0) + 1;
      user.lastLogin = Date.now();
      if (info.name && !user.name) user.name = info.name;
      if (info.picture) user.avatar = info.picture;
      if (info.email && !user.email) user.email = info.email;
      await user.save();
      issueSession(res, user.mobile);
      return res.json({ user });
    }
    // first time with this Google account — client must bind a phone next
    res.json({ needPhone: true, profile: { name: info.name, email: info.email, picture: info.picture } });
  } catch (e) { serverErr(res, e); }
});

// finish a first-time Google sign-in by binding a phone number (re-verifies the credential)
app.post('/api/auth/google/bind', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const info = await verifyGoogleCredential(b.credential);
    if (!info) return res.status(401).json({ error: 'Google sign-in could not be verified.' });
    // already linked (e.g. double-submit) — just log in
    const linked = await User.findOne({ googleId: info.sub });
    if (linked) { issueSession(res, linked.mobile); return res.json({ user: linked }); }

    const mobile = String(b.mobile || '').replace(/[^0-9]/g, '').slice(0, 10);
    if (mobile.length !== 10 || !/^[6-9]/.test(mobile)) return res.status(400).json({ error: 'A valid 10-digit mobile number is required.' });
    const taken = await User.findOne({ mobile });
    if (taken) {
      // Returning customer: the existing account carries this SAME Google-verified
      // email, so it's the same person — link Google to it and log in (don't block).
      if (taken.email && taken.email.toLowerCase() === info.email) {
        taken.googleId = info.sub;
        if (!taken.name && info.name) taken.name = info.name;
        if (info.picture) taken.avatar = info.picture;
        taken.logins = (taken.logins || 0) + 1;
        taken.lastLogin = Date.now();
        await taken.save();
        issueSession(res, taken.mobile);
        return res.json({ user: taken });
      }
      // number belongs to a different account (different email) — don't allow takeover
      return res.status(409).json({ error: 'This number is registered to a different account. Please use the email or number it was created with.' });
    }

    const user = await User.create({
      mobile, googleId: info.sub, email: info.email, name: info.name,
      avatar: info.picture, provider: 'google', logins: 1, lastLogin: Date.now()
    });
    issueSession(res, mobile);
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

/* ===== Google Sign-In: cross-browser OAuth redirect flow =====
   /start    -> redirect the browser to Google's consent screen
   /callback -> Google sends the user back here with a code; we exchange it for an
                ID token, verify it, then log in (existing user) or stash a short
                signed ticket + send the user to the phone-binding step (new user).
   /bind-session -> finish a first-time sign-in using that ticket (no credential). */
const OAUTH_STATE_COOKIE = 'dcal_oauth_state';
const GBIND_COOKIE = 'dcal_gbind';
function tmpCookie(res, name, val, ms) {
  res.cookie(name, val, { httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE, maxAge: ms, path: '/' });
}

app.get('/api/auth/google/start', (req, res) => {
  if (!GOOGLE_REDIRECT_ENABLED) return res.status(503).send('Google sign-in is not configured.');
  // signed, short-lived state (double-submitted via cookie) to stop CSRF on the callback
  const state = signSession({ purpose: 'oauth_state', n: crypto.randomBytes(8).toString('hex'), iat: Date.now(), exp: Date.now() + 10 * 60 * 1000 });
  tmpCookie(res, OAUTH_STATE_COOKIE, state, 10 * 60 * 1000);
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: oauthRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state: state,
    access_type: 'online',
    prompt: 'select_account'
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
});

app.get('/api/auth/google/callback', async (req, res) => {
  if (!GOOGLE_REDIRECT_ENABLED) return res.status(503).send('Google sign-in is not configured.');
  const fail = (why) => res.redirect('/?login=google_error&reason=' + encodeURIComponent(why || 'failed'));
  try {
    const { code, state, error } = req.query || {};
    if (error) return fail(String(error));
    const cookieState = parseCookies(req)[OAUTH_STATE_COOKIE];
    res.clearCookie(OAUTH_STATE_COOKIE, { path: '/' });
    if (!code || !state || !cookieState || String(state) !== String(cookieState) || !verifySession(String(state))) return fail('bad_state');
    if (!dbReady) return fail('db');

    // exchange the authorization code for tokens (this is why the SECRET is needed)
    const form = new URLSearchParams({
      code: String(code), client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: oauthRedirectUri(req), grant_type: 'authorization_code'
    });
    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString()
    });
    if (!tr.ok) return fail('token_exchange');
    const tok = await tr.json();
    const info = await verifyGoogleCredential(tok.id_token);   // reuse the same server-side verification
    if (!info) return fail('verify');

    // returning Google user -> log in
    const user = await User.findOne({ googleId: info.sub });
    if (user) {
      user.logins = (user.logins || 0) + 1;
      user.lastLogin = Date.now();
      if (info.name && !user.name) user.name = info.name;
      if (info.picture) user.avatar = info.picture;
      if (info.email && !user.email) user.email = info.email;
      await user.save();
      issueSession(res, user.mobile);
      return res.redirect('/?login=success');
    }
    // same verified email already on an account (e.g. email-OTP user) -> link + log in
    if (info.email) {
      const byEmail = await User.findOne({ email: info.email });
      if (byEmail) {
        byEmail.googleId = info.sub;
        if (!byEmail.name && info.name) byEmail.name = info.name;
        if (info.picture) byEmail.avatar = info.picture;
        byEmail.logins = (byEmail.logins || 0) + 1;
        byEmail.lastLogin = Date.now();
        await byEmail.save();
        issueSession(res, byEmail.mobile);
        return res.redirect('/?login=success');
      }
    }
    // first-time user: sign a short ticket carrying the verified profile, then send
    // them to the phone-binding step (we key orders + delivery by mobile).
    const ticket = signSession({ purpose: 'google', sub: info.sub, email: info.email, name: info.name, picture: info.picture, iat: Date.now(), exp: Date.now() + 15 * 60 * 1000 });
    tmpCookie(res, GBIND_COOKIE, ticket, 15 * 60 * 1000);
    return res.redirect('/?login=google_phone');
  } catch (e) { return fail('exception'); }
});

// finish a first-time redirect sign-in by binding a phone number (uses the ticket
// cookie set by /callback — no Google credential is re-sent from the browser).
app.post('/api/auth/google/bind-session', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const info = verifySession(parseCookies(req)[GBIND_COOKIE]);
    if (!info || info.purpose !== 'google' || !info.sub) return res.status(401).json({ error: 'Verification expired. Please sign in again.' });
    const linked = await User.findOne({ googleId: info.sub });
    if (linked) { res.clearCookie(GBIND_COOKIE, { path: '/' }); issueSession(res, linked.mobile); return res.json({ user: linked }); }

    const mobile = String((req.body || {}).mobile || '').replace(/[^0-9]/g, '').slice(0, 10);
    if (mobile.length !== 10 || !/^[6-9]/.test(mobile)) return res.status(400).json({ error: 'A valid 10-digit mobile number is required.' });
    const taken = await User.findOne({ mobile });
    if (taken) {
      // same Google-verified email on that number => same person: link + log in
      if (taken.email && taken.email.toLowerCase() === String(info.email || '').toLowerCase()) {
        taken.googleId = info.sub;
        if (!taken.name && info.name) taken.name = info.name;
        if (info.picture) taken.avatar = info.picture;
        taken.logins = (taken.logins || 0) + 1;
        taken.lastLogin = Date.now();
        await taken.save();
        res.clearCookie(GBIND_COOKIE, { path: '/' });
        issueSession(res, taken.mobile);
        return res.json({ user: taken });
      }
      return res.status(409).json({ error: 'This number is registered to a different account. Please use the email or number it was created with.' });
    }
    const created = await User.create({
      mobile, googleId: info.sub, email: info.email, name: info.name,
      avatar: info.picture, provider: 'google', logins: 1, lastLogin: Date.now()
    });
    res.clearCookie(GBIND_COOKIE, { path: '/' });
    issueSession(res, mobile);
    res.json({ user: created });
  } catch (e) { serverErr(res, e); }
});

// create a new account (or log in if it already exists)
app.post('/api/register', rateLimit({ windowMs: 15 * 60 * 1000, max: 120, tag: 'register' }), async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const { mobile, name, email, avatar, provider } = req.body || {};
    if (!mobile) return res.status(400).json({ error: 'mobile required' });
    let user = await User.findOne({ mobile });
    if (user) {
      user.logins = (user.logins || 0) + 1;
      user.lastLogin = Date.now();
      await user.save();
      // no session minted from an unverified phone — see /api/login
      return res.json({ user });
    }
    user = await User.create({
      mobile, name: name || '', email: email || '', avatar: avatar || '',
      provider: provider || 'phone', logins: 1, lastLogin: Date.now()
    });
    // no session minted from an unverified phone — see /api/login
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

/* ---------- dealership applications (PUBLIC form — no login required) ----------
   Every "Become a Business Partner" submission is stored here and shows up in the
   admin "Dealers" tab + its CSV export. */
app.post('/api/dealership', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const mobile = String(b.mobile || '').replace(/[^0-9]/g, '').slice(0, 15);
    if (!String(b.fullName || '').trim() || mobile.length < 10) {
      return res.status(400).json({ error: 'name & valid mobile required' });
    }
    // ONE application per mobile number — repeat submissions don't create a
    // duplicate; tell the client so it can show "already applied".
    const existing = await Dealer.findOne({ mobile });
    if (existing) return res.json({ ok: true, already: true, at: existing.createdAt });

    const pick = (k) => String(b[k] == null ? '' : b[k]).trim().slice(0, 500);
    const dealer = await Dealer.create({
      fullName: pick('fullName'), businessName: pick('businessName'), mobile: mobile,
      email: pick('email'), pincode: pick('pincode'), city: pick('city'), state: pick('state'),
      businessType: pick('businessType'), currentProducts: pick('currentProducts'),
      experience: pick('experience'), message: pick('message'), createdAt: Date.now()
    });
    notifyNewDealer(dealer, baseUrlFrom(req)).catch(() => {});
    res.json({ ok: true, already: false, id: dealer._id });
  } catch (e) { serverErr(res, e); }
});

/* ---------- profile + addresses ---------- */
app.get('/api/users/:mobile', authCustomer, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const user = await User.findOne({ mobile: req.customerMobile });
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

app.put('/api/users/:mobile', authCustomer, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const { name, email, avatar } = req.body || {};
    const set = {};
    if (name !== undefined) set.name = String(name).slice(0, 100);
    if (email !== undefined) {
      const em = String(email).trim().toLowerCase();
      if (em && (!EMAIL_RE.test(em) || em.length > 160)) return res.status(400).json({ error: 'Please enter a valid email address.' });
      // an email can belong to only one account (account-linking trusts it)
      if (em) { const clash = await User.findOne({ email: em, mobile: { $ne: req.customerMobile } }); if (clash) return res.status(409).json({ error: 'That email is already used by another account.' }); }
      set.email = em;
    }
    if (avatar !== undefined) {
      const av = String(avatar || '');
      if (av && !/^(https:\/\/|data:image\/)/i.test(av)) return res.status(400).json({ error: 'Invalid avatar image.' });
      set.avatar = av;
    }
    const user = await User.findOneAndUpdate({ mobile: req.customerMobile }, { $set: set }, { new: true });
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

app.put('/api/users/:mobile/addresses', authCustomer, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const { addresses, defaultAddressId } = req.body || {};
    const user = await User.findOneAndUpdate(
      { mobile: req.customerMobile },
      { $set: { addresses: addresses || [], defaultAddressId: defaultAddressId || null } },
      { new: true }
    );
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

/* ---------- coupons (server is the source of truth for eligibility) ----------
   `oncePerUser` coupons can be redeemed only one time per phone number. We treat
   a coupon as "already used" if the customer has a prior, non-cancelled order
   that carries that code. */
const COUPONS = {
  LX500: { type: 'flat', value: 500, min: 2000, oncePerUser: true, desc: '₹500 off orders over ₹2,000' },
  LX300: { type: 'flat', value: 300, min: 2000, oncePerUser: true, desc: '₹300 off orders over ₹2,000' },
  YASEEN200: { type: 'flat', value: 200, slugs: ['water-conditioner', 'shower-filter', 'tap-filter'], oncePerUser: true,
    desc: "₹200 off the Water Conditioner, Shower Head Filter or Tap Filter",
    only: "the D'Cal Independent House Water Conditioner, Shower Head Filter or Tap Filter" },
  VINAY200: { type: 'flat', value: 200, slugs: ['water-conditioner', 'shower-filter', 'tap-filter'], oncePerUser: true,
    desc: "₹200 off the Water Conditioner, Shower Head Filter or Tap Filter",
    only: "the D'Cal Independent House Water Conditioner, Shower Head Filter or Tap Filter" }
};
/* A coupon carrying `slugs` is limited to those catalog products: it discounts only
   those lines, and is rejected outright when the cart holds none of them. Coupons
   without `slugs` keep applying to the whole cart. */
function eligibleSubtotal(c, lines, subtotal) {
  if (!c || !c.slugs) return subtotal;
  return (lines || []).reduce((s, l) => (c.slugs.indexOf(l.slug) > -1 ? s + l.price * l.qty : s), 0);
}
function couponDiscount(c, base) {
  if (!c) return 0;
  let d = c.type === 'percent' ? Math.round(base * c.value / 100) : c.value;
  return d > base ? base : d;
}
async function couponUsedBy(mobile, code) {
  if (!mobile || !code || !dbReady) return false;
  return !!(await Order.exists({ mobile, coupon: code, status: { $ne: 'Cancelled' } }));
}

/* ---------- data/store.json: the delivery and offer numbers ----------
   The top bar, product pages, cart and shipping page show these numbers
   (js/store-facts.js reads the same file), so the charges below read them too:
   what the site says and what it charges come from one place and can't drift.
   A missing or broken file must not take the shop down, so each number falls
   back to the value it had before the file existed. */
const STORE = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'store.json'), 'utf8')); }
  catch (e) { console.warn('data/store.json unreadable, using the built-in delivery and wallet numbers:', e.message); return {}; }
})();
function storeNumber(v, fallback) { const n = Number(v); return v !== '' && v !== null && Number.isFinite(n) && n >= 0 ? n : fallback; }

/* ---------- the free Demo Kit: one per order, one per customer ----------
   It sits in the catalog at ₹0 so anyone can order it on its own. A free thing
   that can be ordered gets ordered again and again, and each one is a courier
   trip we pay for. So a phone number gets ONE: a cart may carry a single kit,
   and only while that number has no other kit order still alive (a cancelled
   one doesn't count). Same rule as a oncePerUser coupon. */
const FREE_KIT = 'demo-kit';
const KIT_CLAIMED = 'You have already claimed your free Demo Kit. It is one per customer.';
async function kitClaimedBy(mobile) {
  if (!mobile || !dbReady) return false;
  return !!(await Order.exists({ mobile, status: { $ne: 'Cancelled' }, $or: [{ 'items.slug': FREE_KIT }, { 'items.id': FREE_KIT }] }));
}
// -> '' when the cart may go ahead, else the reason to show the customer
async function kitProblem(lines, mobile) {
  const kit = (lines || []).find((l) => l.slug === FREE_KIT);
  if (!kit) return '';
  if (kit.qty > 1) return 'Only one free Demo Kit per order.';
  return (await kitClaimedBy(mobile)) ? KIT_CLAIMED : '';
}
/* The kit stays free, but on its own it ships for ₹99 (15 Oct 2026): the fee
   pays for the courier trip and turns away the orders nobody meant. When it
   rides along with a paid product it goes in the same box, free like the
   rest. Paid online only (see /api/orders): cash on delivery would let the
   very orders the fee is meant to stop through again. The fee itself is
   delivery.demoKitAloneCharge in data/store.json. */
const KIT_SHIPPING = storeNumber(STORE.delivery && STORE.delivery.demoKitAloneCharge, 99);
function shippingFor(lines) {
  return (lines || []).length && lines.every((l) => l.slug === FREE_KIT) ? KIT_SHIPPING : 0;
}
const KIT_PREPAID = "The Demo Kit's ₹" + KIT_SHIPPING.toLocaleString('en-IN') + " delivery is paid online. Please choose UPI, card or net banking.";

/* ---------- the D'Cal wallet ----------
   A store wallet, not a Demo Kit feature: for now its only money is the ₹500
   that goes in the moment a kit order is placed, but the wallet page and the
   header never say where a balance came from (asked 15 Oct 2026), so another
   source can be added as one more `walletCredit` without changing them.
   It pays only on an order of ₹3,499 or more (after any coupon) — the minimum
   the page states, word for word — and only when the customer ticks "Use
   wallet" in the order summary (`useWallet`; reaching the minimum never spends
   it by itself). Then the whole of it comes off at once: it is there to bring
   the person who tested their water back for a conditioner or a filter, not to
   discount the next washing ball.
   There is no balance column to keep in step. Like a once-per-user coupon,
   the wallet is read off the orders: each carries what it put in
   (walletCredit) and what it spent (walletUsed), and a cancelled order counts
   for neither. So cancelling an order that used the wallet puts the ₹500
   back by itself, and cancelling the kit's order takes the credit away.
   The ₹500 and the ₹3,499 are wallet.credit and wallet.minOrder in
   data/store.json. */
const WALLET_CREDIT = storeNumber(STORE.wallet && STORE.wallet.credit, 500);
const WALLET_MIN_ORDER = storeNumber(STORE.wallet && STORE.wallet.minOrder, 3499);
async function walletOf(mobile) {
  const out = { balance: 0, credited: 0, used: 0 };
  if (!mobile || !dbReady) return out;
  const rows = await Order.find({ mobile, status: { $ne: 'Cancelled' }, $or: [{ walletCredit: { $gt: 0 } }, { walletUsed: { $gt: 0 } }] },
                                { walletCredit: 1, walletUsed: 1 }).lean();
  rows.forEach((o) => { out.credited += Number(o.walletCredit) || 0; out.used += Number(o.walletUsed) || 0; });
  // an admin can cancel a kit order whose ₹500 was already spent: never below 0
  out.balance = Math.max(0, out.credited - out.used);
  return out;
}
// what the wallet takes off an order worth `goods` (after any coupon): all of
// it from the minimum up, nothing below
async function walletUsable(mobile, goods) {
  if (!(goods >= WALLET_MIN_ORDER)) return 0;
  return Math.min((await walletOf(mobile)).balance, goods);
}

/* One customer's orders are saved one at a time. Checking the wallet (or the
   kit's one-per-customer rule) and writing the order are two steps; two taps
   in two tabs could otherwise both see ₹500 and both spend it. In-process is
   enough: the store is one Render instance. */
const orderQueues = new Map();
function oneAtATime(key, fn) {
  const run = (orderQueues.get(key) || Promise.resolve()).then(fn);   // the queue's tail never rejects
  const tail = run.catch(() => {});
  orderQueues.set(key, tail);
  tail.then(() => { if (orderQueues.get(key) === tail) orderQueues.delete(key); });
  return run;
}

/* ---------- pricing (server is the source of truth for money) ----------
   Prices come from data/catalog.json, never from the browser. Each cart line is
   priced by its catalog slug (or, as a fallback, by matching the product title),
   so a tampered price/amount in the client can't change what is actually charged. */
const CATALOG = require('../data/catalog.json');
const byTitle = {};
function normTitle(s) { return String(s || '').replace(/[’‘']/g, "'").replace(/\s+/g, ' ').trim().toLowerCase(); }
Object.keys(CATALOG).forEach((slug) => { byTitle[normTitle(CATALOG[slug].title)] = slug; });
function money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
/* The Water Softener became the Water Conditioner on 30 Nov 2026. Orders placed and
   carts filled before that carry the old slug and name, and links to the old address
   are out in the world: they all still mean this product. */
const OLD_SLUG = 'water-softener', NEW_SLUG = 'water-conditioner';
byTitle[normTitle("D'Cal Independent House Water Softener")] = NEW_SLUG;
// the catalog slug a stored cart line is for (by slug, else by title), undefined if none
function slugOf(it) {
  if (it && it.slug === OLD_SLUG) return NEW_SLUG;
  return (it && CATALOG[it.slug]) ? it.slug : byTitle[normTitle(it && (it.title || it.id))];
}

/* ---------- order numbers: DC + product no. + product code + running number ----------
   e.g. DC01WS00001. The code comes from the order's MAIN product (highest unit price),
   and the 5-digit number is a per-product running count kept in the Counter collection,
   incremented atomically so two orders can never collide. NOTE: these numbers are
   sequential and therefore guessable — the store owner accepted that trade-off in
   exchange for a readable, product-tagged order number (public /track takes the number
   alone). Orders whose product can't be resolved fall back to the DC00XX##### series. */
const PRODUCT_CODE = {
  'water-conditioner':   { num: '01', code: 'WS' },   // D'Cal Independent House Water Conditioner
  'shower-filter':    { num: '02', code: 'SF' },   // D'Cal Shower Head Filter
  'tap-filter':       { num: '03', code: 'TF' },   // D'Cal Tap Filter
  'washing-ball':     { num: '04', code: 'WM' },   // D'Cal Washing Machine Ball
  'tap-tile-cleaner': { num: '05', code: 'TC' },   // D'Cal Tap & Tile Cleaner
  'demo-kit':         { num: '06', code: 'DK' }    // D'Cal Demo Kit (₹0, so any paid line outranks it)
};
// pick the order's "main" product = the highest unit-price catalog line
function mainProductCode(items) {
  const lines = priceCart(items).lines;   // [{ slug, qty, price }]
  let best = null;
  lines.forEach((l) => { if (PRODUCT_CODE[l.slug] && (!best || l.price > best.price)) best = { slug: l.slug, price: l.price }; });
  return (best && PRODUCT_CODE[best.slug]) || { num: '00', code: 'XX' };
}
// atomic per-product running number (1, 2, 3, …)
async function nextOrderSeq(code) {
  const c = await Counter.findByIdAndUpdate('order:' + code, { $inc: { seq: 1 } }, { new: true, upsert: true });
  return c.seq;
}
async function genOrderId(items) {
  const p = mainProductCode(items);
  const seq = await nextOrderSeq(p.code);
  return 'DC' + p.num + p.code + String(seq).padStart(5, '0');
}
// public image path for a cart line, resolved from the catalog (so the track page can
// show the customer a picture of what they ordered). Empty string if it can't be matched.
function itemImage(it) {
  const slug = slugOf(it);
  return (slug && CATALOG[slug].img) ? '/images/' + CATALOG[slug].img : '';
}

// price a cart -> { subtotal, lines, ok }; ok=false if any line can't be priced
function priceCart(items) {
  let subtotal = 0, ok = true; const lines = [];
  (Array.isArray(items) ? items : []).forEach((it) => {
    const qty = Math.max(1, Math.min(99, parseInt(it && it.qty, 10) || 1));
    const slug = slugOf(it);
    if (!slug) { ok = false; return; }
    subtotal += CATALOG[slug].price * qty;
    lines.push({ slug, qty, price: CATALOG[slug].price });
  });
  return { subtotal, lines, ok: ok && lines.length > 0 };
}

// full server quote: catalog pricing + coupon eligibility + delivery + wallet = the authoritative total.
// `wallet` says how the wallet is read: { mobile } = what that VERIFIED customer
// may use now; { amount } = an amount already settled (a payment was made on it);
// left out = no wallet.
async function quoteOrder(items, couponCode, mobile, wallet) {
  const { subtotal, lines, ok } = priceCart(items);
  let code = String(couponCode || '').trim().toUpperCase();
  let discount = 0;
  const c = COUPONS[code];
  // discount is computed off the ELIGIBLE lines, not the whole cart
  const base = eligibleSubtotal(c, lines, subtotal);
  if (c && base > 0 && (!c.min || base >= c.min) && !(c.oncePerUser && await couponUsedBy(mobile, code))) {
    discount = couponDiscount(c, base);
  } else { code = ''; }
  const goods = subtotal - discount;
  const shipping = shippingFor(lines);
  let used = 0;
  if (wallet && wallet.amount != null) used = Math.max(0, Math.min(Number(wallet.amount) || 0, goods));
  else if (wallet && wallet.mobile) used = await walletUsable(wallet.mobile, goods);
  return { ok, subtotal, discount, shipping, wallet: used, total: goods + shipping - used, code, lines };
}

/* ---------- out of stock ----------
   A catalog product marked "outOfStock": true stays on the site, so people can
   still read about it, but it can't be bought. Its page disables the buttons,
   and these refuse a cart that still holds one (added before it sold out, or
   by voice). Remove the flag from data/catalog.json to sell it again. */
function soldOutIn(lines) {
  return (lines || []).filter((l) => CATALOG[l.slug] && CATALOG[l.slug].outOfStock).map((l) => CATALOG[l.slug].title);
}
function soldOutError(titles) {
  return 'Sorry, ' + titles.join(' and ') + (titles.length > 1 ? ' are' : ' is') +
         ' out of stock right now. Please remove it from your cart to continue.';
}

// razorpay order_id -> the server-computed quote, so /verify and /orders can trust it
const pendingPayments = new Map();

/* ---------- measuring the Demo Kit campaign (server/attribution.js, server/meta.js) ----------
   An order is stamped with where its buyer came from, and Meta hears about
   each step from the server as well as the pixel. Both are best effort: a
   failure here is logged and the order goes ahead untouched. */
function attributionOf(req) {
  try { return attribution ? attribution.fromCookies(parseCookies(req)) : {}; } catch (e) { return {}; }
}
// who a server event is about: a verified number (never one the browser typed),
// its account's email, the click and browser ids, and the browser itself
async function metaUser(req, mobile, attr) {
  attr = attr || attributionOf(req);
  return { mobile, email: mobile && dbReady ? await emailForMobile(mobile) : '', fbc: attr.fbc, fbp: attr.fbp, ip: req.ip, ua: req.get('user-agent') };
}
// the server's Purchase for a saved order; js/auth.js fires the browser's, with the order number as event_id
// (whoFn -> the user, asked only when there is a token to send with)
function sendPurchase(order, lines, whoFn, url) {
  if (!meta || !meta.enabled()) return;
  Promise.resolve().then(whoFn).then((u) => meta.purchase(order, { lines, user: u, url })).catch(() => {});
}

// the browser's step (product seen, added, checkout, Razorpay opened, signed in),
// sent on to Meta with the browser's event_id. Priced here from the catalog; the
// browser only says which products. Answers at once and never says why.
app.post('/api/meta/event', rateLimit({ windowMs: 60 * 1000, max: 120, tag: 'metaevent' }), (req, res) => {
  res.status(204).end();
  if (!meta || !meta.enabled()) return;
  try {
    const ev = meta.fromBrowser(req.body, req.get('host'));
    if (!ev) return;
    const mobile = (verifySession(parseCookies(req)[SESSION_COOKIE]) || {}).mobile || '';
    const { subtotal, lines } = priceCart(ev.items);
    let custom = {};
    if (ev.name !== 'CompleteRegistration' && lines.length) {
      // what it would cost before any coupon or wallet: the Demo Kit alone is its ₹99 delivery
      let value = subtotal + shippingFor(lines);
      // Razorpay opened: the amount it was opened for, when that payment is this customer's
      const p = ev.razorpayOrderId ? pendingPayments.get(ev.razorpayOrderId) : null;
      if (p && mobile && p.mobile === mobile) value = p.total;
      custom = Object.assign(meta.contentData(lines), { value, currency: 'INR' });
    }
    metaUser(req, mobile)
      .then((user) => meta.send([meta.event(ev.name, { id: ev.id, url: ev.url || req.get('referer') || '', user, custom })]))
      .catch(() => {});
  } catch (e) { try { console.error('meta event:', e && e.message); } catch (x) {} }
});

// validate a coupon for a given user+cart BEFORE they pay (the authoritative check)
app.post('/api/coupon/validate', rateLimit({ windowMs: 10 * 60 * 1000, max: 60, tag: 'coupon' }), async (req, res) => {
  try {
    const body = req.body || {};
    const code = String(body.code || '').trim().toUpperCase();
    const c = COUPONS[code];
    if (!c) return res.json({ ok: false, reason: 'Invalid or expired coupon code.' });
    // price the cart here too, so a product-limited coupon is checked against what
    // is actually in it (the client's subtotal is only a display value)
    const priced = priceCart(body.items);
    const subtotal = priced.ok ? priced.subtotal : (Number(body.subtotal) || 0);
    const base = eligibleSubtotal(c, priced.lines, subtotal);
    if (c.slugs && base <= 0) return res.json({ ok: false, reason: 'This code is valid only on ' + c.only + '.' });
    if (c.min && base < c.min) return res.json({ ok: false, reason: 'Add items worth ₹' + c.min.toLocaleString('en-IN') + ' to use this code.' });
    if (c.oncePerUser) {
      if (!body.mobile) return res.json({ ok: false, reason: 'Please sign in to use this coupon.' });
      if (await couponUsedBy(body.mobile, code)) return res.json({ ok: false, reason: 'You’ve already used this coupon — it’s valid one time per customer.' });
    }
    res.json({ ok: true, code, discount: couponDiscount(c, base), desc: c.desc });
  } catch (e) { res.status(500).json({ ok: false, reason: 'Could not verify the coupon. Please try again.' }); }
});

// may this customer still claim the free Demo Kit? Asked when they tap Add to Cart on its page
// and again before the order is placed, so a second claim is turned away up front
// instead of after checkout. /api/orders re-checks with the session identity.
app.post('/api/demo-kit/check', rateLimit({ windowMs: 10 * 60 * 1000, max: 60, tag: 'demokit' }), async (req, res) => {
  try {
    const mobile = (verifySession(parseCookies(req)[SESSION_COOKIE]) || {}).mobile || String((req.body || {}).mobile || '');
    res.json((await kitClaimedBy(mobile)) ? { ok: false, reason: KIT_CLAIMED } : { ok: true });
  } catch (e) { res.json({ ok: true }); }   // can't tell -> let /api/orders decide
});

/* ---------- orders (customer) ---------- */
app.post('/api/orders', authCustomer, (req, res) => oneAtATime(req.customerMobile, () => saveOrder(req, res)));
async function saveOrder(req, res) {
  if (!requireDB(res)) return;
  try {
    const o = req.body || {};
    const mobile = req.customerMobile;          // identity from the session, not the body
    if (!o.orderId) return res.status(400).json({ error: 'orderId required' });
    const rzpId = String(o.razorpayOrderId || '');
    const pending = rzpId ? pendingPayments.get(rzpId) : null;

    // The wallet. An order paid online spends exactly what its payment was made
    // net of: create-order wrote that on the pending payment and on the Razorpay
    // order, and the charge must still match below. Anything else spends what
    // the wallet holds now, and only when they ticked "Use wallet" (useWallet).
    let settled = (pending && pending.verified && pending.mobile === mobile) ? pending.wallet : null;
    let ro = null;
    if (settled == null && razorpay && rzpId) {
      try { ro = await razorpay.orders.fetch(rzpId); } catch (e) { ro = null; }
      if (ro && String((ro.notes || {}).mobile || '') === mobile) settled = Number((ro.notes || {}).wallet) || 0;
    }

    // SERVER-AUTHORITATIVE total: re-price the cart from the catalog. Never trust
    // the client's total/discount/coupon — they are display values only.
    const q = await quoteOrder(o.items, o.coupon, mobile, settled != null ? { amount: settled } : (o.useWallet === true ? { mobile } : null));
    if (!q.ok) return res.status(400).json({ error: 'Some items could not be priced. Please refresh your cart.' });
    // once-per-user coupon backstop (defence in depth)
    if (q.code && COUPONS[q.code] && COUPONS[q.code].oncePerUser && await couponUsedBy(mobile, q.code)) {
      return res.status(409).json({ error: 'coupon already used', coupon: q.code });
    }
    // out-of-stock backstop. A verified payment is never refused here: create-order
    // already checked its cart, and refusing now would strand the money.
    const gone = soldOutIn(q.lines);
    if (gone.length && !(pending || {}).verified) {
      return res.status(409).json({ error: soldOutError(gone), outOfStock: gone });
    }

    // PAYMENT TRUST: only mark an order "paid" when a Razorpay payment was
    // verified for this exact amount. Otherwise paid stays false (e.g. COD), and
    // a client claiming paid:true with no real payment is ignored.
    let paid = false, paymentId = '', payLabel = '';
    // Honour "paid" ONLY when a verified Razorpay payment was made BY THIS customer
    // (pending.mobile === session mobile) for THIS exact amount. A Magic COD payment
    // is verified too but its method is 'cod' (no money captured) => stays UNPAID.
    if (pending && pending.verified && pending.mobile && pending.mobile === mobile && pending.amount === Math.round(q.total * 100)) {
      paymentId = pending.paymentId || '';
      // a payment id backs exactly one order — on a re-submit, return the existing order
      if (paymentId) {
        const dupe = await Order.findOne({ paymentId });
        if (dupe) { pendingPayments.delete(String(o.razorpayOrderId)); return res.json({ order: dupe }); }
      }
      if (pending.cod) { paid = false; payLabel = 'Cash on Delivery'; }
      else { paid = true; payLabel = 'Prepaid (Razorpay)'; }
      pendingPayments.delete(String(o.razorpayOrderId));   // consume — can't be reused
    } else if (razorpay && o.razorpayOrderId) {
      // RESILIENCE: no verified pending (restart / verify failed) — reconcile straight
      // from Razorpay. A captured NON-cod payment = paid; a cod payment = COD/unpaid.
      try {
        if (!ro) ro = await razorpay.orders.fetch(rzpId);
        // >= (not ===) so a dashboard-added shipping/COD fee doesn't block reconciliation
        if (ro && String((ro.notes || {}).mobile || '') === mobile && ro.amount >= Math.round(q.total * 100)) {
          const pays = await razorpay.orders.fetchPayments(String(o.razorpayOrderId));
          const list = (pays && pays.items) || [];
          const captured = list.find((p) => p.status === 'captured' && p.method !== 'cod');
          const codPay = list.find((p) => p.method === 'cod');
          if (captured) { paid = true; paymentId = captured.id; payLabel = 'Prepaid (Razorpay)'; }
          else if (codPay) { paid = false; paymentId = codPay.id; payLabel = 'Cash on Delivery'; }
          if (paymentId) { const dupe = await Order.findOne({ paymentId }); if (dupe) return res.json({ order: dupe }); }
        }
      } catch (e) { /* reconciliation failed -> stays unpaid, safer than false-paid */ }
    }
    // free Demo Kit backstop. A PAID order is never refused here: its kit was
    // checked at create-order, and refusing now would strand the payment.
    if (!paid) {
      const kp = await kitProblem(q.lines, mobile);
      if (kp) return res.status(409).json({ error: kp, demoKit: true });
    }
    // the kit on its own pays its ₹99 delivery online (shippingFor). One that came
    // through Razorpay goes ahead even when the payment can't be confirmed here:
    // refusing it would strand whatever was paid.
    if (q.shipping > 0 && !rzpId) return res.status(409).json({ error: KIT_PREPAID, demoKit: true });
    if (q.total <= 0) payLabel = 'Free order';           // nothing left to pay
    // ordering the kit puts ₹500 in the wallet — once: a paid order skipped the
    // one-per-customer check above, so it is asked here again
    const walletCredit = q.lines.some((l) => l.slug === FREE_KIT) && !(paid && await kitClaimedBy(mobile)) ? WALLET_CREDIT : 0;
    const attr = attributionOf(req);                     // the ad click (or none) behind this order

    let order;
    try {
      order = await Order.create({
        // the server assigns the order number (DC01WS00001…) from the priced items —
        // the client's suggested id is ignored so the running sequence can't be forged
        orderId: await genOrderId(o.items), mobile, customerName: o.customerName || '',
        title: o.title || '', total: money(q.total), totalNum: q.total,
        image: o.image || '', items: o.items || [], address: o.address || {},
        payment: payLabel || o.payment || '', coupon: q.code, discount: q.discount,
        shipping: q.shipping, walletUsed: q.wallet, walletCredit,
        paid, paymentId, razorpayOrderId: rzpId, attribution: attr,
        status: 'Confirmed', date: Date.now(),
        statusHistory: [{ status: 'Confirmed', at: Date.now() }]
      });
    } catch (e) {
      // concurrent double-submit hit the unique paymentId/razorpayOrderId index —
      // return the order that already exists instead of creating a duplicate.
      if (e && e.code === 11000) {
        const existing = await Order.findOne(paymentId ? { paymentId } : { razorpayOrderId: String(o.razorpayOrderId || '') });
        if (existing) return res.json({ order: existing });
      }
      throw e;
    }
    notifyOrderPlaced(order, baseUrlFrom(req)).catch(() => {});   // fire-and-forget order confirmation
    // Meta's Purchase, once: only a newly created order reaches here (a re-submit
    // returned the existing one above). Sent only when paid online, or placed COD
    // (meta.purchaseKind): a Razorpay order whose payment can't be confirmed is not a sale yet.
    sendPurchase(order, q.lines, () => metaUser(req, mobile, attr), req.get('referer') || baseUrlFrom(req) + '/cart');
    res.json({ order });
  } catch (e) { serverErr(res, e); }
}

app.get('/api/orders', authCustomer, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const orders = await Order.find({ mobile: req.customerMobile }).sort({ date: -1 });
    res.json({ orders });
  } catch (e) { serverErr(res, e); }
});

// the wallet page and the cart's "add ₹X more" read this. The rules ride along,
// so the page never states a minimum the server does not apply.
app.get('/api/wallet', authCustomer, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const w = await walletOf(req.customerMobile);
    // its history: every order that put money in or took it out, cancelled ones
    // too, so a ₹500 that came back has a line that says why
    const rows = await Order.find({ mobile: req.customerMobile, $or: [{ walletCredit: { $gt: 0 } }, { walletUsed: { $gt: 0 } }] },
                                  { orderId: 1, date: 1, status: 1, cancelledAt: 1, walletCredit: 1, walletUsed: 1, title: 1 }).sort({ date: -1 }).lean();
    res.json({
      balance: w.balance, credit: WALLET_CREDIT, minOrder: WALLET_MIN_ORDER, kitShipping: KIT_SHIPPING,
      kitClaimed: await kitClaimedBy(req.customerMobile),
      history: rows.map((o) => ({ orderId: o.orderId, title: o.title || '', date: o.date, status: o.status, cancelledAt: o.cancelledAt || null,
                                  credit: Number(o.walletCredit) || 0, used: Number(o.walletUsed) || 0 }))
    });
  } catch (e) { serverErr(res, e); }
});

// customer cancels their own order (only before it ships)
app.put('/api/orders/:orderId/cancel', authCustomer, (req, res) => oneAtATime(req.customerMobile, async () => {
  if (!requireDB(res)) return;
  try {
    const { reason } = req.body || {};
    const order = await Order.findOne({ orderId: req.params.orderId, mobile: req.customerMobile });
    if (!order) return res.status(404).json({ error: 'order not found' });
    if (['Shipped', 'Out for Delivery', 'Delivered', 'Cancelled'].indexOf(order.status) > -1)
      return res.status(400).json({ error: 'This order can no longer be cancelled.' });
    // A kit order whose ₹500 has already been spent stays: cancelling it would
    // refund the ₹99 and free the one-per-customer kit for a second ₹500.
    if (order.walletCredit > 0 && (await walletOf(req.customerMobile)).balance < order.walletCredit)
      return res.status(400).json({ error: 'The ₹' + order.walletCredit + ' wallet credit from this Demo Kit order has already been used, so it can no longer be cancelled.' });
    order.status = 'Cancelled';
    order.cancelReason = reason || '';
    order.cancelledAt = Date.now();
    order.refundStatus = (order.paid ? 'Refund initiated' : 'No payment taken') +
      (order.walletUsed > 0 ? ' · ₹' + order.walletUsed + ' back in your D\'Cal wallet' : '');   // walletOf stops counting it now
    order.statusHistory = (order.statusHistory || []).concat([{ status: 'Cancelled', at: Date.now() }]);
    await order.save();
    notifyOrderCancelled(order, baseUrlFrom(req)).catch(() => {});
    res.json({ order });
  } catch (e) { serverErr(res, e); }
}));

/* ---------- public order tracking (no login) ----------
   Look up ONE order by its number alone — the customer just pastes the number from
   their confirmation (like Amazon/Flipkart guest tracking). This is safe because new
   order numbers are unguessable (genOrderId: ~60 bits of entropy), and it's still
   rate-limited as defence-in-depth. Returns ONLY status-level fields — never the full
   address, payment id, mobile or customer name — so even a leaked number reveals no PII
   beyond the delivery city. (Older, short 8-digit numbers still resolve here.) */
app.post('/api/orders/track', rateLimit({ windowMs: 10 * 60 * 1000, max: 40, tag: 'track' }), async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const orderId = String(b.orderId || '').replace(/[^0-9A-Za-z]/g, '').slice(0, 24);
    if (!orderId) return res.status(400).json({ error: 'Enter your order number.' });
    // exact match first; fall back to case-insensitive so a hand-typed number still resolves
    let order = await Order.findOne({ orderId });
    if (!order) order = await Order.findOne({ orderId: new RegExp('^' + orderId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') });
    if (!order) return res.status(404).json({ error: 'No order found with that number. Please check the number and try again.' });
    // minimal, non-sensitive projection — enough to show status, not to leak PII
    res.json({ order: {
      orderId: order.orderId,
      status: order.status,
      date: order.date,
      title: order.title,
      total: order.total,
      paid: order.paid,
      payment: order.payment,
      items: (order.items || []).map((it) => ({ title: it.title, qty: it.qty, image: itemImage(it) })),
      city: (order.address || {}).city || '',
      refundStatus: order.refundStatus || '',
      cancelReason: order.cancelReason || '',
      cancelledAt: order.cancelledAt || null,
      statusHistory: (order.statusHistory || []).map((h) => ({ status: h.status, at: h.at }))
    } });
  } catch (e) { serverErr(res, e); }
});

/* ---------- admin (password protected) ---------- */
function adminAuth(req, res, next) {
  const pw = req.headers['x-admin-password'] || (req.body && req.body.password);
  if (pw !== ADMIN_PASSWORD) return res.status(401).json({ error: 'unauthorized' });
  next();
}

app.post('/api/admin/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 12, tag: 'adminlogin' }), (req, res) => {
  const { password } = req.body || {};
  if (password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'wrong password' });
  res.json({ ok: true });
});

app.get('/api/admin/orders', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ orders: await Order.find({}).sort({ date: -1 }) }); }
  catch (e) { serverErr(res, e); }
});

app.get('/api/admin/customers', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ customers: await User.find({}).sort({ createdAt: -1 }) }); }
  catch (e) { serverErr(res, e); }
});

app.get('/api/admin/dealers', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ dealers: await Dealer.find({}).sort({ createdAt: -1 }) }); }
  catch (e) { serverErr(res, e); }
});

app.put('/api/admin/orders/:orderId', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const set = {};
    if (b.status !== undefined) set.status = String(b.status).slice(0, 40);
    if (b.customerName !== undefined) set.customerName = String(b.customerName).slice(0, 120);
    if (b.payment !== undefined) set.payment = String(b.payment).slice(0, 60);
    if (b.address !== undefined && typeof b.address === 'object') set.address = b.address;
    const before = await Order.findOne({ orderId: req.params.orderId });
    const statusChanged = set.status !== undefined && before && before.status !== set.status;
    const update = { $set: set };
    // stamp the moment of each status change so the track page can show a dated timeline
    if (statusChanged) update.$push = { statusHistory: { status: set.status, at: Date.now() } };
    const order = await Order.findOneAndUpdate({ orderId: req.params.orderId }, update, { new: true });
    if (!order) return res.status(404).json({ error: 'not found' });
    // email the customer only when the status actually changed (e.g. Shipped -> Out for Delivery)
    if (statusChanged) notifyStatusChange(order, baseUrlFrom(req)).catch(() => {});
    res.json({ order });
  } catch (e) { serverErr(res, e); }
});

app.delete('/api/admin/orders/:orderId', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await Order.findOneAndDelete({ orderId: req.params.orderId });
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) { serverErr(res, e); }
});

/* edit / delete a customer */
app.put('/api/admin/customers/:mobile', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const set = {};
    if (b.name !== undefined) set.name = String(b.name).slice(0, 120);
    if (b.email !== undefined) set.email = String(b.email).slice(0, 160);
    const user = await User.findOneAndUpdate({ mobile: req.params.mobile }, { $set: set }, { new: true });
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json({ user });
  } catch (e) { serverErr(res, e); }
});

app.delete('/api/admin/customers/:mobile', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await User.findOneAndDelete({ mobile: req.params.mobile });
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) { serverErr(res, e); }
});

/* edit / delete a dealership application */
app.put('/api/admin/dealers/:id', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const b = req.body || {};
    const allow = ['fullName', 'businessName', 'mobile', 'email', 'pincode', 'city', 'state', 'businessType', 'currentProducts', 'experience', 'message'];
    const set = {};
    allow.forEach((k) => { if (b[k] !== undefined) set[k] = String(b[k]).slice(0, 500); });
    const dealer = await Dealer.findByIdAndUpdate(req.params.id, { $set: set }, { new: true });
    if (!dealer) return res.status(404).json({ error: 'not found' });
    res.json({ dealer });
  } catch (e) { res.status(400).json({ error: 'invalid id' }); }
});

app.delete('/api/admin/dealers/:id', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await Dealer.findByIdAndDelete(req.params.id);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'invalid id' }); }
});

/* ---------- admin UNDO: re-insert a record that was just deleted ----------
   The admin sends back the exact document it had cached (incl. its _id), so the
   restored row keeps the same id/timestamps. */
function restoreDoc(Model, body) {
  const src = (body && body.doc) || {};
  // Only copy fields that exist in THIS model's schema, and never trust a
  // client-supplied _id/__v (regenerated) — so a restore can't forge arbitrary
  // documents (e.g. an Order with paid:true and an attacker-chosen id).
  const d = {};
  Object.keys(Model.schema.paths).forEach((k) => {
    if (k === '_id' || k === '__v') return;
    if (src[k] !== undefined) d[k] = src[k];
  });
  return Model.create(d);
}
app.post('/api/admin/orders/restore', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ order: await restoreDoc(Order, req.body) }); }
  catch (e) { serverErr(res, e); }
});
app.post('/api/admin/customers/restore', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ user: await restoreDoc(User, req.body) }); }
  catch (e) { serverErr(res, e); }
});
/* ---------- voice assistant transcripts (admin "Voice assistant" tab) ----------
   The widget posts each conversation as it happens; the admin reads them,
   with what went wrong in each found by server/voicelog.js. Nothing here is
   readable without the admin password. Works without MongoDB too (a local
   file under server/, which is never served). */
const voicelog = require('./voicelog');
voicelog.setDbReady(() => dbReady);
app.post('/api/voice/log', rateLimit({ windowMs: 60 * 1000, max: 90, tag: 'voicelog' }), async (req, res) => {
  try { await voicelog.append(req.body || {}, req.get('user-agent')); } catch (e) { try { console.error('voicelog:', e && e.message); } catch (x) {} }
  res.status(204).end();                     // never make the page wait on this, never tell it why
});
app.get('/api/admin/voice', adminAuth, async (req, res) => {
  try {
    const list = (await voicelog.all(Math.min(2000, parseInt(req.query.limit, 10) || 500))).map(voicelog.summaryOf);
    const counts = {};
    list.forEach((s) => Object.keys(s.problems).forEach((p) => {
      const c = counts[p] || (counts[p] = { turns: 0, sessions: 0 });
      c.turns += s.problems[p]; c.sessions += 1;
    }));
    const waits = [].concat.apply([], list.map((s) => s.voiceMs)).sort((a, b) => a - b);
    const pct = (q) => (waits.length ? waits[Math.min(waits.length - 1, Math.floor(q * waits.length))] : null);
    res.json({
      sessions: list.map((s) => Object.assign({}, s, { voiceMs: undefined })),
      counts, problems: voicelog.PROBLEMS,
      stats: {
        sessions: list.length, turns: list.reduce((n, s) => n + s.turns, 0),
        withRed: list.filter((s) => s.red > 0).length,
        medianMs: pct(0.5), p90Ms: pct(0.9), slowShare: waits.length ? waits.filter((w) => w > voicelog.SLOW_MS).length / waits.length : 0,
        reviewed: list.filter((s) => s.review).length, achievedNo: list.filter((s) => s.review && s.review.achieved === 'no').length
      },
      slowMs: voicelog.SLOW_MS, db: dbReady
    });
  } catch (e) { serverErr(res, e); }
});
app.get('/api/admin/voice/:sid', adminAuth, async (req, res) => {
  try {
    const s = await voicelog.one(req.params.sid);
    if (!s) return res.status(404).json({ error: 'not found' });
    const a = voicelog.analyze(s);
    res.json({ session: Object.assign({}, voicelog.summaryOf(s), { voiceMs: undefined }), items: a.items, review: s.review || null });
  } catch (e) { serverErr(res, e); }
});
app.post('/api/admin/voice/:sid/review', adminAuth, rateLimit({ windowMs: 60 * 1000, max: 30, tag: 'voicereview' }), async (req, res) => {
  if (!assistant.ENABLED || !assistant.completeWith) return res.status(503).json({ error: 'AI is not configured' });
  try {
    const r = await voicelog.review(req.params.sid, assistant.completeWith);
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json({ review: r });
  } catch (e) { serverErr(res, e); }
});
app.delete('/api/admin/voice/:sid', adminAuth, async (req, res) => {
  try { await voicelog.remove(req.params.sid); res.json({ ok: true }); }
  catch (e) { serverErr(res, e); }
});

app.post('/api/admin/dealers/restore', adminAuth, async (req, res) => {
  if (!requireDB(res)) return;
  try { res.json({ dealer: await restoreDoc(Dealer, req.body) }); }
  catch (e) { serverErr(res, e); }
});

/* ---------- partner API: everything above, read only, one key (server/partner.js) ---------- */
if (partner) {
  partner.mount(app, {
    User, Order, Dealer, voicelog, CATALOG, COUPONS, PRODUCT_CODE, slugOf, itemImage, toNum, serverErr,
    dbReady: () => dbReady,
    rateLimit: rateLimit({ windowMs: 60 * 1000, max: parseInt(process.env.PARTNER_RATE_PER_MIN, 10) || 120, tag: 'partner' })
  });
}

/* ---------- orders export for the Demo Kit campaign: read only, its own key (server/export.js) ---------- */
if (exportApi) {
  exportApi.mount(app, {
    Order, CATALOG, slugOf, toNum, serverErr,
    dbReady: () => dbReady,
    rateLimit: rateLimit({ windowMs: 60 * 1000, max: 60, tag: 'export' })
  });
}

/* ---------- blog pages, sitemap.xml, robots.txt (server/blog.js) ----------
   Rendered per request from the database, so a post from Befach Creatives is
   live without a deploy. Above the clean-URL/static handlers: /blog would
   otherwise resolve to the html/blog.html shell itself. */
if (blog) {
  blog.mountPages(app, {
    dbReady: () => dbReady,
    productSlugs: Object.keys(CATALOG)
  });
}

/* ---------- addresses from before the rename ----------
   The product page and the product's own files moved from water-softener to
   water-conditioner (30 Nov 2026). Shared links, blog posts, ads, WhatsApp previews
   and order emails still point at the old addresses, so each moves on for good. */
app.get([/^\/product\/water-softener\/?$/, /^\/(?:images|videos\/amazon|data\/amazon)\/water-softener[a-z0-9.-]*$/], (req, res) => {
  const qs = req.originalUrl.slice(req.path.length);            // keep ?utm_…
  res.redirect(301, req.path.replace(OLD_SLUG, NEW_SLUG).replace(/\/$/, '') + qs);
});

/* ---------- short URLs for the B2B landing pages ----------
   The pages physically live in long-named folders (campus-water-conditioner/…), but
   we expose them at short, clean paths (/campus, /hotel, /hospital, /partner). Each
   short path serves that folder's files, so the page's own relative assets
   (styles.css, script.js, images/…) keep resolving under the short URL. The old
   long URLs are permanently redirected to the short one so there's a single
   canonical address. Registered BEFORE the clean-URL/static handlers below. */
const B2B_SHORT = [
  ['campus',   'campus-water-conditioner'],
  ['hotel',    'hotel-water-conditioner'],
  ['hospital', 'hospital-water-conditioner'],
  ['partner',  'become-a-business-partner'],
];
B2B_SHORT.forEach(function (pair) {
  const short = pair[0], folder = pair[1];
  // old long URL (/folder, /folder/, /folder/index.html) -> short canonical /short/
  const before = folder.replace(NEW_SLUG, OLD_SLUG);            // the folder's name until 30 Nov 2026
  [...new Set([folder, before])].forEach((f) => {
    app.get(['/' + f, '/' + f + '/', '/' + f + '/index.html'], (req, res) => res.redirect(301, '/' + short + '/'));
  });
  // serve the folder's files under the short path; express.static redirects
  // "/short" (no slash) -> "/short/" so relative asset paths resolve correctly.
  app.use('/' + short, express.static(path.join(ROOT, folder)));
});

/* ---------- clean product URLs (/product/<slug> instead of /product?id=<slug>) ----------
   Serve the product page for any /product/<slug>; the client reads the slug from the
   path. The single path segment keeps the page's relative assets (../css, ../js,
   ../images) resolving to root, exactly as they did at /product. The legacy
   /product?id=<slug> is 301-redirected to the clean path for one canonical URL. */
app.get('/product', (req, res, next) => {
  const id = (req.query && req.query.id) ? String(req.query.id).replace(/[^a-z0-9-]/gi, '') : '';
  if (id) return res.redirect(301, '/product/' + (id === OLD_SLUG ? NEW_SLUG : id));
  next();   // no slug -> fall through to the default product page
});
// Serve the product page with product-specific Open Graph / Twitter / JSON-LD meta
// injected, so a shared link (WhatsApp, Facebook, X, Instagram, etc.) shows the right
// image + title + price, and clicking it opens this product on the site. Social
// scrapers don't run JavaScript, so these tags MUST come from the server HTML.
const PRODUCT_HTML = path.join(ROOT, 'html', 'product.html');
// Per-product share-image override: WhatsApp/social previews are most reliable with
// JPG/PNG, so where a product's catalog image is a .webp we point the share image at
// a JPG twin when one exists (the storefront cards still use the original .webp).
// The Demo Kit's card image has no JPG twin, so its preview uses the first photo
// of its Amazon listing (a JPG on white, the same one its page gallery opens with).
const OG_IMAGE = { 'washing-ball': 'Introducing-the-D_cal-Washing-Ball.jpg', 'demo-kit': 'amazon/71167T2oEhL.jpg' };
app.get('/product/:slug', (req, res) => {
  const slug = String(req.params.slug || '');
  const p = CATALOG[slug];
  if (!p) return res.sendFile(PRODUCT_HTML);   // unknown slug -> default page
  fs.readFile(PRODUCT_HTML, 'utf8', (err, html) => {
    if (err || !html) return res.sendFile(PRODUCT_HTML);
    const base = baseUrlFrom(req) || (req.protocol + '://' + req.get('host'));
    const url = base + '/product/' + encodeURIComponent(slug);
    const img = absUrl(base, 'images/' + (OG_IMAGE[slug] || preferRasterImage(p.img)));
    const title = p.title + " — D'Cal";
    const desc = p.desc || "D'Cal — India's hard water defense system.";
    const price = Number(p.price) || 0;
    const jsonld = JSON.stringify({
      '@context': 'https://schema.org', '@type': 'Product',
      name: p.title, description: desc, image: img, sku: slug,
      brand: { '@type': 'Brand', name: "D'Cal" },
      offers: { '@type': 'Offer', priceCurrency: 'INR', price: price, availability: 'https://schema.org/' + (p.outOfStock ? 'OutOfStock' : 'InStock'), url: url }
    });
    const meta =
      '<meta property="og:type" content="product">\n' +
      '  <meta property="og:site_name" content="D\'Cal">\n' +
      '  <meta property="og:title" content="' + escHtml(title) + '">\n' +
      '  <meta property="og:description" content="' + escHtml(desc) + '">\n' +
      '  <meta property="og:image" content="' + escHtml(img) + '">\n' +
      '  <meta property="og:image:alt" content="' + escHtml(p.title) + '">\n' +
      '  <meta property="og:url" content="' + escHtml(url) + '">\n' +
      '  <meta property="product:price:amount" content="' + price + '">\n' +
      '  <meta property="product:price:currency" content="INR">\n' +
      '  <meta name="twitter:card" content="summary_large_image">\n' +
      '  <meta name="twitter:title" content="' + escHtml(title) + '">\n' +
      '  <meta name="twitter:description" content="' + escHtml(desc) + '">\n' +
      '  <meta name="twitter:image" content="' + escHtml(img) + '">\n' +
      '  <link rel="canonical" href="' + escHtml(url) + '">\n' +
      '  <script type="application/ld+json">' + jsonld + '</script>';
    let out = html.replace(/<title>[\s\S]*?<\/title>/i, '<title>' + escHtml(title) + '</title>');
    out = out.replace(/<meta\s+name="description"[^>]*>/i, '<meta name="description" content="' + escHtml(desc) + '">');
    out = out.replace(/<head([^>]*)>/i, '<head$1>\n  ' + meta);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(out);
  });
});

/* ---------- clean URLs (no “.html”, no “/html/” in the address bar) ----------
   The pages physically live in /html (plus a couple in their own folders), but
   we serve and show them as bare, professional paths like /login, /cart,
   /product. Any old “…/x.html” address is permanently redirected to its clean
   form, and clean paths are resolved back to the real file on disk. This needs
   no changes to the 500+ existing links — they keep working and just land on a
   clean URL. */

// turn a request path into a clean slug:  '/html/cart.html' -> 'cart', '/' -> ''
function cleanSlug(p) {
  return decodeURIComponent(p)
    .replace(/^\/+/, '')        // drop leading slash(es)
    .replace(/^html\//i, '')    // pages live under /html
    .replace(/\.html$/i, '')    // drop the “.html” extension
    .replace(/\/index$/i, '')   // “folder/index” -> “folder”
    .replace(/\/+$/, '');       // drop any trailing slash
}

// resolve a clean slug back to a real file on disk (or null if none matches)
function resolvePage(slug) {
  const tries = slug === ''
    ? ['index.html']
    : ['html/' + slug + '.html', slug + '.html', slug + '/index.html'];
  for (const rel of tries) {
    const fp = path.join(ROOT, rel);
    if (fp.startsWith(ROOT) && fs.existsSync(fp)) return fp;   // stay inside ROOT
  }
  return null;
}

// 1) canonicalize: 301-redirect any “.html” / “/html/…” address to its clean form
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/')) return next();
  const lower = req.path.toLowerCase();
  const isHtml = lower.endsWith('.html');
  const inHtmlDir = lower.startsWith('/html/');
  if (!isHtml && !inHtmlDir) return next();

  let target;
  // keep folder pages (e.g. /become-a-business-partner) as directory URLs so
  // their same-folder assets (script.js, styles.css) keep resolving
  if (!inHtmlDir && /\/index\.html$/i.test(req.path)) {
    target = req.path.replace(/\/index\.html$/i, '/');
  } else {
    const slug = cleanSlug(req.path);
    target = slug ? '/' + slug : '/';
  }
  const qs = req.originalUrl.slice(req.path.length);            // keep ?query=…
  if (target + qs === req.originalUrl) return next();
  res.redirect(301, target + qs);
});

/* ---------- retired account pages ----------
   Sign-in, registration and account/address management all happen in the
   on-page modal (DcalAuth) — the old standalone Shopify template pages
   (login, register, account, addresses, password reset/activation) were
   removed. Send any old link, bookmark or no-JS account-icon click to the
   homepage, where the account modal is available, instead of a 404. */
const RETIRED_PAGES = new Set([
  'login', 'register', 'account', 'addresses',
  'reset-password', 'activate-account', 'password'
]);
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (RETIRED_PAGES.has(cleanSlug(req.path))) return res.redirect(301, '/');
  next();
});

/* ---------- serve the storefront ---------- */
// Don't let anyone download the server source, dependencies or config files.
// (express.static already ignores dotfiles like .env / .git by default.)
const BLOCKED = /^\/(server|node_modules|package\.json|package-lock\.json|render\.yaml|SETUP-AND-DEPLOY\.md)(\/|$)/i;
app.use((req, res, next) => {
  if (BLOCKED.test(req.path)) return res.status(404).sendFile(path.join(ROOT, 'html', '404.html'));
  next();
});
app.use(express.static(ROOT, { dotfiles: 'ignore' }));
// unknown API route -> JSON 404 (so the page resolver below never hijacks /api)
app.all('/api/*', (req, res) => res.status(404).json({ error: 'not found' }));
// 2) clean path -> real file; anything truly unknown gets the 404 page
app.get('*', (req, res) => {
  const fp = resolvePage(cleanSlug(req.path));
  if (fp) return res.sendFile(fp);
  res.status(404).sendFile(path.join(ROOT, 'html', '404.html'));
});

// global error handler — catch body-parser/other middleware errors so we never
// leak a stack trace or internal message to the client (return safe JSON instead).
app.use((err, req, res, _next) => {
  if (!err) return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  try { console.error('unhandled error:', err.message); } catch (x) {}
  if (err.type === 'entity.parse.failed' || err.status === 400) return res.status(400).json({ error: 'Invalid request.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

app.listen(PORT, () => console.log('D\'Cal server running on http://localhost:' + PORT));
