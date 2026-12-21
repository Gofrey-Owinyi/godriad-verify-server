'use strict';
// GodriadMedia backend (Render) - v2050: v2 (payments, accounts, push) + Firestore social API, no public broker
// Paystack payments + webhook, server-side feature entitlements; no mobile-data resale.
// Cloudinary signing, push notifications (FCM via firebase-admin).
//
// Env vars (Render):
//   FIREBASE_SERVICE_ACCOUNT   full service-account JSON
//   PAYSTACK_SECRET_KEY        sk_live_... (real money) or sk_test_... (practice). Mode follows the key.
//   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET

const express = require('express');
const crypto = require('crypto');
const admin = require('firebase-admin');

const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy: needed for real client IPs
app.disable('x-powered-by');

// ---------------------------------------------------------------
// 1. FIREBASE ADMIN
// ---------------------------------------------------------------
let firebaseReady = false;
let db = null;

try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is missing');

  const serviceAccount = JSON.parse(raw);
  if (serviceAccount.private_key) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
  }

  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }

  db = admin.firestore();
  firebaseReady = true;
  console.log('[FIREBASE] Admin initialized');
} catch (error) {
  // Log only the error type: messages can contain fragments of the key.
  console.error('[FIREBASE INIT ERROR]', error && error.name);
}

const FieldValue = admin.firestore.FieldValue;

// ---------------------------------------------------------------
// 2. CONFIG
// ---------------------------------------------------------------
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_TEST_SECRET_KEY || '';
// The key decides the mode: sk_live_... charges real money, sk_test_... does not.
const paystackMode = PAYSTACK_SECRET_KEY.startsWith('sk_live_') ? 'live' : PAYSTACK_SECRET_KEY.startsWith('sk_test_') ? 'test' : '';
const paystackTestReady = !!paystackMode && process.env.PAYMENTS_PAUSED !== '1'; // PAYMENTS_PAUSED=1 is the emergency stop
const REF_RE = /^GM_[a-f0-9]{32}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

// Amounts are in the smallest unit (KES 200 = 20000). Only the server decides prices.
const PAYMENT_PRODUCTS = {
  post_boost_week: { name: 'Post Boost - 7 Days', amount: 20000, currency: 'KES', kind: 'boost', days: 7 },
  sponsored_ad_week: { name: 'Sponsored Ad - 1 Week', amount: 50000, currency: 'KES', kind: 'ad', days: 7 },
  godriad_plus_monthly: { name: 'Godriad Plus - 1 Month', amount: 20000, currency: 'KES', kind: 'feature_bundle', days: 30, features: ['vip', 'godriad_tv', 'live_worldwide'] },
  // Reel gifts: the payment goes to the founder's Paystack account; the creator gets the gift on the reel and a notification.
  gift_gold:   { name: 'Gold gift', amount: 5000, currency: 'KES', kind: 'gift', gift: 'gold' },
  gift_flower: { name: 'Flower gift', amount: 10000, currency: 'KES', kind: 'gift', gift: 'flower' }
};

// ---- Pricing per currency (major units). Paystack lets a Kenyan business charge ONLY KES and USD, so
// everything else falls back to those. USD is used for non-Kenyan users once you enable USD in Paystack and
// set PAYSTACK_CURRENCIES=KES,USD on Render. NGN/GHS/ZAR only work for businesses located in those countries. ----
const ENABLED_CURRENCIES = (process.env.PAYSTACK_CURRENCIES || 'KES').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const PRICE_TABLE = {
  post_boost_week:      { KES: 200, USD: 2, NGN: 3000, GHS: 24, ZAR: 35 },
  sponsored_ad_week:    { KES: 500, USD: 5, NGN: 7500, GHS: 60, ZAR: 90 },
  godriad_plus_monthly: { KES: 200, USD: 2, NGN: 3000, GHS: 24, ZAR: 35 },
  gift_gold:            { KES: 50, USD: 1, NGN: 750, GHS: 6, ZAR: 9 },
  gift_flower:          { KES: 100, USD: 2, NGN: 1500, GHS: 12, ZAR: 18 }
};
// The user's own currency if it is enabled; otherwise USD if enabled; otherwise the first enabled one (KES).
function chargeCurrency(profileCurrency) {
  const c = String(profileCurrency || '').toUpperCase();
  if (ENABLED_CURRENCIES.includes(c)) return c;
  if (ENABLED_CURRENCIES.includes('USD')) return 'USD';
  return ENABLED_CURRENCIES[0] || 'KES';
}
function priceFor(productId, currency) {
  const row = PRICE_TABLE[productId] || {};
  const major = row[currency] !== undefined ? row[currency] : row.KES;
  const cur = row[currency] !== undefined ? currency : 'KES';
  return { currency: cur, major, amount: Math.round(major * 100) }; // Paystack wants the smallest unit (x100)
}

// ---- Approximate exchange rates, ONLY for the "about" local price shown in the app. Real charging is KES or USD.
// These are rough estimates (units of each currency per 1 USD). Update them from time to time, or set
// RATES_PER_USD_JSON on Render, e.g. {"GBP":0.78,"INR":90}. ----
const RATES_PER_USD = { USD: 1, KES: 129, TZS: 2450, UGX: 3600, NGN: 1500, GHS: 11, ZAR: 17.5, ETB: 150, RWF: 1450, GBP: 0.76, INR: 88, CAD: 1.4 };
try {
  const o = JSON.parse(process.env.RATES_PER_USD_JSON || '{}');
  for (const [k, v] of Object.entries(o)) if (/^[A-Z]{3}$/.test(k) && Number.isFinite(v) && v > 0) RATES_PER_USD[k] = v;
} catch (e) { console.error('[RATES] RATES_PER_USD_JSON is not valid JSON, using defaults'); }
function approxLocal(major, fromCur, toCur) {
  if (!RATES_PER_USD[fromCur] || !RATES_PER_USD[toCur]) return null;
  const v = major / RATES_PER_USD[fromCur] * RATES_PER_USD[toCur];
  if (v >= 1000) return Math.round(v / 50) * 50;
  if (v >= 100) return Math.round(v / 5) * 5;
  if (v >= 10) return Math.round(v);
  return Math.round(v * 100) / 100;
}

const ALLOWED_ORIGINS = ['https://godriadmedia.vercel.app'].concat(
  (process.env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean)
);

// ---------------------------------------------------------------
// 3. SECURITY HEADERS + CORS
// ---------------------------------------------------------------
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-AppCheck');

  // Private API responses must never be stored by browsers, proxies or CDNs.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------
// 4. RATE LIMITING (in-memory; fine for one Render instance)
// ---------------------------------------------------------------
const buckets = new Map();

function hit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count++;
  return { limited: b.count > max, retryAfter: Math.ceil((b.reset - now) / 1000) };
}

// Optional shared limiter: set REDIS_URL on Render (and `npm install redis`) so several instances share one count.
// Without it, or if Redis is down, the in-memory limiter above is used, exactly as before.
let redis = null;
if (process.env.REDIS_URL) {
  try {
    const { createClient } = require('redis');
    redis = createClient({ url: process.env.REDIS_URL });
    redis.on('error', (e) => console.error('[REDIS]', e && e.message));
    redis.connect().catch(() => {});
  } catch (e) { console.error('[REDIS] package missing: run npm install redis'); redis = null; }
}

function rateLimit(name, max, windowMs, keyFn) {
  return async (req, res, next) => {
    const key = name + ':' + (keyFn ? keyFn(req) : req.ip);
    let r = null;
    if (redis && redis.isReady) {
      try {
        const k = 'rl:' + key;
        const n = await redis.incr(k);
        if (n === 1) await redis.pExpire(k, windowMs);
        const ttl = await redis.pTTL(k);
        r = { limited: n > max, retryAfter: Math.max(1, Math.ceil((ttl > 0 ? ttl : windowMs) / 1000)) };
      } catch (e) { r = null; }
    }
    if (!r) r = hit(key, max, windowMs);
    if (r.limited) {
      res.setHeader('Retry-After', String(r.retryAfter));
      return res.status(429).json({ error: 'Too many requests. Please slow down.' });
    }
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60 * 1000).unref();

// Per-IP ceiling. Many phones share one carrier IP (CGNAT), so raise IP_LIMIT_PER_MIN on Render if real users get 429s; also used for load tests from one machine.
const ipLimiter = rateLimit('ip', parseInt(process.env.IP_LIMIT_PER_MIN, 10) || 3000, 60 * 1000);
const byUid = (req) => req.firebaseUser.uid;

function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// ---------------------------------------------------------------
// 5. PAYSTACK HELPERS
// ---------------------------------------------------------------
async function paystackRequest(url, options = {}) {
  if (!paystackTestReady) throw new Error('Payments are temporarily unavailable');

  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers || {})
    }
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.status !== true) {
    console.error('[PAYSTACK API ERROR]', response.status, result.message || 'Provider request failed');
    throw new Error('Paystack request failed');
  }
  return result.data;
}

/**
 * Verify an order with Paystack and, if genuine, activate the purchase.
 * Safe to call many times (browser polling + webhook): activation happens once.
 * requiredUid: when set, the order must belong to that user.
 */
async function fulfillOrder(reference, requiredUid) {
  const orderRef = db.collection('paymentOrders').doc(reference);
  const snap = await orderRef.get();

  if (!snap.exists) return { state: 'not_found' };
  const order = snap.data();

  if (requiredUid && order.uid !== requiredUid) return { state: 'forbidden' };
  if (order.status === 'paid') {
    return { state: 'paid', alreadyProcessed: true, productId: order.productId };
  }

  const payment = await paystackRequest(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`
  );
  const meta = payment.metadata || {};

  const genuine =
    payment.status === 'success' &&
    payment.reference === reference &&
    Number(payment.amount) === Number(order.amount) &&
    payment.currency === order.currency &&
    meta.uid === order.uid &&
    meta.productId === order.productId &&
    meta.reference === reference;

  if (!genuine) return { state: 'unverified' };

  const product = PAYMENT_PRODUCTS[order.productId];
  if (!product) throw new Error('Order has an unknown product');

  const paymentRef = db.collection('payments').doc(reference);

  let giftTo = null;
  const result = await db.runTransaction(async (tx) => {
    giftTo = null;
    const freshSnap = await tx.get(orderRef);
    if (!freshSnap.exists) throw new Error('Order disappeared');
    const fresh = freshSnap.data();

    if (fresh.status === 'paid') {
      return { alreadyProcessed: true, productId: fresh.productId };
    }

    // ---- all reads first ----
    let targetRef = null;
    let targetSnap = null;
    if (product.kind === 'vip' || product.kind === 'feature_bundle') {
      targetRef = db.collection('entitlements').doc(fresh.uid);
      targetSnap = await tx.get(targetRef);
    } else if (product.kind === 'boost') {
      targetRef = db.collection('boosts').doc(String(fresh.postId));
      targetSnap = await tx.get(targetRef);
    } else if (product.kind === 'gift') {
      targetRef = db.collection('posts').doc(String(fresh.postId));
      targetSnap = await tx.get(targetRef);
    }

    // ---- then writes ----
    const now = Date.now();
    const addMs = product.days * DAY_MS;

    tx.update(orderRef, {
      status: 'paid',
      verifiedAt: FieldValue.serverTimestamp(),
      providerTransactionId: payment.id || null
    });

    tx.set(paymentRef, {
      reference,
      uid: fresh.uid,
      productId: fresh.productId,
      amount: fresh.amount,
      currency: fresh.currency,
      provider: 'paystack',
      mode: paystackMode,
      status: 'verified',
      providerTransactionId: payment.id || null,
      verifiedAt: FieldValue.serverTimestamp()
    });

    if (product.kind === 'vip' || product.kind === 'feature_bundle') {
      const current = targetSnap.exists ? Number(targetSnap.data().vipUntil) || 0 : 0;
      const until = Math.max(current, now) + addMs;
      const ent = { vipUntil: until, updatedAt: FieldValue.serverTimestamp() };
      if (product.kind === 'feature_bundle') {
        ent.featureBundle = 'godriad_plus_monthly';
        ent.features = product.features;
        ent.featureBundleUntil = until;
      }
      tx.set(targetRef, ent, { merge: true });
      tx.set(db.collection('profiles').doc(fresh.uid), { vipUntil: until }, { merge: true });
    } else if (product.kind === 'boost') {
      const current = targetSnap.exists ? Number(targetSnap.data().until) || 0 : 0;
      tx.set(db.collection('posts').doc(String(fresh.postId)), { boostedUntil: Math.max(current, now) + addMs }, { merge: true });
      tx.set(
        targetRef,
        {
          postId: String(fresh.postId),
          ownerUid: fresh.uid,
          until: Math.max(current, now) + addMs,
          reference,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    } else if (product.kind === 'gift') {
      if (targetSnap.exists) {
        tx.set(targetRef, { [product.gift === 'gold' ? 'giftGold' : 'giftFlower']: FieldValue.increment(1) }, { merge: true });
        tx.set(db.collection('gifts').doc(reference), { postId: String(fresh.postId), from: fresh.uid, to: targetSnap.data().authorId, gift: product.gift, amount: fresh.amount, currency: fresh.currency, createdAt: FieldValue.serverTimestamp() });
        giftTo = targetSnap.data().authorId;
      }
    } else if (product.kind === 'ad') {
      // Paid ads wait for human approval before they are shown.
      tx.set(db.collection('ads').doc(reference), {
        uid: fresh.uid,
        reference,
        business: fresh.ad.business,
        text: fresh.ad.text,
        phone: fresh.ad.phone,
        durationDays: product.days,
        status: 'pending_review',
        createdAt: FieldValue.serverTimestamp()
      });
    }

    return { alreadyProcessed: false, productId: fresh.productId };
  });

  if (!result.alreadyProcessed) track('payments');
  if (!result.alreadyProcessed && giftTo && product.kind === 'gift') notify(giftTo, order.uid, 'gift', { postId: String(order.postId), gift: product.gift }).catch(() => {});
  if (typeof boostCache !== 'undefined') boostCache.t = 0; // show a new boost right away
  return { state: 'paid', ...result };
}

// ---------------------------------------------------------------
// 6. PAYSTACK WEBHOOK (must be BEFORE express.json: needs the raw body)
// ---------------------------------------------------------------
app.post(
  '/payments/webhook',
  express.raw({ type: '*/*', limit: '1mb' }),
  async (req, res) => {
    try {
      if (!paystackTestReady || !db) return res.sendStatus(503);

      const signature = String(req.headers['x-paystack-signature'] || '');
      const expected = crypto
        .createHmac('sha512', PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest('hex');

      if (!safeEqual(signature, expected)) return res.sendStatus(401);

      const event = JSON.parse(req.body.toString('utf8'));
      const ref = event && event.data && event.data.reference;

      if (event.event === 'charge.success' && typeof ref === 'string' && REF_RE.test(ref)) {
        // Never trust the webhook body for amounts: re-verify with Paystack.
        await fulfillOrder(ref, null);
      }
      return res.sendStatus(200);
    } catch (error) {
      console.error('[WEBHOOK ERROR]', error.message);
      return res.sendStatus(500); // Paystack will retry
    }
  }
);

// ---------------------------------------------------------------
// 7. JSON PARSER (small limit) + LOGGING
// ---------------------------------------------------------------
app.use(express.json({ limit: '100kb' }));

app.use((req, res, next) => {
  console.log(`[REQUEST] ${req.method} ${req.path}`);
  next();
});

app.use(ipLimiter);

// Firebase App Check: proves a request comes from the real GodriadMedia app, not a script.
// APP_CHECK_MODE: empty = off (default) | report = only count bad/missing tokens (analytics "appcheck_failed") | enforce = refuse them.
// Needs the reCAPTCHA v3 key in the frontend (APP_CHECK_KEY). Start with report, check the numbers, then enforce.
const APP_CHECK_MODE = process.env.APP_CHECK_MODE || '';
const APP_CHECK_OPEN = new Set(['/', '/healthz', '/readyz', '/api/config', '/payments/webhook']);
app.use(async (req, res, next) => {
  if (!APP_CHECK_MODE || !firebaseReady || req.method === 'OPTIONS' || APP_CHECK_OPEN.has(req.path) || req.path.startsWith('/peerjs')) return next();
  const t = req.headers['x-firebase-appcheck'];
  if (typeof t === 'string' && t) { try { await admin.appCheck().verifyToken(t); return next(); } catch (e) { /* fall through */ } }
  track('appcheck_failed');
  if (APP_CHECK_MODE === 'enforce') return res.status(401).json({ error: 'App check failed. Please reload or update the app.' });
  next();
});

// ---------------------------------------------------------------
// 8. FIREBASE LOGIN VERIFICATION
// ---------------------------------------------------------------
function makeAuth(checkRevoked) {
  return async function (req, res, next) {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'Authentication service unavailable' });
    }

    const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Firebase login required' });

    try {
      const decoded = await admin.auth().verifyIdToken(match[1], checkRevoked);
      if (decoded.banned) return res.status(403).json({ error: 'This account is suspended' });
      req.firebaseUser = decoded;
      try { trackActive(decoded.uid); } catch (e) { /* ignore */ }
      return next();
    } catch (error) {
      return res.status(401).json({ error: 'Invalid or expired login token' });
    }
  };
}

const requireFirebaseAuth = makeAuth(false);
// Sensitive account actions also check that the session was not revoked.
const requireStrictAuth = makeAuth(true);

// ---------------------------------------------------------------
// 9. HEALTH CHECK (no internal details)
// ---------------------------------------------------------------
app.get('/', (req, res) => {
  res.json({ service: 'GodriadMedia Server', status: 'running' });
});

// ---------------------------------------------------------------
// 10. INITIALIZE A PAYMENT
// ---------------------------------------------------------------
function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '';
}

app.post(
  '/payments/initialize',
  requireFirebaseAuth,
  rateLimit('pay-init', 10, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      if (!paystackTestReady) return res.status(503).json({ error: 'Payments are temporarily unavailable' });
      if (!db) return res.status(503).json({ error: 'Payment database unavailable' });

      const uid = req.firebaseUser.uid;
      const { productId, customerEmail } = req.body || {};
      const product = Object.prototype.hasOwnProperty.call(PAYMENT_PRODUCTS, productId)
        ? PAYMENT_PRODUCTS[productId]
        : null;

      if (!product) return res.status(400).json({ error: 'Invalid product' });
      const acct = await db.collection('users').doc(uid).get();
      const acctData = acct.exists ? acct.data() : {};
      let payEmail = customerEmail;
      if (!isValidEmail(payEmail)) payEmail = acctData.email || null; // the email saved on the account
      const price = priceFor(productId, chargeCurrency(acctData.currency));
      if (!isValidEmail(payEmail)) {
        return res.status(400).json({ error: 'A valid email address is required' });
      }

      // Product-specific details, validated BEFORE any money is requested.
      const extra = {};
      if (product.kind === 'boost') {
        const postId = cleanText(req.body.postId, 128);
        if (!postId) return res.status(400).json({ error: 'postId is required to boost a post' });
        const target = await db.collection('posts').doc(postId).get();
        if (!target.exists || target.data().authorId !== uid) {
          return res.status(403).json({ error: 'You can only boost your own post.' });
        }
        extra.postId = postId;
      }
      if (product.kind === 'gift') {
        const postId = cleanText(req.body.postId, 128);
        if (!postId) return res.status(400).json({ error: 'postId is required to send a gift' });
        const target = await db.collection('posts').doc(postId).get();
        const td = target.exists ? target.data() : null;
        if (!td || !(await canSeePost(uid, td)) || (td.type !== 'reel' && td.type !== 'video')) return res.status(404).json({ error: 'Reel not found' });
        if (td.authorId === uid) return res.status(403).json({ error: 'You cannot send a gift to yourself.' });
        if (await blockedEither(uid, td.authorId)) return res.status(403).json({ error: 'You cannot send a gift to this person.' });
        extra.postId = postId;
      }
      if (product.kind === 'ad') {
        const ad = req.body.ad || {};
        const business = cleanText(ad.business, 80);
        const text = cleanText(ad.text, 300);
        if (!business || !text) {
          return res.status(400).json({ error: 'Ad business name and text are required' });
        }
        extra.ad = { business, text, phone: cleanText(ad.phone, 30) };
      }

      const reference = `GM_${crypto.randomUUID().replace(/-/g, '')}`;
      const orderRef = db.collection('paymentOrders').doc(reference);

      await orderRef.set({
        reference,
        uid,
        productId,
        productName: product.name,
        amount: price.amount,
        currency: price.currency,
        customerEmail: payEmail,
        ...extra,
        status: 'initializing',
        createdAt: FieldValue.serverTimestamp()
      });

      try {
        const payment = await paystackRequest('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          body: JSON.stringify({
            email: payEmail,
            amount: price.amount,
            currency: price.currency,
            reference,
            metadata: { uid, productId, reference },
            callback_url: 'https://godriadmedia.vercel.app/?pay=' + reference
          })
        });

        await orderRef.update({
          status: 'pending',
          authorizationUrl: payment.authorization_url || null,
          accessCode: payment.access_code || null,
          updatedAt: FieldValue.serverTimestamp()
        });

        return res.json({
          success: true,
          mode: paystackMode,
          reference,
          authorization_url: payment.authorization_url,
          access_code: payment.access_code
        });
      } catch (error) {
        await orderRef
          .update({ status: 'initialization_failed', updatedAt: FieldValue.serverTimestamp() })
          .catch(() => {});
        throw error;
      }
    } catch (error) {
      console.error('[PAYMENT INITIALIZE ERROR]', error.message);
      return res.status(502).json({ success: false, error: 'Unable to initialize payment' });
    }
  }
);

// ---------------------------------------------------------------
// 11. VERIFY A PAYMENT (browser polling) - activation is done by fulfillOrder
// ---------------------------------------------------------------
async function verifyPayment(req, res) {
  try {
    if (!paystackTestReady) return res.status(503).json({ paid: false, error: 'Payments are temporarily unavailable' });
    if (!db) return res.status(503).json({ paid: false, error: 'Payment database unavailable' });

    const { reference } = req.body || {};
    if (typeof reference !== 'string' || !REF_RE.test(reference)) {
      return res.status(400).json({ paid: false, error: 'Invalid payment reference' });
    }

    const r = await fulfillOrder(reference, req.firebaseUser.uid);

    if (r.state === 'not_found') return res.status(404).json({ paid: false, error: 'Payment order not found' });
    if (r.state === 'forbidden') {
      return res.status(403).json({ paid: false, error: 'This payment does not belong to this account' });
    }
    if (r.state === 'unverified') return res.json({ paid: false, error: 'Payment has not been verified' });

    return res.json({
      paid: true,
      alreadyProcessed: !!r.alreadyProcessed,
      reference,
      productId: r.productId,
      mode: paystackMode
    });
  } catch (error) {
    console.error('[PAYMENT VERIFY ERROR]', error.message);
    return res.status(500).json({ paid: false, error: 'Unable to verify payment' });
  }
}

const verifyLimiter = rateLimit('pay-verify', 60, 10 * 60 * 1000, byUid);
app.post('/payments/verify', requireFirebaseAuth, verifyLimiter, verifyPayment);
app.post('/verify', requireFirebaseAuth, verifyLimiter, verifyPayment);

// ---------------------------------------------------------------
// 12. Mobile data resale removed. Godriad feature access is sold via verified Paystack products.
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// 13. CLOUDINARY SIGNING
// ---------------------------------------------------------------
const GM_PRESET_FOLDERS = {
  godriad_profile: 'godriadmedia/profile-photos',
  godriad_post: 'godriadmedia/post-images',
  godriad_reel: 'godriadmedia/videos'
};

// Optional: CLOUDINARY_ENFORCE_FORMATS=1 makes Cloudinary reject anything that is not a normal photo/video file type.
const GM_PRESET_FORMATS = { godriad_profile: 'jpg,jpeg,png,webp,gif,heic,heif', godriad_post: 'jpg,jpeg,png,webp,gif,heic,heif', godriad_reel: 'mp4,mov,webm,m4v' };

app.post(
  '/sign-cloudinary',
  requireFirebaseAuth,
  rateLimit('sign', 100, 60 * 60 * 1000, byUid),
  (req, res) => {
    try {
      const { CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, CLOUDINARY_CLOUD_NAME } = process.env;
      if (!CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET || !CLOUDINARY_CLOUD_NAME) {
        return res.status(503).json({ error: 'Cloudinary configuration is incomplete' });
      }

      const { preset } = req.body || {};
      if (typeof preset !== 'string' || !Object.prototype.hasOwnProperty.call(GM_PRESET_FOLDERS, preset)) {
        return res.status(400).json({ error: 'Preset not allowed' });
      }

      const timestamp = Math.floor(Date.now() / 1000);
      const folder = GM_PRESET_FOLDERS[preset];

      // Cloudinary: params sorted alphabetically, then the secret appended.
      const formats = process.env.CLOUDINARY_ENFORCE_FORMATS === '1' ? GM_PRESET_FORMATS[preset] : '';
      const toSign = (formats ? `allowed_formats=${formats}&` : '') + `folder=${folder}&timestamp=${timestamp}&upload_preset=${preset}`;
      const signature = crypto.createHash('sha1').update(toSign + CLOUDINARY_API_SECRET).digest('hex');

      return res.json({ timestamp, signature, api_key: CLOUDINARY_API_KEY, folder, cloud_name: CLOUDINARY_CLOUD_NAME, ...(formats ? { allowed_formats: formats } : {}) });
    } catch (error) {
      console.error('[CLOUDINARY SIGN ERROR]', error.message);
      return res.status(500).json({ error: 'Unable to create Cloudinary signature' });
    }
  }
);

// ---------------------------------------------------------------
// 14. PUSH NOTIFICATIONS (replaces the old unauthenticated server.js)
// ---------------------------------------------------------------
// The server writes the notification text itself. Clients cannot choose a
// title/body/link, so nobody can use this to send spam or phishing, and
// message content never travels through push.
const UID_RE = /^[A-Za-z0-9]{6,128}$/;
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://godriadmedia.vercel.app').replace(/\/+$/, '');
const LANGS = ['en', 'sw', 'fr', 'es', 'ar', 'hi'];
// The sender's real name is the title; the server writes the body. Message text never travels through push.
const PUSH_BODY = {
  en: { message: 'sent you a message', call: 'is calling you', like: 'liked your post', comment: 'commented on your post', follow: 'started following you', group_add: 'added you to a group' },
  sw: { message: 'amekutumia ujumbe', call: 'anakupigia simu', like: 'amependa chapisho lako', comment: 'ametoa maoni kwenye chapisho lako', follow: 'ameanza kukufuata', group_add: 'amekuongeza kwenye kikundi' },
  fr: { message: 'vous a envoyé un message', call: 'vous appelle', like: 'a aimé votre publication', comment: 'a commenté votre publication', follow: 'a commencé à vous suivre', group_add: 'vous a ajouté à un groupe' },
  es: { message: 'te envió un mensaje', call: 'te está llamando', like: 'le gustó tu publicación', comment: 'comentó tu publicación', follow: 'empezó a seguirte', group_add: 'te añadió a un grupo' },
  ar: { message: 'أرسل لك رسالة', call: 'يتصل بك', like: 'أعجبه منشورك', comment: 'علّق على منشورك', follow: 'بدأ بمتابعتك', group_add: 'أضافك إلى مجموعة' },
  hi: { message: 'ने आपको संदेश भेजा', call: 'आपको कॉल कर रहा है', like: 'ने आपकी पोस्ट को पसंद किया', comment: 'ने आपकी पोस्ट पर टिप्पणी की', follow: 'ने आपको फ़ॉलो करना शुरू किया', group_add: 'ने आपको एक समूह में जोड़ा' }
};
// private-account requests and gifts also reach the phone (English text in every language)
for (const l of Object.keys(PUSH_BODY)) Object.assign(PUSH_BODY[l], { follow_request: 'requested to follow you', follow_accept: 'accepted your follow request', gift: 'sent you a gift on your reel', reel: 'posted a new reel', missed: 'Missed call', group_invite: 'invited you to join a group' });
const PUSH_KINDS = Object.keys(PUSH_BODY.en);
const PREF_OF = { message: 'message', group_add: 'message', call: 'call', like: 'like', comment: 'comment', follow: 'follow', follow_request: 'follow', follow_accept: 'follow', gift: 'like', reel: 'reel', missed: 'call', group_invite: 'message' };
const PREF_KEYS = ['message', 'call', 'like', 'comment', 'follow', 'reel'];

function pushTarget(type, fromUid, extra) {
  if ((type === 'message' || type === 'group_add' || type === 'group_invite') && extra && extra.convId) return 'chat:' + extra.convId;
  if ((type === 'like' || type === 'comment') && extra && extra.postId) return 'post:' + extra.postId;
  if (type === 'follow' || type === 'follow_accept') return 'user:' + fromUid;
  if (type === 'gift' && extra && extra.postId) return 'post:' + extra.postId;
  if (type === 'reel' && extra && extra.postId) return 'post:' + extra.postId;
  return '';
}

// helpers used by routes below (must be defined before first use)
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
app.post('/push/register', requireFirebaseAuth, rateLimit('push-reg', 20, 60 * 60 * 1000, byUid), async (req, res) => {
  try {
    const token = req.body && req.body.fcmToken;
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return res.status(400).json({ ok: false, error: 'Invalid token' });
    const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
    // Keyed by the VERIFIED uid, so nobody can register a token for someone else. Preferences are kept.
    const ref = db.collection('pushTokens').doc(req.firebaseUser.uid);
    const old = await ref.get(), prev = old.exists && Array.isArray(old.data().tokens) ? old.data().tokens : [];
    const tokens = [token, ...prev.filter((x) => x !== token)].slice(0, 5); // newest first, at most 5 phones per account
    await ref.set({ token, tokens, lang, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return res.json({ ok: true, serverEnabled: process.env.PUSH_ENABLED === '1' });
  } catch (error) { console.error('[PUSH REGISTER ERROR]', error.message); return res.status(500).json({ ok: false }); }
});
app.post('/push/unregister', requireFirebaseAuth, rateLimit('push-unreg', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await db.collection('pushTokens').doc(req.firebaseUser.uid).delete();
  res.json({ ok: true });
}));
app.get('/push/status', requireFirebaseAuth, rateLimit('push-status', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const s = await db.collection('pushTokens').doc(req.firebaseUser.uid).get(), d = s.exists ? s.data() : {};
  const prefs = {}; PREF_KEYS.forEach((k) => { prefs[k] = !(d.prefs && d.prefs[k] === false); });
  res.json({ serverEnabled: process.env.PUSH_ENABLED === '1', registered: !!d.token, prefs });
}));
app.post('/push/prefs', requireFirebaseAuth, rateLimit('push-prefs', 60, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const p = (req.body || {}).prefs || {}, prefs = {};
  PREF_KEYS.forEach((k) => { if (typeof p[k] === 'boolean') prefs[k] = p[k]; });
  if (Object.keys(prefs).length) await db.collection('pushTokens').doc(req.firebaseUser.uid).set({ prefs }, { merge: true });
  res.json({ ok: true });
}));

// Sends one push. Used by /push/send, the chat endpoints and the social API (likes, comments, follows, groups).
// Signed token that lets the notification's "Decline" button hang up a ringing call without the app being open.
// Derived from a server-only secret (the Firebase service account), valid only for that call id + callee.
const PUSH_SECRET = crypto.createHash('sha256').update('push-action:' + (process.env.PUSH_ACTION_SECRET || process.env.FIREBASE_SERVICE_ACCOUNT || 'dev')).digest();
const callToken = (callId, uid) => crypto.createHmac('sha256', PUSH_SECRET).update(callId + '|' + uid).digest('hex');
// Real app-icon number: unread notifications (likes, comments, follows, missed calls...) + unread chats. Counted on the server so the
// number on the phone's home screen is right even while the app is fully closed.
async function badgeCount(uid) {
  try {
    const [n, convs] = await Promise.all([
      db.collection('users').doc(uid).collection('notifications').where('read', '==', false).count().get(),
      db.collection('conversations').where('members', 'array-contains', uid).limit(100).get()
    ]);
    const ms = (t) => (t && t.toMillis ? t.toMillis() : 0);
    const chats = convs.docs.filter((d) => { const c = d.data(); return c.lastMessage && c.lastSenderId !== uid && (!c.reads || !c.reads[uid] || ms(c.reads[uid]) < ms(c.updatedAt)); }).length;
    return Math.min(999, (n.data().count || 0) + chats);
  } catch (e) { return -1; }
}
async function sendPush(toUid, fromUid, type, extra) {
  if (process.env.PUSH_ENABLED !== '1' || !db) return;
  if (!PUSH_KINDS.includes(type) || toUid === fromUid) return;
  if (hit('push-pair:' + fromUid + '>' + toUid + ':' + type, 10, 60 * 1000).limited) return;
  const [isBlocked, tokenSnap] = await Promise.all([blockedEither(toUid, fromUid), db.collection('pushTokens').doc(toUid).get()]);
  if (isBlocked || !tokenSnap.exists) return;
  const t = tokenSnap.data();
  if (!t.token || (t.prefs && t.prefs[PREF_OF[type]] === false)) return;
  const lang = PUSH_BODY[t.lang] ? t.lang : 'en';
  const name = (await authorOf(fromUid)).name;
  const url = FRONTEND_URL + '/' + (pushTarget(type, fromUid, extra) ? '?go=' + encodeURIComponent(pushTarget(type, fromUid, extra)) : '');
  const tag = type + ':' + (extra && (extra.convId || extra.postId || extra.callId) || fromUid);
  const icon = process.env.PUSH_ICON_URL || '';
  const badge = await badgeCount(toUid);
  const list = [...new Set([t.token, ...(Array.isArray(t.tokens) ? t.tokens : [])].filter((x) => typeof x === 'string' && x))].slice(0, 5);
  const dead = [];
  await Promise.all(list.map(async (tok) => {
    try {
      await admin.messaging().send({
        token: tok,
        // DATA-ONLY push: firebase-messaging-sw.js is the single owner of display,
        // vibration and badge updates. Do not add notification/webpush.notification here;
        // doing so lets the browser auto-display and bypasses the worker's badge logic.
        data: { type, url, tag, title: String(name || 'GodriadMedia').slice(0, 80), body: PUSH_BODY[lang][type], ...(badge >= 0 ? { badge: String(badge) } : {}), ...(icon ? { icon } : {}),
          ...(type === 'call' && extra && extra.callId ? { callId: extra.callId, dtoken: callToken(extra.callId, toUid), uid: toUid } : {}) },
        android: { priority: 'high', ttl: type === 'call' ? 30000 : 86400000 },
        webpush: { headers: { Urgency: 'high', TTL: type === 'call' ? '30' : '86400' }, fcmOptions: { link: url } }
      });
      track('push_sent');
    } catch (error) {
      if (error && (error.code === 'messaging/registration-token-not-registered' || error.code === 'messaging/invalid-registration-token')) dead.push(tok);
      else console.error('[FCM ERROR]', error && error.code);
      track('push_failed');
    }
  }));
  if (dead.length) {
    const left = list.filter((x) => !dead.includes(x));
    await db.collection('pushTokens').doc(toUid).set({ tokens: left, token: left[0] || FieldValue.delete() }, { merge: true }).catch(() => {});
  }
}

// Calls only: the caller must really have a ringing call to this person. Chat messages use /api/chats/:id/ping.
// Test button in the app: sends a notification to the person's own phone(s) and says in plain words why it did not work.
app.post('/push/test', requireFirebaseAuth, rateLimit('push-test', 8, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  if (process.env.PUSH_ENABLED !== '1') return res.json({ ok: false, reason: 'The server has notifications switched off. The owner must set PUSH_ENABLED to 1 on Render.' });
  if (!db || !firebaseReady) return res.json({ ok: false, reason: 'The server cannot reach Firebase. Check FIREBASE_SERVICE_ACCOUNT on Render.' });
  const s = await db.collection('pushTokens').doc(uid).get(), d = s.exists ? s.data() : {};
  const list = [...new Set([d.token, ...(Array.isArray(d.tokens) ? d.tokens : [])].filter((x) => typeof x === 'string' && x))].slice(0, 5);
  if (!list.length) return res.json({ ok: false, reason: 'This phone is not registered yet. Allow notifications for GodriadMedia in Android settings, then open the app again.' });
  const results = [];
  for (const tok of list) {
    try {
      await admin.messaging().send({ token: tok, data: { type: 'message', url: FRONTEND_URL + '/', tag: 'test:' + uid, title: 'GodriadMedia', body: 'Test notification: it works!' }, android: { priority: 'high', ttl: 60000 }, webpush: { headers: { Urgency: 'high', TTL: '60' } } });
      results.push('sent');
    } catch (e) { results.push((e && e.code) || 'error'); }
  }
  if (results.includes('sent')) return res.json({ ok: true, phones: list.length, results });
  const code = results[0] || '';
  const reason = /not-registered|invalid-registration/.test(code) ? 'This phone\u2019s notification address has expired. Turn notifications off and on, or reinstall the app, then test again.'
    : /sender-id-mismatch|third-party-auth|mismatched-credential|authentication/.test(code) ? 'The app and the server use different Firebase projects. google-services.json and FIREBASE_SERVICE_ACCOUNT must come from the same project.'
    : 'Firebase refused the notification (' + code + ').';
  console.error('[PUSH TEST]', code);
  res.json({ ok: false, reason, results });
}));
app.post('/push/send', requireFirebaseAuth, rateLimit('push-send', 30, 60 * 1000, byUid), wrap(async (req, res) => {
  const { toUid, type } = req.body || {};
  if (typeof toUid !== 'string' || !UID_RE.test(toUid) || type !== 'call') return res.status(400).json({ ok: false, error: 'Invalid request' });
  const me = req.firebaseUser.uid;
  const calls = await db.collection('calls').where('from', '==', me).where('to', '==', toUid).limit(3).get();
  const ringing = calls.docs.find((d) => d.data().status === 'ringing');
  if (!ringing) return res.json({ ok: true }); // same answer either way
  track('calls');
  await sendPush(toUid, me, 'call', { callId: ringing.id });
  setTimeout(() => missCall(ringing.id).catch(() => {}), 36 * 1000).unref(); // nobody answered: leave a "Missed call" notification
  return res.json({ ok: true });
}));

// Marks a still-ringing call as missed (once) and notifies the callee. Safe to call twice: only the first one wins.
async function missCall(callId) {
  const ref = db.collection('calls').doc(callId);
  const info = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists || s.data().status !== 'ringing') return null;
    t.update(ref, { status: 'missed' });
    return { from: s.data().from, to: s.data().to };
  });
  if (info) await notify(info.to, info.from, 'missed', { callId }).catch(() => sendPush(info.to, info.from, 'missed', { callId }));
}
// The caller hung up before anybody answered.
app.post('/api/calls/:id/cancel', requireFirebaseAuth, rateLimit('call-cancel', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const s = await db.collection('calls').doc(String(req.params.id).slice(0, 128)).get();
  if (s.exists && s.data().from === req.firebaseUser.uid) await missCall(s.id);
  res.json({ ok: true });
}));
// "Decline" button on the call notification (works with the app closed). No login: the signed token proves it.
app.post('/push/call-decline', rateLimit('call-decline', 60, 60 * 1000), wrap(async (req, res) => {
  const { callId, uid, token } = req.body || {};
  if (typeof callId !== 'string' || typeof uid !== 'string' || typeof token !== 'string' || callId.length > 128 || !UID_RE.test(uid)) return res.status(400).json({ ok: false });
  if (!safeEqual(token, callToken(callId, uid))) return res.status(403).json({ ok: false });
  const ref = db.collection('calls').doc(callId), s = await ref.get();
  if (s.exists && s.data().to === uid && s.data().status === 'ringing') await ref.delete();
  res.json({ ok: true });
}));

async function pushChat(c, convId, uid) { // tell the other members about a new message (at most 10 a minute per chat)
  const others = (c.members || []).filter((m) => m !== uid);
  if (!others.length || others.length > 25) return;
  if (hit('pushconv:' + convId + ':' + uid, 10, 60 * 1000).limited) return;
  for (const u of others) await sendPush(u, uid, 'message', { convId });
}

// ---------------------------------------------------------------
// 14b. ACCOUNTS: register (phone/country rules + account limits),
//      account switching.
// ---------------------------------------------------------------
// Extra env vars:
//   ACCOUNT_SECRET        long random string (hashes phones and codes)
//   FIREBASE_WEB_API_KEY  your Firebase web apiKey (used to check a password on switch)
const ACCOUNT_SECRET = process.env.ACCOUNT_SECRET || '';
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || '';
const CODE_TTL_MS = 3 * 60 * 1000; // 3 minutes, as in your design
const CODE_MAX_ATTEMPTS = 5;
const MAX_NORMAL_ACCOUNTS = 2;
const MAX_BUSINESS_ACCOUNTS = 1;

const COUNTRIES = {
  KE: { dial: '254', len: 9, currency: 'KES', first: /^[17]/ }, // 07xx / 01xx only
  TZ: { dial: '255', len: 9, currency: 'TZS' },
  UG: { dial: '256', len: 9, currency: 'UGX' },
  NG: { dial: '234', len: 10, currency: 'NGN' },
  GH: { dial: '233', len: 9, currency: 'GHS' },
  ZA: { dial: '27', len: 9, currency: 'ZAR' },
  ET: { dial: '251', len: 9, currency: 'ETB' },
  RW: { dial: '250', len: 9, currency: 'RWF' },
  US: { dial: '1', len: 10, currency: 'USD' },
  GB: { dial: '44', len: 10, currency: 'GBP' },
  IN: { dial: '91', len: 10, currency: 'INR' },
  CA: { dial: '1', len: 10, currency: 'CAD' }
};

// Returns digits in international form (e.g. 254712345678) or null if the
// number does not fit the chosen country.
function normalizePhone(input, country) {
  const c = Object.prototype.hasOwnProperty.call(COUNTRIES, country) ? COUNTRIES[country] : null;
  if (!c || typeof input !== 'string') return null;
  let d = input.replace(/[^0-9]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith(c.dial) && d.length === c.dial.length + c.len) d = d.slice(c.dial.length);
  else if (d.startsWith('0')) d = d.slice(1);
  if (d.length !== c.len) return null;
  if (c.first && !c.first.test(d)) return null;
  return c.dial + d;
}

const hmac = (label, value) =>
  crypto.createHmac('sha256', ACCOUNT_SECRET).update(label + ':' + value).digest('hex');

const NAME_RE = /^[\p{L}\p{M}'.\- ]{2,80}$/u;

// The app identifies people by display name, so names must be unique.
// slug('Jane Wanjiru') -> 'jane_wanjiru'; the app key is 'gm_' + slug (same as gmKey()).
const nameSlug = (n) => String(n || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, ''); // letters/numbers of ANY script
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u; // names written without spaces
const RESERVED_SLUGS = new Set(['godfrey_owinyi', 'admin', 'administrator', 'godriadmedia', 'godriad_media',
  'godriad', 'support', 'moderator', 'official', 'godriad_tv']);
// OWNER_EMAIL is configured with the owner authorization settings above.

// ----- register -----
app.post(
  '/accounts/register',
  rateLimit('register', 40, 60 * 60 * 1000), // many phones share one carrier IP; per-phone and per-name rules do the real abuse control
  async (req, res) => {
    let createdUid = null;
    try {
      if (!firebaseReady || !ACCOUNT_SECRET) return res.status(503).json({ error: 'Registration unavailable' });

      const b = req.body || {};
      const name = cleanText(b.name, 80);
      const city = cleanText(b.city, 80);
      const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
      const password = typeof b.password === 'string' ? b.password : '';
      const country = typeof b.country === 'string' ? b.country.toUpperCase() : '';
      const isBusiness = b.accountType === 'business';

      if (!NAME_RE.test(name) || (name.split(/\s+/).length < 2 && !CJK_RE.test(name))) {
        return res.status(400).json({ error: 'Enter your full name (first and last name).' });
      }
      if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
      if (password.length < 12 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be 12 to 128 characters.' });
      }
      if (!Object.prototype.hasOwnProperty.call(COUNTRIES, country)) {
        return res.status(400).json({ error: 'Choose your country.' });
      }
      if (city.length < 2) return res.status(400).json({ error: 'Enter your city.' });

      const phone = normalizePhone(b.phone, country);
      if (!phone) {
        return res.status(400).json({
          error: country === 'KE'
            ? 'Phone number does not match Kenya. It must start with 07 or 01.'
            : 'Phone number does not match the country you selected.'
        });
      }

      const slug = nameSlug(name);
      if (slug.length < 2) {
        return res.status(400).json({ error: 'Use letters or numbers in your name so people can find you.' });
      }
      if (RESERVED_SLUGS.has(slug) && !(OWNER_EMAIL && email === OWNER_EMAIL)) {
        return res.status(409).json({ error: 'That name is reserved. Choose another name.' });
      }
      const isPrivate = b.isPrivate === true;

      const phoneHash = hmac('phone', phone);
      const idxRef = db.collection('phoneIndex').doc(phoneHash);
      const nameRef = db.collection('nameIndex').doc(slug);

      let user;
      try {
        user = await admin.auth().createUser({ email, password, displayName: name });
      } catch (e) {
        if (e && e.code === 'auth/email-already-exists') {
          return res.status(409).json({ error: 'This email already has an account.' });
        }
        throw e;
      }
      createdUid = user.uid;

      const currency = COUNTRIES[country].currency;

      await db.runTransaction(async (tx) => {
        // all reads first
        const idx = await tx.get(idxRef);
        const nm = await tx.get(nameRef);
        const d = idx.exists ? idx.data() : { normal: 0, business: 0 };

        if (nm.exists) { const err = new Error('taken'); err.code = 'NAME_TAKEN'; throw err; }
        if (isBusiness && d.business >= MAX_BUSINESS_ACCOUNTS) {
          const err = new Error('limit'); err.code = 'LIMIT_BUSINESS'; throw err;
        }
        if (!isBusiness && d.normal >= MAX_NORMAL_ACCOUNTS) {
          const err = new Error('limit'); err.code = 'LIMIT_NORMAL'; throw err;
        }

        // then writes
        tx.set(idxRef, {
          normal: d.normal + (isBusiness ? 0 : 1),
          business: d.business + (isBusiness ? 1 : 0),
          updatedAt: FieldValue.serverTimestamp()
        });
        tx.set(nameRef, { uid: user.uid, name, createdAt: FieldValue.serverTimestamp() });

        // Directory the chat rules use to find a person's uid (server-written only).
        tx.set(db.collection('userUids').doc('gm_' + slug), {
          accountKey: 'gm_' + slug, uid: user.uid, name
        });

        tx.set(db.collection('users').doc(user.uid), {
          name, nameSlug: slug, email, phone, phoneHash, country, city, currency,
          accountType: isBusiness ? 'business' : 'normal',
          isPrivate,
          phoneVerified: false, // becomes true only after an SMS/OTP check exists
          createdAt: FieldValue.serverTimestamp()
        });

        tx.set(db.collection('profiles').doc(user.uid), {
          name, nameLower: name.toLowerCase(), bio: '', pic: '', country, city, currency,
          accountType: isBusiness ? 'business' : 'normal',
          followerCount: 0, followingCount: 0, postCount: 0, dataSaver: false,
          isPrivate, isBusiness,
          updatedAt: FieldValue.serverTimestamp()
        });
      });

      track('signups');
      return res.json({ success: true, uid: user.uid, currency });
    } catch (error) {
      if (createdUid) await admin.auth().deleteUser(createdUid).catch(() => {});
      if (error && error.code === 'NAME_TAKEN') {
        return res.status(409).json({ error: 'That name is already taken. Add a middle name or initial.' });
      }
      if (error && error.code === 'LIMIT_NORMAL') {
        return res.status(409).json({ error: 'This phone number already has 2 normal accounts (the limit).' });
      }
      if (error && error.code === 'LIMIT_BUSINESS') {
        return res.status(409).json({ error: 'This phone number already has 1 business account (the limit).' });
      }
      if (error && error.code === 'auth/invalid-password') {
        return res.status(400).json({ error: 'Password is too weak.' });
      }
      console.error('[REGISTER ERROR]', error && (error.code || error.message));
      return res.status(500).json({ error: 'Unable to create account' });
    }
  }
);

// ----- sign out every other device -----
app.post(
  '/sessions/revoke-all',
  requireStrictAuth,
  rateLimit('revoke', 5, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      await admin.auth().revokeRefreshTokens(req.firebaseUser.uid);
      return res.json({ success: true, note: 'All sessions were signed out. Sign in again on this device.' });
    } catch (error) {
      console.error('[REVOKE ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to revoke sessions' });
    }
  }
);

// ----- account switching: list accounts that share this phone number -----
app.post(
  '/accounts/mine',
  requireStrictAuth,
  rateLimit('mine', 30, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      const me = await db.collection('users').doc(req.firebaseUser.uid).get();
      if (!me.exists || !me.data().phoneHash) return res.json({ accounts: [] });

      const q = await db.collection('users').where('phoneHash', '==', me.data().phoneHash).limit(5).get();
      const accounts = q.docs.map((d) => ({
        uid: d.id,
        name: d.data().name,
        accountType: d.data().accountType,
        current: d.id === req.firebaseUser.uid
      }));
      return res.json({ accounts });
    } catch (error) {
      console.error('[ACCOUNTS LIST ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to list accounts' });
    }
  }
);

// Switching needs the OTHER account's password, so a shared (unverified) phone
// number alone can never open someone else's account.
app.post(
  '/accounts/switch',
  requireStrictAuth,
  rateLimit('switch', 10, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      if (!FIREBASE_WEB_API_KEY) return res.status(503).json({ error: 'Switching is not configured' });

      const { targetUid, password } = req.body || {};
      if (typeof targetUid !== 'string' || !UID_RE.test(targetUid) || typeof password !== 'string' || !password) {
        return res.status(400).json({ error: 'Invalid request' });
      }

      const [meSnap, targetSnap] = await Promise.all([
        db.collection('users').doc(req.firebaseUser.uid).get(),
        db.collection('users').doc(targetUid).get()
      ]);
      const fail = () => res.status(403).json({ error: 'Cannot switch to this account.' });

      if (!meSnap.exists || !targetSnap.exists) return fail();
      const me = meSnap.data();
      const target = targetSnap.data();
      if (!me.phoneHash || me.phoneHash !== target.phoneHash) return fail();

      const r = await fetch(
        'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
        {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: target.email, password, returnSecureToken: false })
        }
      );
      if (!r.ok) return res.status(403).json({ error: 'Wrong password for that account.' });

      const customToken = await admin.auth().createCustomToken(targetUid, { via: 'switch' });
      return res.json({ success: true, customToken });
    } catch (error) {
      console.error('[SWITCH ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to switch account' });
    }
  }
);

// Best-effort removal of files from Cloudinary (needs the Admin API credentials already on Render).
async function deleteCloudinaryUrls(urls) {
  const { CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, CLOUDINARY_CLOUD_NAME } = process.env;
  if (!CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET || !CLOUDINARY_CLOUD_NAME) return;
  const groups = { image: [], video: [] };
  for (const u of urls || []) {
    const m = String(u || '').match(/^https:\/\/res\.cloudinary\.com\/[^/]+\/(image|video)\/upload\/(?:v\d+\/)?(godriadmedia\/.+?)(?:\.[A-Za-z0-9]+)?$/);
    if (m) groups[m[1]].push(m[2]);
  }
  const auth = 'Basic ' + Buffer.from(CLOUDINARY_API_KEY + ':' + CLOUDINARY_API_SECRET).toString('base64');
  for (const type of Object.keys(groups)) {
    const ids = [...new Set(groups[type])];
    for (let i = 0; i < ids.length; i += 100) {
      const qs = new URLSearchParams(); ids.slice(i, i + 100).forEach((id) => qs.append('public_ids[]', id));
      await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY_CLOUD_NAME)}/resources/${type}/upload?` + qs.toString(),
        { method: 'DELETE', headers: { Authorization: auth }, signal: AbortSignal.timeout(20000) }).catch(() => {});
    }
  }
}

// Everything a person leaves behind: posts, comments, messages, chats, follows, blocks, files.
async function cleanupUserData(uid, picUrl) {
  const media = picUrl ? [picUrl] : [];
  const step = async (name, fn) => { try { await fn(); } catch (e) { console.error('[DELETE CLEANUP] ' + name, e && e.message); } };
  await step('posts', async () => {
    for (let i = 0; i < 100; i++) {
      const ps = await db.collection('posts').where('authorId', '==', uid).limit(100).get();
      if (ps.empty) break;
      ps.docs.forEach((d) => { if (d.data().mediaUrl) media.push(d.data().mediaUrl); });
      await Promise.all(ps.docs.map((d) => db.recursiveDelete(d.ref)));
    }
  });
  await step('stories', async () => {
    for (let i = 0; i < 20; i++) {
      const ss = await db.collection('stories').where('authorId', '==', uid).limit(200).get();
      if (ss.empty) break;
      ss.docs.forEach((d) => { if (d.data().mediaUrl) media.push(d.data().mediaUrl); });
      const bt = db.batch(); ss.docs.forEach((d) => bt.delete(d.ref)); await bt.commit();
    }
  });
  await step('comments', async () => {
    for (let i = 0; i < 100; i++) {
      const cs = await db.collectionGroup('comments').where('authorId', '==', uid).limit(400).get();
      if (cs.empty) break;
      const bt = db.batch();
      cs.docs.forEach((d) => { bt.delete(d.ref); const p = d.ref.parent.parent; if (p) bump('posts/' + p.id, 'commentCount', -1); });
      await bt.commit();
    }
  });
  await step('messages', async () => {
    for (let i = 0; i < 100; i++) {
      const ms = await db.collectionGroup('messages').where('senderId', '==', uid).limit(400).get();
      if (ms.empty) break;
      const bt = db.batch(); ms.docs.forEach((d) => bt.delete(d.ref)); await bt.commit();
    }
  });
  await step('conversations', async () => {
    for (let i = 0; i < 100; i++) {
      const cv = await db.collection('conversations').where('members', 'array-contains', uid).limit(50).get();
      if (cv.empty) break;
      for (const d of cv.docs) {
        const c = d.data();
        if (!c.isGroup || (c.members || []).length <= 2) await db.recursiveDelete(d.ref);
        else await d.ref.update({ members: FieldValue.arrayRemove(uid) });
      }
    }
  });
  await step('following', async () => {
    for (let i = 0; i < 100; i++) {
      const fs = await db.collection('users').doc(uid).collection('following').limit(200).get();
      if (fs.empty) break;
      const bt = db.batch();
      fs.docs.forEach((d) => { bt.delete(d.ref); bt.delete(db.collection('users').doc(d.id).collection('followers').doc(uid)); bump('profiles/' + d.id, 'followerCount', -1); });
      await bt.commit();
    }
  });
  await step('followers', async () => {
    for (let i = 0; i < 100; i++) {
      const fs = await db.collection('users').doc(uid).collection('followers').limit(200).get();
      if (fs.empty) break;
      const bt = db.batch();
      fs.docs.forEach((d) => { bt.delete(d.ref); bt.delete(db.collection('users').doc(d.id).collection('following').doc(uid)); bump('profiles/' + d.id, 'followingCount', -1); });
      await bt.commit();
    }
  });
  await step('blocks', async () => {
    for (const field of ['blocker', 'blocked']) {
      const bs = await db.collection('blocks').where(field, '==', uid).limit(400).get();
      if (bs.empty) continue;
      const bt = db.batch(); bs.docs.forEach((d) => bt.delete(d.ref)); await bt.commit();
    }
  });
  await step('marketplace', async () => {
    const ls = await db.collection('listings').where('sellerId', '==', uid).limit(400).get();
    ls.docs.forEach((d) => (d.data().mediaUrls || []).forEach((u) => media.push(u)));
    await Promise.all(ls.docs.map((d) => db.recursiveDelete(d.ref)));
  });
  await step('events', async () => {
    const es = await db.collection('events').where('ownerId', '==', uid).limit(200).get();
    for (const d of es.docs) {
      const rs = await db.collection('rsvps').where('eventId', '==', d.id).limit(500).get();
      const bt = db.batch(); rs.docs.forEach((r) => bt.delete(r.ref)); bt.delete(d.ref); await bt.commit();
    }
    const mine = await db.collection('rsvps').where('uid', '==', uid).limit(500).get();
    if (!mine.empty) {
      const bt = db.batch();
      mine.docs.forEach((r) => { bt.delete(r.ref); bump('events/' + r.data().eventId, r.data().status === 'going' ? 'goingCount' : 'interestedCount', -1); });
      await bt.commit();
    }
  });
  await step('pages', async () => {
    const ps = await db.collection('pages').where('ownerId', '==', uid).limit(10).get();
    for (const d of ps.docs) {
      if (d.data().pic) media.push(d.data().pic);
      const fs = await db.collection('pageFollows').where('pageId', '==', d.id).limit(500).get();
      const bt = db.batch(); fs.docs.forEach((f) => bt.delete(f.ref)); bt.delete(d.ref); await bt.commit();
    }
    const fm = await db.collection('pageFollows').where('uid', '==', uid).limit(500).get();
    if (!fm.empty) {
      const bt = db.batch();
      fm.docs.forEach((f) => { bt.delete(f.ref); bump('pages/' + f.data().pageId, 'followerCount', -1); });
      await bt.commit();
    }
  });
  await step('saves', async () => {
    for (let i = 0; i < 20; i++) {
      const ss = await db.collection('saves').where('uid', '==', uid).limit(400).get();
      if (ss.empty) break;
      const bt = db.batch(); ss.docs.forEach((d) => bt.delete(d.ref)); await bt.commit();
    }
  });
  await step('analytics', async () => { const as = await db.collection('analyticsActive').where('uid', '==', uid).limit(100).get(); const bt = db.batch(); as.docs.forEach((d) => bt.delete(d.ref)); await bt.commit(); });
  await step('interests', async () => { await db.collection('interests').doc(uid).delete(); });
  await step('user data', async () => { await db.recursiveDelete(db.collection('users').doc(uid)); });
  await step('media', async () => { await deleteCloudinaryUrls(media); });
}

// ----- delete my account (app-store / privacy requirement) -----
app.post(
  '/accounts/delete',
  requireStrictAuth,
  rateLimit('delete', 3, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      if (!FIREBASE_WEB_API_KEY) return res.status(503).json({ error: 'Deletion is not configured' });
      const uid = req.firebaseUser.uid;
      const { password } = req.body || {};
      if (typeof password !== 'string' || !password) return res.status(400).json({ error: 'Password required' });

      const meSnap = await db.collection('users').doc(uid).get();
      if (!meSnap.exists) return res.status(404).json({ error: 'Account not found' });
      const me = meSnap.data();

      const r = await fetch(
        'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
        {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: me.email, password, returnSecureToken: false })
        }
      );
      if (!r.ok) return res.status(403).json({ error: 'Wrong password.' });

      const profSnap = await db.collection('profiles').doc(uid).get();
      const picUrl = profSnap.exists ? profSnap.data().pic || '' : '';

      // free the phone slot and the name
      await db.runTransaction(async (tx) => {
        const idxRef = db.collection('phoneIndex').doc(me.phoneHash);
        const idx = await tx.get(idxRef);
        if (idx.exists) {
          const d = idx.data();
          const biz = me.accountType === 'business';
          tx.set(idxRef, {
            normal: Math.max(0, (d.normal || 0) - (biz ? 0 : 1)),
            business: Math.max(0, (d.business || 0) - (biz ? 1 : 0)),
            updatedAt: FieldValue.serverTimestamp()
          });
        }
        if (me.nameSlug) {
          tx.delete(db.collection('nameIndex').doc(me.nameSlug));
          tx.delete(db.collection('userUids').doc('gm_' + me.nameSlug));
        }
        tx.delete(db.collection('profiles').doc(uid));
        tx.delete(db.collection('users').doc(uid));
        tx.delete(db.collection('pushTokens').doc(uid));
        tx.delete(db.collection('transferCodes').doc(uid));
      });

      await cleanupUserData(uid, picUrl);

      await admin.auth().deleteUser(uid);
      return res.json({ success: true });
    } catch (error) {
      console.error('[DELETE ACCOUNT ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to delete account' });
    }
  }
);

// ---------------------------------------------------------------
// 14c. SOCIAL API: posts, likes, comments, follows, feed, moderation.
//      Everything here runs on Firestore. There is NO public broker.
// ---------------------------------------------------------------
// Extra env vars (all optional):
//   ADMIN_UIDS      comma list of Firebase UIDs that may moderate (admins/{uid} docs also work)
//   BLOCKED_WORDS   comma list of words rejected in posts, comments, bios, group names
//   PUSH_ENABLED    set to 1 only after phones register FCM tokens via /push/register
const ADMIN_UIDS = new Set((process.env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const OWNER_UID = (process.env.OWNER_UID || '').trim(); // required: exact Firebase Auth UID of the sole owner
const OWNER_EMAIL = (process.env.OWNER_EMAIL || 'godfreyowinyi6@gmail.com').trim().toLowerCase();
const BLOCKED_WORDS = (process.env.BLOCKED_WORDS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// ---------- moderation ----------
// 1) word filter that survives common tricks: accents, 1337 speak, f.u.c.k, repeated letters. Short words need a whole-word match (no "Scunthorpe" mistakes).
const LEET_MAP = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
function modNormalize(text) {
  let s = String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/[013457@$]/g, (c) => LEET_MAP[c]).replace(/(?<=\p{L})[!|](?=\p{L})/gu, 'i'); // "b!tch" -> "bitch", but "idiot!" stays "idiot"
  s = s.replace(/(?<![\p{L}])((?:\p{L}[\s.\-_*]+){2,}\p{L})(?![\p{L}])/gu, (m) => m.replace(/[\s.\-_*]+/g, '')); // "b a d" -> "bad"
  const shape = (x) => x.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const spaced = shape(s.replace(/(\p{L})\1{2,}/gu, '$1$1'));        // letters repeated 3+ times are cut to 2
  const single = shape(s.replace(/(\p{L})\1+/gu, '$1'));              // every repeat cut to 1 ("baaadwoooord" -> "badword")
  return { spaced, compact: spaced.replace(/ /g, ''), tokens: new Set(spaced.split(' ')), single: single.replace(/ /g, '') };
}
const MOD_WORDS = BLOCKED_WORDS.map((w) => { const n = modNormalize(w); return { spaced: n.spaced, compact: n.compact, single: n.single, multi: /\s/.test(w.trim()) }; }).filter((w) => w.compact);
function wordsHit(text) {
  if (!MOD_WORDS.length) return false;
  const n = modNormalize(text);
  return MOD_WORDS.some((w) => w.multi ? (' ' + n.spaced + ' ').includes(' ' + w.spaced + ' ')
    : w.compact.length >= 6 ? (n.compact.includes(w.compact) || (w.single.length >= 5 && n.single.includes(w.single)))
    : (n.tokens.has(w.compact) || n.tokens.has(w.compact + 's')));
}
// 2) common scam wording. Turn off with SCAM_FILTER=0 if it ever blocks too much.
const SCAM_PATTERNS = [
  /\b(double|triple|multiply)\s+(your\s+)?(money|investment|capital)\b/,
  /\bguarantee[d]?\s+(daily\s+|weekly\s+)?(profit|profits|returns?|income)\b/,
  /\b(m-?pesa|mpesa)\s+(reversal|reverse)\b/,
  /\b(wrong|mistaken)\s+(number|transaction)\b.*\b(send|return|refund)\b/,
  /\bnimekutumia\s+(pesa|hela)\s+kimakosa\b/,
  /\b(forex|crypto|bitcoin|binary)\b.*\b(dm|inbox|whatsapp|telegram)\s+(me|now)\b/,
  /\byou\s+(have\s+)?(won|been\s+selected)\b.*\b(claim|prize|lottery|gift)\b/,
  /\bno\s+(collateral|crb)\b.*\b(whatsapp|dm)\b/,
  /\bsend\s+(me\s+)?(your\s+)?(pin|otp|password)\b/
];
function scamHit(text) {
  if (process.env.SCAM_FILTER === '0') return false;
  const p = String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return SCAM_PATTERNS.some((re) => re.test(p));
}
const hasBlocked = (t) => { const hit1 = wordsHit(t) || scamHit(t); if (hit1) track('moderation_blocked'); return hit1; };

// 3) spam: same text twice in 10 minutes, too many links, shouting
const lastPosts = new Map();
function spamCheck(uid, text) {
  const raw = String(text || ''); if (!raw.trim()) return;
  if ((raw.match(/https?:\/\/|www\./gi) || []).length > 2) throw fail(400, 'Please use at most 2 links in one post.');
  const letters = raw.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 40 && letters.replace(/[^\p{Lu}]/gu, '').length / letters.length > 0.8) throw fail(400, 'Please do not write everything in capital letters.');
  const key = raw.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 300), prev = lastPosts.get(uid);
  if (prev && prev.key === key && Date.now() - prev.at < 10 * 60 * 1000) throw fail(429, 'You already posted this. Please do not repeat the same post.');
  lastPosts.set(uid, { key, at: Date.now() });
  if (lastPosts.size > 20000) lastPosts.delete(lastPosts.keys().next().value);
}

// 4) strikes: 3 removals = 24 hour posting restriction, 6 = 7 days. Admins can ban for worse.
const modCache = new Map();
async function modState(uid) {
  const c = modCache.get(uid); if (c && Date.now() - c.t < 60000) return c.v;
  const s = await db.collection('moderation').doc(uid).get(), v = s.exists ? s.data() : {};
  modCache.set(uid, { t: Date.now(), v }); if (modCache.size > 20000) modCache.delete(modCache.keys().next().value);
  return v;
}
async function needNotRestricted(uid) {
  const m = await modState(uid);
  if ((m.restrictedUntil || 0) > Date.now()) {
    const hrs = Math.max(1, Math.ceil((m.restrictedUntil - Date.now()) / 3600000));
    throw fail(403, `Your account is restricted from posting for about ${hrs} more hour${hrs > 1 ? 's' : ''} because of rule violations.`);
  }
}
const needGoodStanding = async (req) => { needVerified(req); await needNotRestricted(req.firebaseUser.uid); };
async function systemNotice(uid, text) {
  await db.collection('users').doc(uid).collection('notifications').add({ kind: 'moderation', fromUid: '', from: { name: 'GodriadMedia', pic: '' }, text, read: false, createdAt: FieldValue.serverTimestamp() }).catch(() => {});
}
async function giveStrike(uid, reason) {
  const ref = db.collection('moderation').doc(uid); let out = { strikes: 0, restrictedUntil: 0 };
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref), d = s.exists ? s.data() : {}, strikes = (d.strikes || 0) + 1;
    const hours = strikes >= 6 ? 168 : strikes >= 3 ? 24 : 0;
    out = { strikes, restrictedUntil: hours ? Date.now() + hours * 3600000 : d.restrictedUntil || 0 };
    tx.set(ref, { strikes, restrictedUntil: out.restrictedUntil, lastReason: String(reason || '').slice(0, 100), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
  modCache.delete(uid);
  await systemNotice(uid, out.restrictedUntil > Date.now() ? 'Your content was removed for breaking the rules. You are temporarily restricted from posting.' : 'Your content was removed for breaking the rules. Repeated violations can limit your account.');
  return out;
}
async function setBanned(uid, banned) {
  const cur = await admin.auth().getUser(uid); // keep other claims (phoneVerified)
  await admin.auth().setCustomUserClaims(uid, { ...(cur.customClaims || {}), banned });
  await admin.auth().updateUser(uid, { disabled: banned });
  if (banned) await admin.auth().revokeRefreshTokens(uid);
  await db.collection('profiles').doc(uid).set({ banned }, { merge: true });
}

// ---------- analytics: anonymous daily counters, no third-party trackers ----------
const dayKey = (ms) => new Date(ms === undefined ? Date.now() : ms).toISOString().slice(0, 10);
function track(event, n) { try { bump('analytics/' + dayKey(), event, n === undefined ? 1 : n); } catch (e) { /* analytics must never break a request */ } }
const activeSeen = new Set(); let activeDay = '';
function trackActive(uid) {
  const day = dayKey(); if (day !== activeDay) { activeSeen.clear(); activeDay = day; }
  if (activeSeen.has(uid) || !db) return;
  activeSeen.add(uid); if (activeSeen.size > 200000) activeSeen.clear();
  db.collection('analyticsActive').doc(day + '_' + uid).set({ day, uid, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 35 * 86400000) }).catch(() => {});
}
// Optional: set REQUIRE_EMAIL_VERIFIED=1 on Render to stop unverified accounts from posting, commenting or creating groups.
const needVerified = (req) => {
  if (process.env.REQUIRE_EMAIL_VERIFIED === '1' && !req.firebaseUser.email_verified) throw fail(403, 'Please verify your email address first (check your inbox).');
  if (process.env.REQUIRE_PHONE_VERIFIED === '1' && req.firebaseUser.phoneVerified !== true) throw fail(403, 'Please verify your phone number first (Settings > Verify your phone).');
};
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const extractTags = (t) => [...new Set((String(t || '').match(/#[\p{L}\p{N}_]{2,30}/gu) || []).map((x) => x.slice(1).toLowerCase()))].slice(0, 10);
const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || '';
const okMedia = (u) => typeof u === 'string' && !!CLOUD_NAME && u.length < 600 &&
  u.startsWith('https://res.cloudinary.com/' + CLOUD_NAME + '/') && u.includes('/godriadmedia/');

async function isAdmin(uid) {
  if (ADMIN_UIDS.has(uid)) return true;
  try { const s = await db.collection('admins').doc(uid).get(); return s.exists && s.data().admin === true; } catch (e) { return false; }
}
function isOwnerIdentity(user) {
  return !!OWNER_UID && !!OWNER_EMAIL && user && user.uid === OWNER_UID &&
    String(user.email || '').trim().toLowerCase() === OWNER_EMAIL && user.email_verified === true;
}
async function recordOwnerAudit(user, action, details = {}) {
  try { await db.collection('ownerAudit').add({ uid: user.uid, email: OWNER_EMAIL, action: String(action).slice(0, 100), details, createdAt: FieldValue.serverTimestamp() }); } catch (e) { console.error('[OWNER AUDIT] write failed'); }
}
const requireOwner = wrap(async (req, res, next) => {
  if (!isOwnerIdentity(req.firebaseUser)) return res.status(403).json({ error: 'Owner access only' });
  return next();
});
const requireAdmin = wrap(async (req, res, next) => {
  if (req.firebaseUser.email_verified !== true) return res.status(403).json({ error: 'Verify the admin email before accessing the dashboard' });
  if (isOwnerIdentity(req.firebaseUser)) { recordOwnerAudit(req.firebaseUser, req.method + ' ' + req.path).catch(() => {}); return next(); }
  if (await isAdmin(req.firebaseUser.uid)) return next();
  return res.status(403).json({ error: 'Admins only' });
});

/* Counter write-coalescing: many likes/follows become one write per document every 2 seconds,
   so a viral post or a famous account cannot hit Firestore's ~1 write/second/document limit. */
const counters = new Map(); // "docPath|field" -> delta
function bump(path, field, delta) { const k = path + '|' + field; counters.set(k, (counters.get(k) || 0) + delta); }
async function flushCounters() {
  if (!counters.size || !db) return;
  const entries = [...counters.entries()]; counters.clear();
  const byPath = new Map();
  for (const [k, d] of entries) {
    const i = k.lastIndexOf('|'); const p = k.slice(0, i), f = k.slice(i + 1);
    if (!byPath.has(p)) byPath.set(p, {});
    byPath.get(p)[f] = FieldValue.increment(d);
  }
  const items = [...byPath.entries()];
  for (let i = 0; i < items.length; i += 400) {
    const batch = db.batch();
    for (const [p, data] of items.slice(i, i + 400)) batch.set(db.doc(p), data, { merge: true });
    await batch.commit().catch((e) => console.error('[COUNTER FLUSH]', e.message));
  }
}
setInterval(flushCounters, 2000).unref();
process.on('SIGTERM', () => { flushCounters().finally(() => process.exit(0)); });

async function authorOf(uid) {
  const d = (await db.collection('profiles').doc(uid).get()).data() || {};
  return { name: d.name || 'User', pic: d.pic || '', isBusiness: !!d.isBusiness, vipUntil: d.vipUntil || 0 };
}
async function notify(toUid, fromUid, kind, extra) {
  if (toUid === fromUid) return;
  const col = db.collection('users').doc(toUid).collection('notifications');
  const data = { kind, fromUid, from: await authorOf(fromUid), ...(extra || {}), read: false, createdAt: FieldValue.serverTimestamp() };
  // Likes and follows use a fixed id, so liking/unliking again does not flood the person with notifications.
  const fixedId = kind === 'like' && extra && extra.postId ? `like_${fromUid}_${extra.postId}` : kind === 'follow' ? `follow_${fromUid}` : '';
  if (fixedId) { try { await col.doc(fixedId).create(data); } catch (e) { return; } } else await col.add(data);
  sendPush(toUid, fromUid, kind, extra).catch(() => {});
}

// Tell followers about a new reel (phone notification, works with the app closed). Capped so one reel cannot flood the server.
async function pushReelToFollowers(uid, postId) {
  if (process.env.PUSH_ENABLED !== '1') return;
  const cap = parseInt(process.env.REEL_PUSH_MAX, 10) || 300;
  const fs = await db.collection('users').doc(uid).collection('followers').limit(cap).get();
  const ids = fs.docs.map((d) => d.id);
  for (let i = 0; i < ids.length; i += 10) await Promise.all(ids.slice(i, i + 10).map((f) => sendPush(f, uid, 'reel', { postId }).catch(() => {})));
}
// ----- create a post / reel -----
app.post('/api/posts', requireFirebaseAuth, rateLimit('post', 10, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const b = req.body || {};
  const text = cleanText(b.text, 5000);
  const type0 = ['text', 'image', 'video', 'reel'].includes(b.type) ? b.type : 'text', type = type0 === 'video' ? 'reel' : type0; // every video is a Reel
  const mediaUrl = typeof b.mediaUrl === 'string' ? b.mediaUrl : '';
  if (type !== 'text' && !okMedia(mediaUrl)) throw fail(400, 'Invalid media');
  if (!text && !mediaUrl) throw fail(400, 'Write something or add media');
  if (hasBlocked(text)) throw fail(400, 'Your post contains words that are not allowed');
  spamCheck(req.firebaseUser.uid, text);
  const pollIn = Array.isArray(b.poll) ? b.poll.map((x) => cleanText(x, 60)).filter(Boolean) : null;
  if (pollIn) {
    if (pollIn.length < 2 || pollIn.length > 4) throw fail(400, 'A poll needs 2 to 4 options');
    if (!text) throw fail(400, 'Ask a question for your poll');
    if (type !== 'text') throw fail(400, 'A poll cannot have a photo or video');
    if (pollIn.some(hasBlocked)) throw fail(400, 'Your poll contains words that are not allowed');
  }
  const uid = req.firebaseUser.uid;
  const ref = db.collection('posts').doc();
  await ref.set({
    ...(pollIn ? { poll: { opts: pollIn, counts: pollIn.map(() => 0) } } : {}),
    authorId: uid, author: await authorOf(uid), text, tags: extractTags(text), type, mediaUrl: type === 'text' ? '' : mediaUrl,
    likeCount: 0, commentCount: 0, reportCount: 0, hidden: (await isPrivateAcct(uid)) ? PRIV : false, createdAt: FieldValue.serverTimestamp()
  });
  bump('profiles/' + uid, 'postCount', 1);
  track(type === 'reel' ? 'reels' : 'posts');
  res.json({ id: ref.id });
  if (type === 'reel') pushReelToFollowers(uid, ref.id).catch(() => {}); // after the reply, so posting is never slowed down
}));

app.delete('/api/reels/:id', requireFirebaseAuth, rateLimit('reel-del', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ref = db.collection('posts').doc(req.params.id), s = await ref.get();
  if (!s.exists) return res.json({ ok: true });
  const p = s.data(), uid = req.firebaseUser.uid;
  if (p.authorId !== uid || !['reel', 'video'].includes(p.type)) throw fail(403, 'You can only delete your own reels');
  await db.recursiveDelete(ref);
  bump('profiles/' + uid, 'postCount', -1);
  if (p.mediaUrl) deleteCloudinaryUrls([p.mediaUrl]).catch(() => {});
  res.json({ ok: true });
}));

app.delete('/api/posts/:id', requireFirebaseAuth, rateLimit('post-del', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ref = db.collection('posts').doc(req.params.id), s = await ref.get();
  if (!s.exists) return res.json({ ok: true });
  const uid = req.firebaseUser.uid;
  if (s.data().authorId !== uid && !(await isAdmin(uid))) throw fail(403, 'Not your post');
  await db.recursiveDelete(ref);
  bump('profiles/' + s.data().authorId, 'postCount', -1);
  if (s.data().mediaUrl) deleteCloudinaryUrls([s.data().mediaUrl]).catch(() => {});
  res.json({ ok: true });
}));

// ----- like / unlike -----
app.post('/api/posts/:id/like', requireFirebaseAuth, rateLimit('like', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, like = !!(req.body || {}).like;
  const post = db.collection('posts').doc(req.params.id), lref = post.collection('likes').doc(uid);
  const [ps, ls] = await Promise.all([post.get(), lref.get()]);
  if (!ps.exists) throw fail(404, 'Post not found');
  if (like && !(await canSeePost(uid, ps.data()))) throw fail(404, 'Post not found');
  const rx = REACTIONS.includes((req.body || {}).reaction) ? req.body.reaction : 'like';
  if (like && !ls.exists) {
    await lref.set({ at: FieldValue.serverTimestamp(), r: rx });
    bump('posts/' + post.id, 'likeCount', 1);
    notify(ps.data().authorId, uid, 'like', { postId: post.id }).catch(() => {});
    track('likes');
    recordInterest(uid, ps.data()).catch(() => {});
  } else if (like && ls.exists && ls.data().r !== rx) {
    await lref.update({ r: rx }); // changing the reaction does not change the count
  } else if (!like && ls.exists) {
    await lref.delete();
    bump('posts/' + post.id, 'likeCount', -1);
  }
  res.json({ ok: true });
}));

const REACTIONS = ['like', 'love', 'haha', 'wow', 'sad', 'angry'];
app.get('/api/posts/:id/vote', requireFirebaseAuth, rateLimit('vote-get', 240, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, post = db.collection('posts').doc(req.params.id);
  const [ps, vs] = await Promise.all([post.get(), post.collection('votes').doc(uid).get()]);
  if (!ps.exists || !ps.data().poll || !(await canSeePost(uid, ps.data()))) throw fail(404, 'Poll not found');
  res.json({ mine: vs.exists ? vs.data().o : null, counts: ps.data().poll.counts });
}));
app.post('/api/posts/:id/vote', requireFirebaseAuth, rateLimit('vote', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, o = parseInt((req.body || {}).option, 10), post = db.collection('posts').doc(req.params.id), vref = post.collection('votes').doc(uid);
  const pre = await post.get();
  if (!pre.exists || !pre.data().poll || !(await canSeePost(uid, pre.data()))) throw fail(404, 'Poll not found');
  if (await blockedEither(uid, pre.data().authorId)) throw fail(403, 'You cannot vote on this poll');
  let counts;
  await db.runTransaction(async (tx) => {
    const [p, v] = await Promise.all([tx.get(post), tx.get(vref)]);
    if (v.exists) throw fail(409, 'You already voted');
    const pl = p.data().poll;
    if (!(o >= 0 && o < pl.opts.length)) throw fail(400, 'Choose one of the options');
    counts = pl.counts.slice(); counts[o] = (counts[o] || 0) + 1;
    tx.set(vref, { o, at: FieldValue.serverTimestamp() }); tx.update(post, { 'poll.counts': counts });
  });
  track('votes');
  res.json({ ok: true, mine: o, counts });
}));
// ----- comments -----
app.post('/api/posts/:id/comments', requireFirebaseAuth, rateLimit('comment', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  await needGoodStanding(req);
  const text = cleanText((req.body || {}).text, 500);
  if (!text) throw fail(400, 'Write a comment');
  if (hasBlocked(text)) throw fail(400, 'Your comment contains words that are not allowed');
  spamCheck(req.firebaseUser.uid, text);
  const uid = req.firebaseUser.uid;
  const post = db.collection('posts').doc(req.params.id), ps = await post.get();
  if (!ps.exists || !(await canSeePost(uid, ps.data()))) throw fail(404, 'Post not found');
  if (await blockedEither(uid, ps.data().authorId)) throw fail(403, 'You cannot comment on this post');
  const parentId = (req.body || {}).parentId, cdoc = { authorId: uid, author: await authorOf(uid), text, createdAt: FieldValue.serverTimestamp() };
  let replyTo = '';
  if (parentId) { // one level of replies
    if (typeof parentId !== 'string' || !ID_RE.test(parentId)) throw fail(400, 'Bad id');
    const pc = await post.collection('comments').doc(parentId).get();
    if (!pc.exists) throw fail(404, 'The comment you replied to is gone');
    cdoc.parentId = pc.data().parentId || parentId; replyTo = pc.data().authorId;
  }
  const c = await post.collection('comments').add(cdoc);
  bump('posts/' + post.id, 'commentCount', 1);
  notify(ps.data().authorId, uid, 'comment', { postId: post.id, text: text.slice(0, 80) }).catch(() => {});
  if (replyTo && replyTo !== ps.data().authorId) notify(replyTo, uid, 'comment', { postId: post.id, text: text.slice(0, 80) }).catch(() => {});
  track('comments');
  res.json({ id: c.id });
}));

// ----- follow / unfollow -----
app.post('/api/users/:uid/follow', requireFirebaseAuth, rateLimit('follow', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const them = req.params.uid, me = req.firebaseUser.uid, follow = !!(req.body || {}).follow;
  if (!UID_RE.test(them)) throw fail(400, 'Bad id');
  if (them === me) throw fail(400, 'You cannot follow yourself');
  if (!(await db.collection('profiles').doc(them).get()).exists) throw fail(404, 'User not found');
  if (follow && await blockedEither(me, them)) throw fail(403, 'You cannot follow this user');
  const a = db.collection('users').doc(me).collection('following').doc(them);
  const b = db.collection('users').doc(them).collection('followers').doc(me);
  const s = await a.get();
  const reqRef = db.collection('users').doc(them).collection('followRequests').doc(me);
  if (follow && !s.exists && (await isPrivateAcct(them))) {
    if (!(await reqRef.get()).exists) {
      await reqRef.set({ at: FieldValue.serverTimestamp() });
      notify(them, me, 'follow_request', {}).catch(() => {});
    }
    return res.json({ ok: true, requested: true });
  }
  if (!follow) reqRef.delete().catch(() => {});
  if (follow && !s.exists) {
    const bt = db.batch(); bt.set(a, { at: FieldValue.serverTimestamp() }); bt.set(b, { at: FieldValue.serverTimestamp() }); await bt.commit();
    bump('profiles/' + me, 'followingCount', 1); bump('profiles/' + them, 'followerCount', 1);
    notify(them, me, 'follow', {}).catch(() => {});
    track('follows');
  } else if (!follow && s.exists) {
    const bt = db.batch(); bt.delete(a); bt.delete(b); await bt.commit();
    bump('profiles/' + me, 'followingCount', -1); bump('profiles/' + them, 'followerCount', -1);
  }
  res.json({ ok: true });
}));

// ----- private accounts: posts are read through these two routes (owner / approved followers only) -----
app.get('/api/post/:id', requireFirebaseAuth, rateLimit('post-one', 240, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ps = await db.collection('posts').doc(req.params.id).get();
  if (!ps.exists || !(await canSeePost(req.firebaseUser.uid, ps.data())) || await blockedEither(req.firebaseUser.uid, ps.data().authorId)) throw fail(404, 'Post not found');
  res.json({ post: postOut(ps) });
}));
app.get('/api/users/:uid/posts', requireFirebaseAuth, rateLimit('user-posts', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const me = req.firebaseUser.uid, who = req.params.uid;
  if (!UID_RE.test(who)) throw fail(400, 'Bad id');
  if (who !== me) {
    if (await blockedEither(me, who)) throw fail(403, 'Not available');
    if (await isPrivateAcct(who) && !(await db.collection('users').doc(who).collection('followers').doc(me).get()).exists) throw fail(403, 'This account is private');
  }
  const before = Number(req.query.before) || Date.now() + 1000;
  const sn = await db.collection('posts').where('authorId', '==', who).where('createdAt', '<', admin.firestore.Timestamp.fromMillis(before)).orderBy('createdAt', 'desc').limit(40).get();
  const posts = sn.docs.map(postOut).filter(postVisible).slice(0, 15);
  res.json({ posts, next: posts.length ? posts[posts.length - 1].createdAt : null });
}));

app.get('/api/posts/:id/comments', requireFirebaseAuth, rateLimit('comments-get', 240, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ps = await db.collection('posts').doc(req.params.id).get();
  if (!ps.exists || !(await canSeePost(req.firebaseUser.uid, ps.data()))) throw fail(404, 'Post not found');
  const sn = await ps.ref.collection('comments').orderBy('createdAt', 'asc').limit(100).get();
  res.json({ comments: sn.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: toMs(d.data().createdAt) })) });
}));
app.delete('/api/posts/:id/comments/:cid', requireFirebaseAuth, rateLimit('comment-del', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  if (!ID_RE.test(req.params.id) || !ID_RE.test(req.params.cid)) throw fail(400, 'Bad id');
  const post = db.collection('posts').doc(req.params.id), cr = post.collection('comments').doc(req.params.cid);
  const [ps, cs] = await Promise.all([post.get(), cr.get()]);
  if (!ps.exists || !cs.exists) throw fail(404, 'Comment not found');
  if (cs.data().authorId !== uid && ps.data().authorId !== uid) throw fail(403, 'You can only delete your own comments or comments on your post');
  await cr.delete(); bump('posts/' + post.id, 'commentCount', -1);
  res.json({ ok: true });
}));

// ----- private accounts: follow requests -----
const privCache = new Map();
async function isPrivateAcct(uid) {
  const c = privCache.get(uid);
  if (c && Date.now() - c.t < 60000) return c.v;
  const v = !!((await db.collection('profiles').doc(uid).get()).data() || {}).isPrivate;
  privCache.set(uid, { t: Date.now(), v }); if (privCache.size > 5000) privCache.delete(privCache.keys().next().value);
  return v;
}
async function acceptFollow(owner, who) {
  const a = db.collection('users').doc(who).collection('following').doc(owner);
  const b = db.collection('users').doc(owner).collection('followers').doc(who);
  if ((await a.get()).exists) return;
  const bt = db.batch(); bt.set(a, { at: FieldValue.serverTimestamp() }); bt.set(b, { at: FieldValue.serverTimestamp() }); await bt.commit();
  bump('profiles/' + who, 'followingCount', 1); bump('profiles/' + owner, 'followerCount', 1);
  ctxCache.delete(who);
}
async function approveAllRequests(owner) {
  const rs = await db.collection('users').doc(owner).collection('followRequests').limit(400).get();
  for (const d of rs.docs) { await acceptFollow(owner, d.id); await d.ref.delete(); notify(d.id, owner, 'follow_accept', {}).catch(() => {}); }
}
const PRIV = 'private'; // posts of a private account carry hidden:'private': the Firestore rules (hidden == false) then refuse direct reads
const postVisible = (p) => !p.hidden || p.hidden === PRIV;
async function canSeePost(viewer, p) {
  if (!p || !postVisible(p)) return false;
  if (p.authorId === viewer || !(await isPrivateAcct(p.authorId))) return true;
  return (await db.collection('users').doc(p.authorId).collection('followers').doc(viewer).get()).exists;
}
async function convertPosts(uid, toPrivate) {
  const from = toPrivate ? false : PRIV, to = toPrivate ? PRIV : false;
  for (let n = 0; n < 50; n++) {
    const sn = await db.collection('posts').where('authorId', '==', uid).where('hidden', '==', from).limit(400).get();
    if (sn.empty) break;
    const bt = db.batch(); sn.docs.forEach((d) => bt.update(d.ref, { hidden: to })); await bt.commit();
  }
}
// removes posts of private accounts the viewer does not follow (viewer's own posts stay)
async function dropPrivate(posts, viewer, following) {
  const ids = [...new Set(posts.map((p) => p.authorId))].filter((a) => a !== viewer && !(following && following.has(a)));
  if (!ids.length) return posts;
  const priv = new Set((await Promise.all(ids.map(async (a) => (await isPrivateAcct(a)) ? a : null))).filter(Boolean));
  return priv.size ? posts.filter((p) => !priv.has(p.authorId)) : posts;
}
app.get('/api/follow-requests', requireFirebaseAuth, rateLimit('freq', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const rs = await db.collection('users').doc(req.firebaseUser.uid).collection('followRequests').orderBy('at', 'desc').limit(50).get();
  const out = await Promise.all(rs.docs.map(async (d) => { const p = (await db.collection('profiles').doc(d.id).get()).data() || {}; return { uid: d.id, name: p.name || 'User', pic: p.pic || '' }; }));
  res.json({ requests: out });
}));
app.post('/api/follow-requests/:uid', requireFirebaseAuth, rateLimit('freq-act', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const me = req.firebaseUser.uid, who = req.params.uid;
  if (!UID_RE.test(who)) throw fail(400, 'Bad id');
  const ref = db.collection('users').doc(me).collection('followRequests').doc(who);
  if (!(await ref.get()).exists) throw fail(404, 'Request not found');
  if ((req.body || {}).accept === true) {
    if (await blockedEither(me, who)) throw fail(403, 'You cannot accept this request');
    await acceptFollow(me, who); notify(who, me, 'follow_accept', {}).catch(() => {});
  }
  await ref.delete(); res.json({ ok: true });
}));

// ----- "which of these did I like / follow?" in ONE round trip -----
app.post('/api/check', requireFirebaseAuth, rateLimit('check', 240, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, b = req.body || {};
  const posts = (Array.isArray(b.posts) ? b.posts : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 40);
  const users = (Array.isArray(b.users) ? b.users : []).filter((x) => typeof x === 'string' && UID_RE.test(x)).slice(0, 40);
  const refs = [
    ...posts.map((p) => db.collection('posts').doc(p).collection('likes').doc(uid)),
    ...users.map((u) => db.collection('users').doc(uid).collection('following').doc(u)),
    ...posts.map((p) => db.collection('saves').doc(uid + '_' + p)),
    ...users.map((u) => db.collection('users').doc(u).collection('followRequests').doc(uid))
  ];
  const snaps = refs.length ? await db.getAll(...refs, { fieldMask: ['r'] }) : [];
  res.json({
    liked: posts.filter((p, i) => snaps[i].exists),
    following: users.filter((u, i) => snaps[posts.length + i].exists),
    reactions: Object.fromEntries(posts.map((p, i) => [p, snaps[i].exists ? snaps[i].get('r') : null]).filter((x) => x[1])),
    saved: posts.filter((p, i) => snaps[posts.length + users.length + i].exists),
    requested: users.filter((u, i) => snaps[2 * posts.length + users.length + i].exists)
  });
}));

// ----- "Following" feed: chunked 'in' queries, merged, cached 20 s -----
const feedCache = new Map();
app.get('/api/feed/following', requireFirebaseAuth, rateLimit('feed', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  const before = Number(req.query.before) || Date.now() + 1000;
  const key = uid + ':' + before;
  const hit2 = feedCache.get(key);
  if (hit2 && Date.now() - hit2.t < 20000) return res.json(hit2.v);
  const fs = await db.collection('users').doc(uid).collection('following').orderBy('at', 'desc').limit(300).get();
  const ids = [uid, ...fs.docs.map((d) => d.id)], chunks = [];
  for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
  const results = await Promise.all(chunks.map((c) =>
    db.collection('posts').where('authorId', 'in', c).where('createdAt', '<', admin.firestore.Timestamp.fromMillis(before))
      .orderBy('createdAt', 'desc').limit(10).get()));
  const posts = results.flatMap((r) => r.docs.map((d) => ({ id: d.id, ...d.data() })))
    .filter((p) => postVisible(p) && p.createdAt && p.createdAt.toMillis)
    .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis()).slice(0, 15)
    .map((p) => ({ ...p, createdAt: p.createdAt.toMillis() }));
  const v = { posts, next: posts.length ? posts[posts.length - 1].createdAt : null };
  feedCache.set(key, { t: Date.now(), v });
  if (feedCache.size > 5000) feedCache.delete(feedCache.keys().next().value);
  res.json(v);
}));

// ----- profile settings (bio, photo, data saver) -----
app.post('/api/profile', requireFirebaseAuth, rateLimit('profile', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const b = req.body || {}, upd = {};
  if (b.bio !== undefined) { upd.bio = cleanText(b.bio, 200); if (hasBlocked(upd.bio)) throw fail(400, 'Bio contains words that are not allowed'); }
  if (b.pic !== undefined) { if (b.pic && !okMedia(b.pic)) throw fail(400, 'Invalid photo'); upd.pic = b.pic || ''; }
  if (b.cover !== undefined) { if (b.cover && !okMedia(b.cover)) throw fail(400, 'Invalid cover photo'); upd.cover = b.cover || ''; }
  if (b.showSeen !== undefined) { upd.showSeen = !!b.showSeen; if (!upd.showSeen) upd.lastSeen = FieldValue.delete(); }
  if (b.dataSaver !== undefined) upd.dataSaver = !!b.dataSaver;
  if (b.freeMode !== undefined) upd.freeMode = !!b.freeMode;
  if (b.isPrivate !== undefined) {
    upd.isPrivate = b.isPrivate === true; privCache.delete(req.firebaseUser.uid);
    if (!upd.isPrivate) approveAllRequests(req.firebaseUser.uid).catch(() => {}); // going public accepts everyone waiting
    convertPosts(req.firebaseUser.uid, upd.isPrivate).catch((e) => console.error('convertPosts', e.message));
  }
  if (b.lang !== undefined && LANGS.includes(b.lang)) { upd.lang = b.lang; db.collection('pushTokens').doc(req.firebaseUser.uid).set({ lang: b.lang }, { merge: true }).catch(() => {}); }
  if (!Object.keys(upd).length) return res.json({ ok: true });
  upd.updatedAt = FieldValue.serverTimestamp();
  const profileRef = db.collection('profiles').doc(req.firebaseUser.uid);
  const before = await profileRef.get();
  const oldProfile = before.exists ? before.data() : {};
  await profileRef.set(upd, { merge: true });
  const removedMedia = [];
  if (b.pic === '' && oldProfile.pic) removedMedia.push(oldProfile.pic);
  if (b.cover === '' && oldProfile.cover) removedMedia.push(oldProfile.cover);
  if (removedMedia.length) deleteCloudinaryUrls(removedMedia).catch(() => {});
  res.json({ ok: true });
}));

// ----- stories (visible for 24 hours; Firestore TTL on stories.expireAt removes them) -----
app.post('/api/stories', requireFirebaseAuth, rateLimit('story', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const b = req.body || {}, uid = req.firebaseUser.uid;
  const text = cleanText(b.text, 200);
  const type = ['text', 'image', 'video'].includes(b.type) ? b.type : 'text';
  const mediaUrl = typeof b.mediaUrl === 'string' ? b.mediaUrl : '';
  if (type !== 'text' && !okMedia(mediaUrl)) throw fail(400, 'Invalid media');
  if (!text && type === 'text') throw fail(400, 'Write something or add a photo or video');
  if (text && hasBlocked(text)) throw fail(400, 'Your story contains words that are not allowed');
  if (text) spamCheck(uid, text);
  const ref = db.collection('stories').doc();
  await ref.set({ authorId: uid, author: await authorOf(uid), text, type, mediaUrl: type === 'text' ? '' : mediaUrl,
    createdAt: FieldValue.serverTimestamp(), expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 24 * 3600 * 1000) });
  track('stories');
  res.json({ id: ref.id });
}));
app.delete('/api/stories/:id', requireFirebaseAuth, rateLimit('story-del', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ref = db.collection('stories').doc(req.params.id), s = await ref.get();
  if (!s.exists || s.data().authorId !== req.firebaseUser.uid) throw fail(404, 'Not found');
  await ref.delete();
  res.json({ ok: true });
}));
app.get('/api/stories', requireFirebaseAuth, rateLimit('stories', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, now = Date.now();
  const [fs, blocked] = await Promise.all([db.collection('users').doc(uid).collection('following').limit(300).get(), blockSet(uid)]);
  const ids = [uid, ...fs.docs.map((d) => d.id).filter((i) => !blocked.has(i))], chunks = [];
  for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
  const results = await Promise.all(chunks.map((c) => db.collection('stories').where('authorId', 'in', c).limit(150).get()));
  const by = new Map();
  results.flatMap((r) => r.docs).forEach((d) => {
    const x = d.data(); if (!x.createdAt || !x.createdAt.toMillis || now - x.createdAt.toMillis() > 24 * 3600 * 1000) return;
    if (!by.has(x.authorId)) by.set(x.authorId, { authorId: x.authorId, author: x.author || {}, items: [] });
    by.get(x.authorId).items.push({ id: d.id, type: x.type, mediaUrl: x.mediaUrl || '', text: x.text || '', createdAt: x.createdAt.toMillis(), ...(x.authorId === uid ? { views: x.viewCount || 0 } : {}) });
  });
  const list = [...by.values()].map((g) => ({ ...g, items: g.items.sort((a, b) => a.createdAt - b.createdAt), latest: Math.max(...g.items.map((i) => i.createdAt)) }));
  list.sort((a, b) => (a.authorId === uid ? -1 : b.authorId === uid ? 1 : b.latest - a.latest));
  res.json({ stories: list.slice(0, 40) });
}));

// ----- story viewers (who watched my story) -----
app.post('/api/stories/:id/view', requireFirebaseAuth, rateLimit('story-view', 300, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, ref = db.collection('stories').doc(req.params.id), s = await ref.get();
  if (!s.exists || s.data().authorId === uid) return res.json({ ok: true });
  if (await blockedEither(s.data().authorId, uid)) return res.json({ ok: true });
  try {
    await ref.collection('views').doc(uid).create({ uid, at: FieldValue.serverTimestamp() }); // only the first view counts
    await ref.update({ viewCount: FieldValue.increment(1) });
  } catch (e) { /* already counted */ }
  res.json({ ok: true });
}));
app.get('/api/stories/:id/viewers', requireFirebaseAuth, rateLimit('story-viewers', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const ref = db.collection('stories').doc(req.params.id), s = await ref.get();
  if (!s.exists || s.data().authorId !== req.firebaseUser.uid) throw fail(404, 'Not found'); // only the story owner sees viewers
  const v = await ref.collection('views').orderBy('at', 'desc').limit(200).get();
  const profs = v.docs.length ? await db.getAll(...v.docs.map((d) => db.collection('profiles').doc(d.id))) : [];
  res.json({ total: s.data().viewCount || v.size, viewers: v.docs.map((d, i) => { const p = profs[i].exists ? profs[i].data() : {}; return { uid: d.id, name: p.name || 'User', pic: p.pic || '', at: d.data().at && d.data().at.toMillis ? d.data().at.toMillis() : 0 }; }) });
}));

// ----- notes (short status above a profile picture, like Instagram notes; 24 hours) -----
app.post('/api/notes', requireFirebaseAuth, rateLimit('note', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const uid = req.firebaseUser.uid, text = cleanText((req.body || {}).text, 60), ref = db.collection('notes').doc(uid);
  if (!text) { await ref.delete().catch(() => {}); return res.json({ ok: true }); }
  if (hasBlocked(text)) throw fail(400, 'Your note contains words that are not allowed');
  spamCheck(uid, text);
  await ref.set({ authorId: uid, author: await authorOf(uid), text, createdAt: FieldValue.serverTimestamp() });
  res.json({ ok: true });
}));
app.get('/api/notes', requireFirebaseAuth, rateLimit('notes', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, now = Date.now();
  const [fs, blocked] = await Promise.all([db.collection('users').doc(uid).collection('following').limit(300).get(), blockSet(uid)]);
  const ids = [uid, ...fs.docs.map((d) => d.id).filter((i) => !blocked.has(i))];
  const snaps = await db.getAll(...ids.map((i) => db.collection('notes').doc(i)));
  const notes = snaps.filter((d) => d.exists && d.data().createdAt && d.data().createdAt.toMillis && now - d.data().createdAt.toMillis() < 24 * 3600 * 1000)
    .map((d) => { const x = d.data(); return { authorId: x.authorId, author: x.author || {}, text: x.text, createdAt: x.createdAt.toMillis() }; })
    .sort((a, b) => (a.authorId === uid ? -1 : b.authorId === uid ? 1 : b.createdAt - a.createdAt));
  res.json({ notes: notes.slice(0, 40) });
}));

// ----- permanent "Godriad story": shown first to everybody, only the owner can replace or remove it -----
const gsCache = { t: 0, v: null };
app.get('/api/godriad-story', requireFirebaseAuth, rateLimit('godriad-story', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!gsCache.v || Date.now() - gsCache.t > 60 * 1000) {
    const s = await db.collection('config').doc('godriadStory').get();
    gsCache.v = s.exists ? (s.data().items || []) : []; gsCache.t = Date.now();
  }
  res.json({ items: gsCache.v });
}));
app.post('/api/owner/godriad-story', requireFirebaseAuth, requireOwner, rateLimit('owner-gs', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const raw = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 10) : [];
  const items = raw.map((it, i) => {
    const type = ['text', 'image', 'video'].includes(it && it.type) ? it.type : 'text', text = cleanText(it && it.text, 200), mediaUrl = type === 'text' ? '' : (it && it.mediaUrl);
    if (type !== 'text' && !okMedia(mediaUrl)) throw fail(400, 'Invalid media');
    if (type === 'text' && !text) throw fail(400, 'Write something or add a photo or video');
    return { id: 'g' + i, type, text, mediaUrl: mediaUrl || '' };
  });
  await db.collection('config').doc('godriadStory').set({ items, updatedAt: FieldValue.serverTimestamp() });
  gsCache.v = items; gsCache.t = Date.now();
  recordOwnerAudit(req.firebaseUser, items.length ? 'Replaced Godriad story' : 'Removed Godriad story').catch(() => {});
  res.json({ ok: true, items });
}));

// ----- reels tabs: Following and Trending -----
const trendCache = { t: 0, v: [] };
app.get('/api/reels', requireFirebaseAuth, rateLimit('reels', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, now = Date.now();
  const out = (d) => { const p = d.data(); return { id: d.id, ...p, createdAt: p.createdAt && p.createdAt.toMillis ? p.createdAt.toMillis() : now }; };
  if (req.query.tab === 'trending') {
    if (now - trendCache.t > 60000) {
      const sn = await db.collection('posts').where('hidden', '==', false).where('type', 'in', ['reel', 'video']).orderBy('createdAt', 'desc').limit(150).get();
      trendCache.v = sn.docs.map(out).map((p) => ({ p, s: ((p.likeCount || 0) * 2 + (p.commentCount || 0) * 3 + 1) / Math.pow((now - p.createdAt) / 3600000 + 2, 1.2) }))
        .sort((a, b) => b.s - a.s).slice(0, 30).map((x) => x.p);
      trendCache.t = now;
    }
    const blocked = await blockSet(uid);
    return res.json({ posts: await dropPrivate(trendCache.v.filter((p) => !blocked.has(p.authorId)), uid, (await userCtx(uid)).following), next: null });
  }
  const before = Number(req.query.before) || now + 1000;
  const fs = await db.collection('users').doc(uid).collection('following').orderBy('at', 'desc').limit(300).get();
  const ids = fs.docs.map((d) => d.id), chunks = [];
  for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
  const results = await Promise.all(chunks.map((c) => db.collection('posts').where('authorId', 'in', c).where('createdAt', '<', admin.firestore.Timestamp.fromMillis(before)).orderBy('createdAt', 'desc').limit(40).get()));
  const posts = results.flatMap((r) => r.docs.map(out)).filter((p) => postVisible(p) && (p.type === 'reel' || p.type === 'video'))
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
  res.json({ posts, next: posts.length ? posts[posts.length - 1].createdAt : null });
}));

// ----- online / last seen (only stored when the person leaves "Show when I'm online" on) -----
const lastPing = new Map();
app.post('/api/presence', requireFirebaseAuth, rateLimit('presence', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, now = Date.now();
  if (now - (lastPing.get(uid) || 0) < 170000) return res.json({ ok: true });
  lastPing.set(uid, now); if (lastPing.size > 200000) lastPing.clear();
  const ref = db.collection('profiles').doc(uid), p = await ref.get();
  if (p.exists && p.data().showSeen !== false) await ref.set({ lastSeen: FieldValue.serverTimestamp() }, { merge: true });
  trackActive(uid);
  res.json({ ok: true });
}));

// ----- reporting + moderation -----
const REPORT_COLL = { post: 'posts', listing: 'listings', event: 'events', page: 'pages' };
app.post('/api/report', requireFirebaseAuth, rateLimit('report', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const b = req.body || {}, uid = req.firebaseUser.uid;
  const kind = ['user', 'listing', 'event', 'page'].includes(b.kind) ? b.kind : 'post', id = cleanText(b.id, 128), reason = cleanText(b.reason, 300);
  if (!ID_RE.test(id)) throw fail(400, 'Missing target');
  if (!reason) throw fail(400, 'Choose a reason');
  const ref = db.collection('reports').doc(`${kind}_${id}_${uid}`);
  if ((await ref.get()).exists) return res.json({ ok: true });
  await ref.set({ kind, targetId: id, reporter: uid, reason, status: 'open', createdAt: FieldValue.serverTimestamp() });
  track('reports');
  if (REPORT_COLL[kind]) {
    const pref = db.collection(REPORT_COLL[kind]).doc(id), ps = await pref.get();
    if (ps.exists) {
      const n = (ps.data().reportCount || 0) + 1;
      await pref.update({ reportCount: n, hidden: n >= 5 ? true : (ps.data().hidden === PRIV ? PRIV : !!ps.data().hidden) }); // 5 reports auto-hide until an admin reviews
    }
  }
  res.json({ ok: true });
}));

const OWNER_FIELD = { post: 'authorId', listing: 'sellerId', event: 'ownerId', page: 'ownerId' };
app.get('/api/admin/reports', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const s = await db.collection('reports').where('status', '==', 'open').orderBy('createdAt', 'desc').limit(200).get();
  const groups = new Map();
  s.docs.forEach((d) => {
    const r = d.data(), k = r.kind + '|' + r.targetId;
    if (!groups.has(k)) groups.set(k, { id: d.id, kind: r.kind, targetId: r.targetId, count: 0, reasons: {}, firstAt: 0 });
    const g = groups.get(k); g.count++; g.reasons[r.reason || 'Other'] = (g.reasons[r.reason || 'Other'] || 0) + 1; g.firstAt = toMs(r.createdAt);
  });
  const list = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 30);
  await Promise.all(list.map(async (g) => {
    try {
      const coll = REPORT_COLL[g.kind] || (g.kind === 'user' ? 'profiles' : '');
      const t = coll ? (await db.collection(coll).doc(g.targetId).get()) : null, d = t && t.exists ? t.data() : null;
      if (!d) { g.preview = '(already deleted)'; return; }
      g.ownerId = g.kind === 'user' ? g.targetId : d[OWNER_FIELD[g.kind]];
      g.hidden = !!d.hidden;
      g.preview = String(d.text || d.title || d.name || '').slice(0, 200);
      g.mediaUrl = d.mediaUrl || (d.mediaUrls && d.mediaUrls[0]) || d.pic || '';
      if (g.ownerId) g.ownerName = (await profileOf(g.ownerId)).name || '';
    } catch (e) { g.preview = ''; }
  }));
  res.json({ groups: list });
}));
// action: hide (remove from view) | strike (hide + strike) | ban (hide + ban the owner) | dismiss (reports were wrong). All reports for that item are closed together.
app.post('/api/admin/resolve', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const { reportId, action } = req.body || {};
  if (typeof reportId !== 'string' || !reportId) throw fail(400, 'Bad id');
  if (!['hide', 'strike', 'ban', 'dismiss'].includes(action)) throw fail(400, 'Bad action');
  const r = db.collection('reports').doc(reportId), s = await r.get();
  if (!s.exists) throw fail(404, 'Report not found');
  const { kind, targetId } = s.data(), coll = REPORT_COLL[kind];
  let ownerId = kind === 'user' ? targetId : '';
  if (coll) {
    const t = await db.collection(coll).doc(targetId).get();
    if (t.exists) { ownerId = t.data()[OWNER_FIELD[kind]] || ''; await t.ref.set({ hidden: action !== 'dismiss' ? true : (coll === 'posts' && await isPrivateAcct(t.data().authorId) ? PRIV : false), reportCount: action === 'dismiss' ? 0 : (t.data().reportCount || 0) }, { merge: true }); }
  }
  if (ownerId && (action === 'strike' || action === 'ban') && ownerId !== req.firebaseUser.uid) await giveStrike(ownerId, 'report:' + kind);
  if (ownerId && action === 'ban' && ownerId !== req.firebaseUser.uid && !(await isAdmin(ownerId))) await setBanned(ownerId, true);
  const open = await db.collection('reports').where('targetId', '==', targetId).where('status', '==', 'open').limit(300).get();
  const bt = db.batch(); open.docs.forEach((d) => bt.update(d.ref, { status: 'resolved', action, resolvedBy: req.firebaseUser.uid })); await bt.commit();
  track('moderation_' + action);
  res.json({ ok: true });
}));
app.get('/api/admin/analytics', requireFirebaseAuth, requireAdmin, rateLimit('analytics', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const n = Math.max(1, Math.min(60, parseInt(req.query.days, 10) || 14)), keys = [];
  for (let i = 0; i < n; i++) keys.push(dayKey(Date.now() - i * 86400000));
  const count = (q) => q.count().get().then((x) => x.data().count).catch(() => null);
  const [docs, dau, totals] = await Promise.all([
    db.getAll(...keys.map((k) => db.collection('analytics').doc(k))),
    Promise.all(keys.map((k) => count(db.collection('analyticsActive').where('day', '==', k)))),
    Promise.all(['profiles', 'posts', 'listings', 'pages', 'events'].map((c) => count(db.collection(c))))
  ]);
  res.json({ days: keys.map((k, i) => ({ day: k, active: dau[i], ...(docs[i].exists ? docs[i].data() : {}) })),
    totals: { users: totals[0], posts: totals[1], listings: totals[2], pages: totals[3], events: totals[4] } });
}));
app.post('/api/admin/ban', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const uid = (req.body || {}).uid, banned = !!(req.body || {}).banned;
  if (typeof uid !== 'string' || !UID_RE.test(uid)) throw fail(400, 'Bad id');
  await setBanned(uid, banned);
  res.json({ ok: true });
}));

// ----- one-time migration: give existing profiles the fields the new app searches/counts on -----
// Run once as an admin: POST /api/admin/backfill  (repeat until it says done:true)
app.post('/api/admin/backfill', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const after = typeof (req.body || {}).after === 'string' ? req.body.after : null;
  let q = db.collection('profiles').orderBy(admin.firestore.FieldPath.documentId()).limit(400);
  if (after) q = q.startAfter(after);
  const snap = await q.get();
  const batch = db.batch();
  snap.docs.forEach((d) => {
    const p = d.data();
    batch.set(d.ref, {
      nameLower: String(p.name || '').toLowerCase(),
      accountType: p.isBusiness ? 'business' : 'normal',
      currency: p.currency || (COUNTRIES[p.country] ? COUNTRIES[p.country].currency : 'USD'),
      followerCount: p.followerCount || 0, followingCount: p.followingCount || 0, postCount: p.postCount || 0,
      dataSaver: !!p.dataSaver,
      updatedAt: p.updatedAt || FieldValue.serverTimestamp()
    }, { merge: true });
  });
  await batch.commit();
  res.json({ done: snap.size < 400, count: snap.size, next: snap.size ? snap.docs[snap.size - 1].id : null });
}));

// ----- ads + boosted posts shown in the app -----
let adCache = { t: 0, v: { ads: [] } };
app.get('/api/ads/active', requireFirebaseAuth, rateLimit('ads', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (Date.now() - adCache.t < 60000) return res.json(adCache.v);
  const s = await db.collection('ads').where('status', '==', 'approved').limit(50).get();
  const ads = s.docs.map((d) => d.data()).filter((a) => a.until > Date.now())
    .map((a) => ({ business: a.business, text: a.text, phone: a.phone })).slice(0, 3);
  adCache = { t: Date.now(), v: { ads } };
  res.json(adCache.v);
}));
let boostCache = { t: 0, v: { posts: [] } };
app.get('/api/boosted', requireFirebaseAuth, rateLimit('boosted', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (Date.now() - boostCache.t < 60000) return res.json(boostCache.v);
  const s = await db.collection('posts').where('boostedUntil', '>', Date.now()).orderBy('boostedUntil', 'desc').limit(3).get();
  const posts = s.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt && d.data().createdAt.toMillis ? d.data().createdAt.toMillis() : Date.now() })).filter((p) => !p.hidden);
  boostCache = { t: Date.now(), v: { posts } };
  res.json(boostCache.v);
}));

// ----- admin helpers, blocks, edit post -----
app.get('/api/me/admin', requireFirebaseAuth, wrap(async (req, res) => { res.json({ admin: req.firebaseUser.email_verified === true && (isOwnerIdentity(req.firebaseUser) || await isAdmin(req.firebaseUser.uid)) }); }));
app.get('/api/me/owner', requireFirebaseAuth, rateLimit('owner-check', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const owner = isOwnerIdentity(req.firebaseUser);
  const out = { owner, name: owner ? 'Godfrey Owinyi' : null, email: owner ? OWNER_EMAIL : null };
  // Setup help, shown ONLY to someone signed in with the owner's own email address (it reveals nothing to anyone else).
  // It tells the owner exactly which of the three conditions is missing, so the dashboard never just "silently doesn't appear".
  if (!owner && String(req.firebaseUser.email || '').trim().toLowerCase() === OWNER_EMAIL) {
    out.setup = !OWNER_UID ? 'OWNER_UID is not set on the Render server.'
      : req.firebaseUser.uid !== OWNER_UID ? 'OWNER_UID on Render does not match this account. Set it to: ' + req.firebaseUser.uid
      : 'Your email is not verified yet. Verify it, then tap "I verified".';
  }
  res.json(out);
}));
app.get('/api/owner/overview', requireFirebaseAuth, requireOwner, rateLimit('owner-overview', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const checks = { firebase: firebaseReady, paymentsConfigured: !!PAYSTACK_SECRET_KEY, paymentsPaused: process.env.PAYMENTS_PAUSED === '1', cloudinaryConfigured: !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET), pushEnabled: process.env.PUSH_ENABLED === '1' };
  const snap = await db.collection('analytics').doc(dayKey()).get().catch(() => null);
  const today = snap && snap.exists ? (snap.data() || {}) : {};
  const config = await appConfig();
  await recordOwnerAudit(req.firebaseUser, 'owner.dashboard.opened');
  res.json({ owner: { name: 'Godfrey Owinyi', email: OWNER_EMAIL }, checks, config, today: { signups: today.signups || 0, posts: today.posts || 0, reports: today.reports || 0, payments: today.payments || 0 } });
}));
app.get('/api/owner/audit', requireFirebaseAuth, requireOwner, rateLimit('owner-audit', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const snap = await db.collection('ownerAudit').orderBy('createdAt', 'desc').limit(30).get();
  res.json({ entries: snap.docs.map(d => { const x = d.data(); return { action: x.action, email: x.email, createdAt: x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : null }; }) });
}));
app.post('/api/owner/settings', requireFirebaseAuth, requireOwner, rateLimit('owner-settings', 10, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const b = req.body || {};
  const maintenance = b.maintenance === true;
  const notice = cleanText(b.notice || '', 300);
  await db.collection('config').doc('app').set({ maintenance, notice, updatedAt: FieldValue.serverTimestamp(), updatedBy: req.firebaseUser.uid }, { merge: true });
  cfgCache = { t: 0, v: null };
  await recordOwnerAudit(req.firebaseUser, 'owner.settings.updated', { maintenance, noticeChanged: true });
  res.json({ ok: true, maintenance, notice });
}));

// Authorized YouTube station allowlist. Configure YOUTUBE_CHANNELS_JSON in Render as
// a JSON array of {name,type,channelId?,videoId?,description?}. Never accept arbitrary URLs.
function loadYoutubeStations() {
  let raw;
  try { raw = JSON.parse(process.env.YOUTUBE_CHANNELS_JSON || '[]'); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 100).map((x) => {
    if (!x || typeof x !== 'object') return null;
    const name = String(x.name || '').trim().slice(0, 80);
    const type = x.type === 'live' ? 'live' : x.type === 'tv' ? 'tv' : '';
    const channelId = typeof x.channelId === 'string' && /^UC[a-zA-Z0-9_-]{22}$/.test(x.channelId) ? x.channelId : '';
    const videoId = typeof x.videoId === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(x.videoId) ? x.videoId : '';
    if (!name || !type || (!channelId && !videoId)) return null;
    const embedUrl = videoId
      ? 'https://www.youtube-nocookie.com/embed/' + videoId
      : 'https://www.youtube-nocookie.com/embed/live_stream?channel=' + channelId;
    return { id: (type + '_' + (videoId || channelId)).slice(0, 40), name, type, channelId,
      description: String(x.description || '').trim().slice(0, 180), embedUrl };
  }).filter(Boolean);
}

app.get('/api/entitlements', requireFirebaseAuth, wrap(async (req, res) => {
  const snap = await db.collection('entitlements').doc(req.firebaseUser.uid).get();
  const e = snap.exists ? snap.data() : {};
  const until = Number(e.featureBundleUntil || 0);
  const active = until > Date.now();
  const features = active && Array.isArray(e.features) ? e.features.filter((f) => ['vip', 'godriad_tv', 'live_worldwide'].includes(f)) : [];
  res.json({ active, features, until: active ? until : 0, bundle: active ? (e.featureBundle || '') : '' });
}));

app.get('/api/media/channels', requireFirebaseAuth, wrap(async (req, res) => {
  const snap = await db.collection('entitlements').doc(req.firebaseUser.uid).get();
  const e = snap.exists ? snap.data() : {};
  const active = Number(e.featureBundleUntil || 0) > Date.now();
  const features = active && Array.isArray(e.features) ? e.features : [];
  const type = req.query.type === 'live' ? 'live' : 'tv';
  const required = type === 'live' ? 'live_worldwide' : 'godriad_tv';
  if (!features.includes(required)) return res.status(403).json({ error: 'This feature requires an active Godriad Plus bundle.' });
  const channels = loadYoutubeStations().filter((c) => c.type === type);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ type, channels });
}));

// Live event discovery: one cached YouTube search across the approved broadcaster
// allowlist. The API key stays on Render and is never returned to the browser.
// A 30-minute shared cache limits search.list usage to at most ~48 calls/day
// per running instance under normal traffic (YouTube default quota is limited).
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const LIVE_EVENTS_CACHE_MS = 30 * 60 * 1000;
let liveEventsCache = { at: 0, events: [], error: '' };
let liveEventsRefresh = null;

async function discoverApprovedLiveEvents() {
  if (!YOUTUBE_API_KEY) return { events: [], configured: false, updatedAt: 0 };
  const approved = new Map();
  for (const station of loadYoutubeStations()) {
    if (station.channelId) approved.set(station.channelId, station.name);
  }
  if (!approved.size) return { events: [], configured: true, updatedAt: Date.now() };
  if (Date.now() - liveEventsCache.at < LIVE_EVENTS_CACHE_MS) {
    return { events: liveEventsCache.events, configured: true, updatedAt: liveEventsCache.at, warning: liveEventsCache.error || undefined };
  }
  if (liveEventsRefresh) return liveEventsRefresh;
  liveEventsRefresh = (async () => {
    try {
      const params = new URLSearchParams({
        part: 'snippet', type: 'video', eventType: 'live', videoEmbeddable: 'true',
        safeSearch: 'strict', maxResults: '50', order: 'relevance',
        q: 'live news OR live event OR live broadcast', key: YOUTUBE_API_KEY
      });
      const response = await fetch('https://www.googleapis.com/youtube/v3/search?' + params.toString(), {
        method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reason = payload && payload.error && payload.error.errors && payload.error.errors[0] && payload.error.errors[0].reason;
        throw new Error(reason || 'YouTube live search unavailable');
      }
      const events = (Array.isArray(payload.items) ? payload.items : []).map((item) => {
        const videoId = item && item.id && item.id.videoId;
        const snippet = item && item.snippet || {};
        const channelId = snippet.channelId || '';
        if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !approved.has(channelId)) return null;
        return {
          id: videoId,
          name: String(snippet.title || 'Live broadcast').slice(0, 160),
          broadcaster: approved.get(channelId) || String(snippet.channelTitle || 'Approved broadcaster').slice(0, 80),
          description: String(snippet.description || '').slice(0, 220),
          thumbnail: snippet.thumbnails && (snippet.thumbnails.medium || snippet.thumbnails.default) ? (snippet.thumbnails.medium || snippet.thumbnails.default).url : '',
          embedUrl: 'https://www.youtube-nocookie.com/embed/' + videoId,
          watchUrl: 'https://www.youtube.com/watch?v=' + videoId,
          publishedAt: snippet.publishedAt || ''
        };
      }).filter(Boolean);
      const unique = Array.from(new Map(events.map((event) => [event.id, event])).values()).slice(0, 30);
      liveEventsCache = { at: Date.now(), events: unique, error: '' };
      return { events: unique, configured: true, updatedAt: liveEventsCache.at };
    } catch (error) {
      // Keep the last known good results during temporary YouTube/API failures.
      liveEventsCache = { ...liveEventsCache, error: String(error && error.message || 'Live search temporarily unavailable').slice(0, 120) };
      return { events: liveEventsCache.events, configured: true, updatedAt: liveEventsCache.at, warning: liveEventsCache.error };
    } finally {
      liveEventsRefresh = null;
    }
  })();
  return liveEventsRefresh;
}

app.get('/api/media/events', requireFirebaseAuth, rateLimit('live-events', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const snap = await db.collection('entitlements').doc(req.firebaseUser.uid).get();
  const e = snap.exists ? snap.data() : {};
  const active = Number(e.featureBundleUntil || 0) > Date.now();
  const features = active && Array.isArray(e.features) ? e.features : [];
  if (!features.includes('live_worldwide')) return res.status(403).json({ error: 'This feature requires an active Godriad Plus bundle.' });
  const result = await discoverApprovedLiveEvents();
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(result);
}));
app.get('/api/admin/pending-ads', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const s = await db.collection('ads').where('status', '==', 'pending_review').limit(50).get();
  res.json({ ads: s.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt && d.data().createdAt.toMillis() })) });
}));
app.post('/api/admin/ads/review', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const { reference, approve } = req.body || {};
  if (typeof reference !== 'string' || !REF_RE.test(reference)) throw fail(400, 'Bad reference');
  const ref = db.collection('ads').doc(reference), s = await ref.get();
  if (!s.exists) throw fail(404, 'Ad not found');
  if (approve) await ref.update({ status: 'approved', until: Date.now() + (s.data().durationDays || 7) * DAY_MS, reviewedBy: req.firebaseUser.uid });
  else await ref.update({ status: 'rejected', reviewedBy: req.firebaseUser.uid });
  adCache.t = 0; // approved ads show up right away
  res.json({ ok: true });
}));

// ----- block / unblock -----
async function blockedEither(a, b) {
  const s = await db.getAll(db.collection('blocks').doc(a + '_' + b), db.collection('blocks').doc(b + '_' + a), { fieldMask: [] });
  return s[0].exists || s[1].exists;
}
app.post('/api/users/:uid/block', requireFirebaseAuth, rateLimit('block', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const them = req.params.uid, me = req.firebaseUser.uid, block = (req.body || {}).block !== false;
  if (!UID_RE.test(them) || them === me) throw fail(400, 'Bad request');
  const ref = db.collection('blocks').doc(me + '_' + them);
  if (!block) { await ref.delete(); return res.json({ ok: true }); }
  await ref.set({ blocker: me, blocked: them, at: FieldValue.serverTimestamp() });
  // blocking removes follows in both directions
  const pairs = [[me, them], [them, me]];
  for (const [a, b] of pairs) {
    const f = db.collection('users').doc(a).collection('following').doc(b);
    if ((await f.get()).exists) {
      const bt = db.batch(); bt.delete(f); bt.delete(db.collection('users').doc(b).collection('followers').doc(a)); await bt.commit();
      bump('profiles/' + a, 'followingCount', -1); bump('profiles/' + b, 'followerCount', -1);
    }
  }
  res.json({ ok: true });
}));
app.get('/api/blocks', requireFirebaseAuth, rateLimit('blocks', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const s = await db.collection('blocks').where('blocker', '==', req.firebaseUser.uid).limit(500).get();
  res.json({ ids: s.docs.map((d) => d.data().blocked) });
}));

// ----- edit a post -----
app.post('/api/posts/:id/edit', requireFirebaseAuth, rateLimit('post-edit', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const text = cleanText((req.body || {}).text, 5000);
  if (hasBlocked(text)) throw fail(400, 'Your post contains words that are not allowed');
  const ref = db.collection('posts').doc(req.params.id), s = await ref.get();
  if (!s.exists) throw fail(404, 'Post not found');
  if (s.data().authorId !== req.firebaseUser.uid) throw fail(403, 'Not your post');
  if (!text && !s.data().mediaUrl) throw fail(400, 'A post cannot be empty');
  await ref.update({ text, tags: extractTags(text), editedAt: FieldValue.serverTimestamp() });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------
// 15. 404 + ERROR HANDLERS (always JSON, never stack traces)
// ---------------------------------------------------------------

// ----- group creation: creator is the only initial member; everyone else must accept an invite -----
app.post('/api/groups', requireFirebaseAuth, rateLimit('group', 5, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const b = req.body || {}, me = req.firebaseUser.uid;
  const name = cleanText(b.name, 40);
  if (name.length < 2) throw fail(400, 'Enter a group name');
  if (hasBlocked(name)) throw fail(400, 'That group name is not allowed');
  const wanted = [...new Set((Array.isArray(b.members) ? b.members : [])
    .filter((x) => typeof x === 'string' && UID_RE.test(x) && x !== me))].slice(0, 49);
  if (!wanted.length) throw fail(400, 'Pick at least one person to invite');
  const candidates = await consentingMembers(me, wanted);
  const ok = [];
  for (const candidate of candidates) {
    let blocked = false;
    for (const accepted of ok) if (await blockedEither(candidate, accepted)) { blocked = true; break; }
    if (!blocked) ok.push(candidate);
  }
  if (!ok.length) throw fail(400, 'Nobody can be invited. Invitees must follow you and must not have a block relationship with you.');
  const batch = db.batch();
  const groupRef = db.collection('conversations').doc();
  batch.set(groupRef, {
    members: [me], isGroup: true, name, lastMessage: '', lastSenderId: '',
    updatedAt: FieldValue.serverTimestamp(), reads: {}, createdBy: me
  });
  const inviteCol = db.collection('groupInvitations');
  for (const uid of ok) {
    const inv = inviteCol.doc();
    batch.set(inv, {
      conversationId: groupRef.id, groupName: name, inviterUid: me,
      inviteeUid: uid, status: 'pending',
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
  }
  await batch.commit();
  track('groups');
  await Promise.all(ok.map((u) => notify(u, me, 'group_invite', {
    invitationId: null, convId: groupRef.id, text: name
  }).catch(() => {})));
  res.json({ id: groupRef.id, invited: ok.length, skipped: wanted.length - ok.length });
}));

// ----- TURN relay credentials for video calls (set TURN_URLS plus TURN_USERNAME/TURN_CREDENTIAL, or TURN_SECRET for coturn) -----
app.get('/api/turn', requireFirebaseAuth, rateLimit('turn', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const urls = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return res.json({ iceServers: [] });
  let username = process.env.TURN_USERNAME || '', credential = process.env.TURN_CREDENTIAL || '';
  if (process.env.TURN_SECRET) {
    username = String(Math.floor(Date.now() / 1000) + 3600) + ':' + req.firebaseUser.uid;
    credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
  }
  if (!username || !credential) return res.json({ iceServers: [] });
  res.json({ iceServers: [{ urls, username, credential }] });
}));

// ----- one-time: make sure every old post has hidden:false so the new secure feed queries find it -----
app.post('/api/admin/backfill-posts', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  const after = typeof (req.body || {}).after === 'string' ? req.body.after : null;
  let q = db.collection('posts').orderBy(admin.firestore.FieldPath.documentId()).limit(400);
  if (after) q = q.startAfter(after);
  const snap = await q.get();
  const batch = db.batch(); let fixed = 0;
  snap.docs.forEach((d) => { if (typeof d.data().hidden !== 'boolean' && d.data().hidden !== PRIV) { batch.set(d.ref, { hidden: false }, { merge: true }); fixed++; } });
  if (fixed) await batch.commit();
  res.json({ done: snap.size < 400, count: snap.size, fixed, next: snap.size ? snap.docs[snap.size - 1].id : null });
}));

// ----- what each product costs THIS user (in the currency they will be charged) -----
app.get('/api/prices', requireFirebaseAuth, rateLimit('prices', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const u = await db.collection('users').doc(req.firebaseUser.uid).get();
  const cur = chargeCurrency(u.exists ? u.data().currency : '');
  const prices = {};
  for (const id of Object.keys(PAYMENT_PRODUCTS)) prices[id] = priceFor(id, cur).major;
  const pc = u.exists ? String(u.data().currency || '').toUpperCase() : '';
  const out = { currency: cur, prices };
  if (pc && pc !== cur && RATES_PER_USD[pc] && RATES_PER_USD[cur]) { // "about" amount in the user's own currency (display only)
    const lp = {};
    for (const id of Object.keys(prices)) lp[id] = approxLocal(prices[id], cur, pc);
    out.local = { currency: pc, prices: lp };
  }
  res.json(out);
}));

// =====================================================================
// PHASE 3-4: group admin, photo messages, saved posts, memories, pages, events, marketplace,
// creator dashboard and recommendations. All of these collections are server-only (client rules
// deny them), so they are reached only through the API below.
// =====================================================================
const toMs = (t) => (t && t.toMillis ? t.toMillis() : (typeof t === 'number' ? t : 0));
const tsOf = (ms) => admin.firestore.Timestamp.fromMillis(ms);
const pairId = (a, b) => a + '_' + b;
const CURRENCY_SET = new Set(Object.values(COUNTRIES).map((c) => c.currency));
const MARKET_CATEGORIES = ['Electronics', 'Vehicles', 'Property', 'Home & Garden', 'Fashion', 'Services', 'Baby & Kids', 'Sports & Hobbies', 'Other'];
const PAGE_CATEGORIES = ['Business', 'Brand', 'Community', 'Creator', 'Education', 'Church or charity', 'News', 'Entertainment', 'Other'];

async function blockSet(uid) {
  const [a, b] = await Promise.all([
    db.collection('blocks').where('blocker', '==', uid).limit(500).get(),
    db.collection('blocks').where('blocked', '==', uid).limit(500).get()
  ]);
  return new Set([...a.docs.map((d) => d.data().blocked), ...b.docs.map((d) => d.data().blocker)]);
}
async function profileOf(uid) { return (await db.collection('profiles').doc(uid).get()).data() || {}; }
const postOut = (d) => ({ id: d.id, ...d.data(), createdAt: toMs(d.data().createdAt) });

// ---------- group admin ----------
async function loadGroup(id, uid) {
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('conversations').doc(id), s = await ref.get();
  const c = s.exists ? s.data() : null;
  if (!c || !c.isGroup || !(c.members || []).includes(uid)) throw fail(404, 'Group not found');
  return { ref, c };
}
const needAdmin = (c, uid) => { if (c.createdBy !== uid) throw fail(403, 'Only the group admin can do that'); };
async function consentingMembers(me, wanted) { // only people who follow the admin, and who are not blocked either way
  const list = [...new Set((Array.isArray(wanted) ? wanted : []).filter((x) => typeof x === 'string' && UID_RE.test(x) && x !== me))].slice(0, 60);
  if (!list.length) return [];
  const snaps = await db.getAll(...list.map((u) => db.collection('users').doc(u).collection('following').doc(me)), { fieldMask: [] });
  const ok = [];
  for (let i = 0; i < list.length; i++) if (snaps[i].exists && !(await blockedEither(me, list[i]))) ok.push(list[i]);
  return ok;
}
app.get('/api/groups/:id', requireFirebaseAuth, rateLimit('grp-get', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const { c } = await loadGroup(req.params.id, req.firebaseUser.uid);
  const snaps = await db.getAll(...c.members.map((u) => db.collection('profiles').doc(u)));
  const pending = c.createdBy === req.firebaseUser.uid
    ? await db.collection('groupInvitations').where('conversationId', '==', req.params.id).get()
    : null;
  const pendingCount = pending ? pending.docs.filter((d) => d.data().status === 'pending').length : undefined;
  res.json({ id: req.params.id, name: c.name, admin: c.createdBy, pendingInvites: pendingCount,
    members: snaps.map((s, i) => ({ uid: c.members[i], name: (s.data() || {}).name || 'User', pic: (s.data() || {}).pic || '' })) });
}));
app.post('/api/groups/:id/leave', requireFirebaseAuth, rateLimit('grp-mod', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { ref, c } = await loadGroup(req.params.id, uid);
  const rest = c.members.filter((m) => m !== uid);
  if (rest.length < 2) await db.recursiveDelete(ref);
  else await ref.update({ members: rest, createdBy: c.createdBy === uid ? rest[0] : c.createdBy });
  res.json({ ok: true });
}));
app.post('/api/groups/:id/rename', requireFirebaseAuth, rateLimit('grp-mod', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { ref, c } = await loadGroup(req.params.id, uid); needAdmin(c, uid);
  const name = cleanText((req.body || {}).name, 40);
  if (name.length < 2) throw fail(400, 'Enter a group name');
  if (hasBlocked(name)) throw fail(400, 'That group name is not allowed');
  await ref.update({ name }); res.json({ ok: true });
}));
app.post('/api/groups/:id/add', requireFirebaseAuth, rateLimit('grp-mod', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { c } = await loadGroup(req.params.id, uid); needAdmin(c, uid);
  const ok = (await consentingMembers(uid, (req.body || {}).members))
    .filter((u) => !c.members.includes(u));
  const safe = [];
  for (const candidate of ok) {
    let blocked = false;
    for (const member of c.members) if (await blockedEither(candidate, member)) { blocked = true; break; }
    if (!blocked) safe.push(candidate);
  }
  if (!safe.length) throw fail(403, 'No selected person can be invited because of a block relationship with a current group member');
  if (!ok.length) throw fail(400, 'Nobody can be invited. People must follow you and must not have blocked each other.');
  const pending = await db.collection('groupInvitations')
    .where('conversationId', '==', req.params.id).get();
  const already = new Set(pending.docs.filter((d) => d.data().status === 'pending').map((d) => d.data().inviteeUid));
  const fresh = safe.filter((u) => !already.has(u));
  if (!fresh.length) throw fail(400, 'Those people already have pending invitations');
  if (c.members.length + already.size + fresh.length > 50) throw fail(400, 'A group can have at most 50 members including pending invitations');
  const batch = db.batch(), inviteCol = db.collection('groupInvitations');
  for (const inviteeUid of fresh) {
    const inv = inviteCol.doc();
    batch.set(inv, {
      conversationId: req.params.id, groupName: c.name, inviterUid: uid,
      inviteeUid, status: 'pending',
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
  }
  await batch.commit();
  await Promise.all(fresh.map((u) => notify(u, uid, 'group_invite', {
    convId: req.params.id, text: c.name
  }).catch(() => {})));
  res.json({ ok: true, invited: fresh.length, skipped: ok.length - fresh.length });
}));

// Invitations are private server-managed records. A person becomes a member only after acceptance.
app.get('/api/group-invitations', requireFirebaseAuth, rateLimit('grp-inv', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  const snap = await db.collection('groupInvitations').where('inviteeUid', '==', uid).limit(100).get();
  const out = [];
  for (const d of snap.docs) {
    const v = d.data();
    if (v.status !== 'pending') continue;
    const groupSnap = await db.collection('conversations').doc(v.conversationId).get();
    const g = groupSnap.exists ? groupSnap.data() : null;
    if (!g || !g.isGroup || (g.members || []).includes(uid) || (g.members || []).length >= 50) continue;
    const inviter = await authorOf(v.inviterUid);
    out.push({ id: d.id, conversationId: v.conversationId, groupName: g.name || v.groupName, inviter: inviter.name });
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ invitations: out });
}));
app.post('/api/group-invitations/:id/accept', requireFirebaseAuth, rateLimit('grp-inv-act', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad invitation');
  const invRef = db.collection('groupInvitations').doc(req.params.id);
  await db.runTransaction(async (tx) => {
    const invSnap = await tx.get(invRef);
    if (!invSnap.exists) throw fail(404, 'Invitation not found');
    const inv = invSnap.data();
    if (inv.inviteeUid !== uid || inv.status !== 'pending') throw fail(403, 'This invitation is no longer available');
    const groupRef = db.collection('conversations').doc(inv.conversationId);
    const groupSnap = await tx.get(groupRef);
    if (!groupSnap.exists) throw fail(404, 'Group no longer exists');
    const g = groupSnap.data(), members = Array.isArray(g.members) ? g.members : [];
    if (!g.isGroup || members.includes(uid)) throw fail(409, 'You are already in this group');
    if (members.length >= 50) throw fail(409, 'This group is full');
    const blockRefs = members.flatMap((m) => [
      db.collection('blocks').doc(uid + '_' + m),
      db.collection('blocks').doc(m + '_' + uid)
    ]);
    const blockSnaps = [];
    for (const r of blockRefs) blockSnaps.push(await tx.get(r));
    if (blockSnaps.some((s) => s.exists)) throw fail(403, 'You cannot join because a block exists between you and a group member');
    tx.update(groupRef, { members: [...members, uid] });
    tx.update(invRef, { status: 'accepted', updatedAt: FieldValue.serverTimestamp() });
  });
  res.json({ ok: true, conversationId: (await invRef.get()).data().conversationId });
}));
app.post('/api/group-invitations/:id/decline', requireFirebaseAuth, rateLimit('grp-inv-act', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad invitation');
  const ref = db.collection('groupInvitations').doc(req.params.id), snap = await ref.get();
  if (!snap.exists || snap.data().inviteeUid !== uid || snap.data().status !== 'pending') throw fail(404, 'Invitation not found');
  await ref.update({ status: 'declined', updatedAt: FieldValue.serverTimestamp() });
  res.json({ ok: true });
}));
app.post('/api/groups/:id/remove', requireFirebaseAuth, rateLimit('grp-mod', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { ref, c } = await loadGroup(req.params.id, uid); needAdmin(c, uid);
  const target = (req.body || {}).uid;
  if (typeof target !== 'string' || target === uid || !c.members.includes(target)) throw fail(400, 'Bad member');
  await ref.update({ members: c.members.filter((m) => m !== target) });
  res.json({ ok: true });
}));

// ---------- photo / video messages ----------
// Tells the other members about a new message (the message itself is written by the app). Also counts it for analytics.
app.post('/api/chats/:id/ping', requireFirebaseAuth, rateLimit('chat-ping', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, s = await db.collection('conversations').doc(req.params.id).get(), c = s.exists ? s.data() : null;
  if (!c || !(c.members || []).includes(uid)) throw fail(404, 'Chat not found');
  track('messages');
  pushChat(c, req.params.id, uid).catch(() => {});
  res.json({ ok: true });
}));

// ---------- edit / unsend / remove-for-me (Facebook-style message actions) ----------
// The app never changes messages itself (Firestore rules forbid it): these routes check who you are first.
const MSG_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
async function loadOwnMessage(req, needSender) {
  const cid = String(req.params.id || ''), mid = String(req.params.mid || '');
  if (!ID_RE.test(cid) || !MSG_ID_RE.test(mid)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, cref = db.collection('conversations').doc(cid), cs = await cref.get();
  const c = cs.exists ? cs.data() : null;
  if (!c || !(c.members || []).includes(uid)) throw fail(404, 'Chat not found');
  const mref = cref.collection('messages').doc(mid), ms = await mref.get();
  if (!ms.exists) throw fail(404, 'Message not found');
  const m = ms.data();
  if (needSender && m.senderId !== uid) throw fail(403, 'You can only change your own messages');
  return { uid, cref, mref, m, mid };
}
// If the changed message is the newest one, the chat list preview must change too (without marking the chat unread).
async function refreshChatPreview(cref, mid, preview) {
  const last = await cref.collection('messages').orderBy('createdAt', 'desc').limit(1).get();
  if (!last.empty && last.docs[0].id === mid) await cref.update({ lastMessage: String(preview).slice(0, 80) });
}
app.post('/api/chats/:id/messages/:mid/edit', requireFirebaseAuth, rateLimit('msg-edit', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const { cref, mref, m, mid } = await loadOwnMessage(req, true);
  const text = typeof (req.body || {}).text === 'string' ? req.body.text.trim() : '';
  if (m.deleted) throw fail(400, 'This message was unsent');
  if (!m.text || m.mediaUrl) throw fail(400, 'Only text messages can be edited');
  if (!text || text.length > 2000) throw fail(400, 'Message must be 1 to 2000 characters');
  const created = m.createdAt && m.createdAt.toMillis ? m.createdAt.toMillis() : 0;
  if (!created || Date.now() - created > 15 * 60 * 1000) throw fail(400, 'You can edit a message only within 15 minutes');
  if (text === m.text) return res.json({ ok: true });
  await mref.update({ text, editedAt: FieldValue.serverTimestamp() });
  await refreshChatPreview(cref, mid, text).catch(() => {});
  res.json({ ok: true });
}));
app.post('/api/chats/:id/messages/:mid/unsend', requireFirebaseAuth, rateLimit('msg-unsend', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const { cref, mref, m, mid } = await loadOwnMessage(req, true);
  if (!m.deleted) {
    await mref.update({ deleted: true, text: '', mediaUrl: FieldValue.delete(), mediaType: FieldValue.delete(), editedAt: FieldValue.delete(), deletedAt: FieldValue.serverTimestamp() });
    await refreshChatPreview(cref, mid, 'Message unsent').catch(() => {});
  }
  res.json({ ok: true });
}));
app.post('/api/chats/:id/messages/:mid/hide', requireFirebaseAuth, rateLimit('msg-hide', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const { uid, mref } = await loadOwnMessage(req, false);
  await mref.update({ hiddenFor: FieldValue.arrayUnion(uid) });
  res.json({ ok: true });
}));

// ---------- emoji reactions on messages + typing indicator ----------
const MSG_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const UID_KEY_RE = /^[A-Za-z0-9_-]{6,128}$/;
app.post('/api/chats/:id/messages/:mid/react', requireFirebaseAuth, rateLimit('msg-react', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const { uid, mref, m } = await loadOwnMessage(req, false);
  if (!UID_KEY_RE.test(uid)) throw fail(400, 'Bad user');
  if (m.deleted) throw fail(400, 'This message was unsent');
  const e = typeof (req.body || {}).emoji === 'string' ? req.body.emoji : '';
  if (e && !MSG_REACTIONS.includes(e)) throw fail(400, 'Bad reaction');
  await mref.update({ ['reactions.' + uid]: e ? e : FieldValue.delete() });
  res.json({ ok: true });
}));
app.post('/api/chats/:id/typing', requireFirebaseAuth, rateLimit('chat-typing', 600, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid;
  if (!UID_KEY_RE.test(uid)) throw fail(400, 'Bad user');
  const ref = db.collection('conversations').doc(req.params.id), s = await ref.get(), c = s.exists ? s.data() : null;
  if (!c || !(c.members || []).includes(uid)) throw fail(404, 'Chat not found');
  const on = !(req.body && req.body.on === false);
  await ref.update({ ['typing.' + uid]: on ? Date.now() : FieldValue.delete() });
  res.json({ ok: true });
}));
app.post('/api/chats/:id/media', requireFirebaseAuth, rateLimit('chat-media', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  const uid = req.firebaseUser.uid, b = req.body || {};
  const ref = db.collection('conversations').doc(req.params.id), s = await ref.get();
  const c = s.exists ? s.data() : null;
  if (!c || !(c.members || []).includes(uid)) throw fail(404, 'Chat not found');
  if (!c.isGroup) { const other = c.members.find((m) => m !== uid); if (other && await blockedEither(uid, other)) throw fail(403, 'You cannot message this person'); }
  const type = b.mediaType === 'video' ? 'video' : 'image';
  if (!okMedia(b.mediaUrl)) throw fail(400, 'Invalid media');
  await ref.collection('messages').add({ senderId: uid, senderName: (await authorOf(uid)).name, text: '', mediaUrl: b.mediaUrl, mediaType: type, createdAt: FieldValue.serverTimestamp() });
  await ref.update({ lastMessage: type === 'video' ? '🎥 Video' : '📷 Photo', lastSenderId: uid, updatedAt: FieldValue.serverTimestamp(), ['reads.' + uid]: FieldValue.serverTimestamp() });
  track('messages');
  pushChat(c, req.params.id, uid).catch(() => {});
  res.json({ ok: true });
}));

// ---------- saved posts + collections ----------
app.post('/api/saves', requireFirebaseAuth, rateLimit('save', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, b = req.body || {}, pid = cleanText(b.postId, 128);
  if (!ID_RE.test(pid)) throw fail(400, 'Bad id');
  const ref = db.collection('saves').doc(pairId(uid, pid));
  if (b.save === false) { await ref.delete(); return res.json({ ok: true }); }
  const ps = await db.collection('posts').doc(pid).get();
  if (!ps.exists || !(await canSeePost(uid, ps.data()))) throw fail(404, 'Post not found');
  const name = cleanText(b.collection, 30) || 'Saved';
  if (hasBlocked(name)) throw fail(400, 'That collection name is not allowed');
  await ref.set({ uid, postId: pid, collection: name, createdAt: FieldValue.serverTimestamp() });
  res.json({ ok: true });
}));
app.get('/api/saves', requireFirebaseAuth, rateLimit('saves-list', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, col = cleanText(req.query.collection, 30), before = Number(req.query.before) || Date.now() + 1000;
  let q = db.collection('saves').where('uid', '==', uid);
  if (col) q = q.where('collection', '==', col);
  const snap = await q.where('createdAt', '<', tsOf(before)).orderBy('createdAt', 'desc').limit(15).get();
  const ids = snap.docs.map((d) => d.data().postId);
  const pSnaps = ids.length ? await db.getAll(...ids.map((p) => db.collection('posts').doc(p))) : [];
  const blocked = await blockSet(uid);
  const posts = await dropPrivate(pSnaps.filter((s) => s.exists).map(postOut).filter((p) => postVisible(p) && !blocked.has(p.authorId)), uid, (await userCtx(uid)).following);
  res.json({ posts, next: snap.docs.length === 15 ? toMs(snap.docs[snap.docs.length - 1].data().createdAt) : null });
}));
app.get('/api/saves/collections', requireFirebaseAuth, rateLimit('saves-cols', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const snap = await db.collection('saves').where('uid', '==', req.firebaseUser.uid).limit(1000).get();
  const counts = {}; snap.docs.forEach((d) => { const n = d.data().collection || 'Saved'; counts[n] = (counts[n] || 0) + 1; });
  res.json({ total: snap.size, collections: Object.entries(counts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) });
}));

// ---------- memories ("on this day") ----------
function memoryRanges(now, tzOffsetMin, years) {
  const off = Number.isFinite(tzOffsetMin) ? Math.max(-840, Math.min(840, tzOffsetMin)) : 0;
  const local = new Date(now - off * 60000); // UTC fields of this date = the user's wall clock
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate(), out = [];
  for (let k = 1; k <= years; k++) {
    if (new Date(Date.UTC(y - k, m, d)).getUTCMonth() !== m) continue; // skip 29 Feb in non-leap years
    const start = Date.UTC(y - k, m, d) + off * 60000;
    out.push({ yearsAgo: k, start, end: start + 86400000 });
  }
  return out;
}
app.get('/api/memories', requireFirebaseAuth, rateLimit('memories', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, ranges = memoryRanges(Date.now(), parseInt(req.query.tz, 10), 5);
  const results = await Promise.all(ranges.map((r) => db.collection('posts').where('authorId', '==', uid)
    .where('createdAt', '>=', tsOf(r.start)).where('createdAt', '<', tsOf(r.end)).orderBy('createdAt', 'desc').limit(5).get()));
  const memories = ranges.map((r, i) => ({ yearsAgo: r.yearsAgo, posts: results[i].docs.map(postOut).filter(postVisible) })).filter((m) => m.posts.length);
  res.json({ memories });
}));

// ---------- pages ----------
const pageOut = (id, p) => ({ id, ownerId: p.ownerId, name: p.name, about: p.about || '', category: p.category || 'Other', pic: p.pic || '', followerCount: p.followerCount || 0, postCount: p.postCount || 0 });
async function loadPage(id) {
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('pages').doc(id), s = await ref.get();
  if (!s.exists) throw fail(404, 'Page not found');
  return { ref, p: s.data() };
}
app.post('/api/pages', requireFirebaseAuth, rateLimit('page-new', 5, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const uid = req.firebaseUser.uid, b = req.body || {};
  const name = cleanText(b.name, 60), about = cleanText(b.about, 300), category = PAGE_CATEGORIES.includes(b.category) ? b.category : 'Other';
  if (name.length < 3) throw fail(400, 'Page name must be at least 3 characters');
  if (hasBlocked(name + ' ' + about)) throw fail(400, 'Your page contains words that are not allowed');
  const email = String(req.firebaseUser.email || '').toLowerCase();
  if (RESERVED_SLUGS.has(nameSlug(name)) && !(OWNER_EMAIL && email === OWNER_EMAIL)) throw fail(409, 'That name is reserved. Choose another.');
  if (b.pic && !okMedia(b.pic)) throw fail(400, 'Invalid photo');
  if ((await db.collection('pages').where('ownerId', '==', uid).limit(4).get()).size >= 3) throw fail(400, 'You can have at most 3 pages');
  const me = await profileOf(uid);
  const ref = await db.collection('pages').add({ ownerId: uid, name, nameLower: name.toLowerCase(), about, category, pic: b.pic || '', country: me.country || '',
    followerCount: 0, postCount: 0, reportCount: 0, hidden: false, createdAt: FieldValue.serverTimestamp() });
  track('pages_created');
  res.json({ id: ref.id });
}));
app.get('/api/pages', requireFirebaseAuth, rateLimit('pages-list', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, q = cleanText(req.query.q, 60).toLowerCase(), mine = req.query.mine === '1';
  let snap;
  if (mine) snap = await db.collection('pages').where('ownerId', '==', uid).limit(10).get();
  else if (q) snap = await db.collection('pages').where('nameLower', '>=', q).where('nameLower', '<=', q + '').limit(20).get();
  else snap = await db.collection('pages').orderBy('followerCount', 'desc').limit(20).get();
  res.json({ pages: snap.docs.filter((d) => mine || !d.data().hidden).map((d) => pageOut(d.id, d.data())) });
}));
app.get('/api/pages/:id', requireFirebaseAuth, rateLimit('page-get', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { p } = await loadPage(req.params.id), id = req.params.id;
  if (p.hidden && p.ownerId !== uid) throw fail(404, 'Page not found');
  const [f, ps] = await Promise.all([
    db.collection('pageFollows').doc(pairId(uid, id)).get(),
    db.collection('posts').where('pageId', '==', id).orderBy('createdAt', 'desc').limit(15).get()
  ]);
  res.json({ page: pageOut(id, p), isOwner: p.ownerId === uid, following: f.exists, posts: ps.docs.map(postOut).filter((x) => !x.hidden) });
}));
app.post('/api/pages/:id/follow', requireFirebaseAuth, rateLimit('page-follow', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id; await loadPage(id);
  const ref = db.collection('pageFollows').doc(pairId(uid, id)), s = await ref.get(), follow = !!(req.body || {}).follow;
  if (follow && !s.exists) { await ref.set({ uid, pageId: id, createdAt: FieldValue.serverTimestamp() }); bump('pages/' + id, 'followerCount', 1); }
  else if (!follow && s.exists) { await ref.delete(); bump('pages/' + id, 'followerCount', -1); }
  res.json({ ok: true });
}));
app.post('/api/pages/:id/posts', requireFirebaseAuth, rateLimit('page-post', 20, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const uid = req.firebaseUser.uid, id = req.params.id, { p } = await loadPage(id), b = req.body || {};
  if (p.ownerId !== uid) throw fail(403, 'Only the page owner can post');
  const text = cleanText(b.text, 2000), type = ['text', 'image', 'video', 'reel'].includes(b.type) ? (b.type === 'video' ? 'reel' : b.type) : 'text', mediaUrl = typeof b.mediaUrl === 'string' ? b.mediaUrl : '';
  if (type !== 'text' && !okMedia(mediaUrl)) throw fail(400, 'Invalid media');
  if (!text && !mediaUrl) throw fail(400, 'Write something or add media');
  if (hasBlocked(text)) throw fail(400, 'Your post contains words that are not allowed');
  spamCheck(uid, text);
  const ref = db.collection('posts').doc();
  await ref.set({ authorId: uid, pageId: id, author: { name: p.name, pic: p.pic || '', isBusiness: true, vipUntil: 0 }, text, tags: extractTags(text), type,
    mediaUrl: type === 'text' ? '' : mediaUrl, likeCount: 0, commentCount: 0, reportCount: 0, hidden: false, createdAt: FieldValue.serverTimestamp() });
  bump('pages/' + id, 'postCount', 1);
  res.json({ id: ref.id });
}));
app.post('/api/pages/:id/edit', requireFirebaseAuth, rateLimit('page-edit', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, { ref, p } = await loadPage(req.params.id), b = req.body || {}, upd = {};
  if (p.ownerId !== uid) throw fail(403, 'Only the page owner can edit');
  if (b.about !== undefined) { upd.about = cleanText(b.about, 300); if (hasBlocked(upd.about)) throw fail(400, 'Text contains words that are not allowed'); }
  if (b.pic !== undefined) { if (b.pic && !okMedia(b.pic)) throw fail(400, 'Invalid photo'); upd.pic = b.pic || ''; }
  if (Object.keys(upd).length) await ref.update(upd);
  res.json({ ok: true });
}));
app.delete('/api/pages/:id', requireFirebaseAuth, rateLimit('page-del', 10, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id, { ref, p } = await loadPage(id);
  if (p.ownerId !== uid && !(await isAdmin(uid))) throw fail(403, 'Not your page');
  const media = p.pic ? [p.pic] : [];
  const ps = await db.collection('posts').where('pageId', '==', id).limit(400).get();
  ps.docs.forEach((d) => { if (d.data().mediaUrl) media.push(d.data().mediaUrl); });
  await Promise.all(ps.docs.map((d) => db.recursiveDelete(d.ref)));
  const fs = await db.collection('pageFollows').where('pageId', '==', id).limit(500).get();
  const bt = db.batch(); fs.docs.forEach((d) => bt.delete(d.ref)); bt.delete(ref); await bt.commit();
  deleteCloudinaryUrls(media).catch(() => {});
  res.json({ ok: true });
}));

// ---------- events ----------
const eventOut = (id, e, mine) => ({ id, ownerId: e.ownerId, owner: e.owner || {}, title: e.title, description: e.description || '', startsAt: e.startsAt, location: e.location || '',
  goingCount: e.goingCount || 0, interestedCount: e.interestedCount || 0, myStatus: mine || '' });
async function withRsvps(uid, docs) {
  const snaps = docs.length ? await db.getAll(...docs.map((d) => db.collection('rsvps').doc(pairId(d.id, uid)))) : [];
  return docs.map((d, i) => eventOut(d.id, d.data(), snaps[i].exists ? snaps[i].data().status : ''));
}
app.post('/api/events', requireFirebaseAuth, rateLimit('event-new', 10, 24 * 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const uid = req.firebaseUser.uid, b = req.body || {};
  const title = cleanText(b.title, 100), description = cleanText(b.description, 1000), location = cleanText(b.location, 120), startsAt = Number(b.startsAt);
  if (title.length < 3) throw fail(400, 'Event title must be at least 3 characters');
  if (!Number.isFinite(startsAt) || startsAt < Date.now() - 3600000 || startsAt > Date.now() + 2 * 365 * DAY_MS) throw fail(400, 'Choose a date within the next two years');
  if (hasBlocked(title + ' ' + description + ' ' + location)) throw fail(400, 'Your event contains words that are not allowed');
  const me = await profileOf(uid);
  const ref = await db.collection('events').add({ ownerId: uid, owner: await authorOf(uid), title, description, location, startsAt, country: me.country || '',
    goingCount: 0, interestedCount: 0, reportCount: 0, hidden: false, createdAt: FieldValue.serverTimestamp() });
  track('events_created');
  res.json({ id: ref.id });
}));
app.get('/api/events', requireFirebaseAuth, rateLimit('events-list', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, tab = req.query.tab;
  let docs;
  if (tab === 'mine') docs = (await db.collection('events').where('ownerId', '==', uid).limit(30).get()).docs;
  else if (tab === 'going') {
    const rs = await db.collection('rsvps').where('uid', '==', uid).limit(50).get();
    const snaps = rs.docs.length ? await db.getAll(...rs.docs.map((d) => db.collection('events').doc(d.data().eventId))) : [];
    docs = snaps.filter((s) => s.exists && s.data().startsAt > Date.now() - 3 * 3600000);
  } else docs = (await db.collection('events').where('startsAt', '>', Date.now() - 3 * 3600000).orderBy('startsAt', 'asc').limit(30).get()).docs;
  const blocked = await blockSet(uid);
  docs = docs.filter((d) => (!d.data().hidden || d.data().ownerId === uid) && !blocked.has(d.data().ownerId));
  const events = (await withRsvps(uid, docs)).sort((a, b) => a.startsAt - b.startsAt);
  res.json({ events });
}));
app.post('/api/events/:id/rsvp', requireFirebaseAuth, rateLimit('rsvp', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id;
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const es = await db.collection('events').doc(id).get();
  if (!es.exists || es.data().hidden) throw fail(404, 'Event not found');
  const status = ['going', 'interested'].includes((req.body || {}).status) ? req.body.status : null;
  const ref = db.collection('rsvps').doc(pairId(id, uid)), old = await ref.get(), prev = old.exists ? old.data().status : null;
  if (prev === status) return res.json({ ok: true });
  const field = (s) => (s === 'going' ? 'goingCount' : 'interestedCount');
  if (prev) bump('events/' + id, field(prev), -1);
  if (status) { await ref.set({ eventId: id, uid, status, createdAt: FieldValue.serverTimestamp() }); bump('events/' + id, field(status), 1); }
  else await ref.delete();
  res.json({ ok: true });
}));
app.delete('/api/events/:id', requireFirebaseAuth, rateLimit('event-del', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id;
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('events').doc(id), s = await ref.get();
  if (!s.exists) return res.json({ ok: true });
  if (s.data().ownerId !== uid && !(await isAdmin(uid))) throw fail(403, 'Not your event');
  const rs = await db.collection('rsvps').where('eventId', '==', id).limit(500).get();
  const bt = db.batch(); rs.docs.forEach((d) => bt.delete(d.ref)); bt.delete(ref); await bt.commit();
  res.json({ ok: true });
}));

// ---------- marketplace ----------
const keywordsOf = (t) => [...new Set(String(t || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))].slice(0, 10);
const listingOut = (id, l) => ({ id, sellerId: l.sellerId, seller: l.seller || {}, title: l.title, description: l.description || '', price: l.price, currency: l.currency,
  category: l.category, city: l.city || '', country: l.country || '', mediaUrls: l.mediaUrls || [], status: l.status, createdAt: toMs(l.createdAt) });
app.post('/api/listings', requireFirebaseAuth, rateLimit('listing-new', 10, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  await needGoodStanding(req);
  const uid = req.firebaseUser.uid, b = req.body || {};
  const title = cleanText(b.title, 100), description = cleanText(b.description, 1000), price = Number(b.price);
  const category = MARKET_CATEGORIES.includes(b.category) ? b.category : 'Other';
  if (title.length < 3) throw fail(400, 'Title must be at least 3 characters');
  if (!Number.isFinite(price) || price < 0 || price > 1e9) throw fail(400, 'Enter a valid price');
  const urls = Array.isArray(b.mediaUrls) ? b.mediaUrls.slice(0, 4) : [];
  if (!urls.length || !urls.every(okMedia)) throw fail(400, 'Add 1 to 4 photos');
  if (hasBlocked(title + ' ' + description)) throw fail(400, 'Your listing contains words that are not allowed');
  const me = await profileOf(uid);
  const currency = CURRENCY_SET.has(b.currency) ? b.currency : (me.currency || 'KES');
  const ref = await db.collection('listings').add({ sellerId: uid, seller: await authorOf(uid), title, description, keywords: keywordsOf(title), price: Math.round(price * 100) / 100, currency,
    category, city: me.city || '', country: me.country || '', mediaUrls: urls, status: 'active', reportCount: 0, hidden: false, createdAt: FieldValue.serverTimestamp() });
  track('listings');
  res.json({ id: ref.id });
}));
app.get('/api/listings', requireFirebaseAuth, rateLimit('listings-list', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, qs = req.query;
  if (qs.mine === '1') {
    const s = await db.collection('listings').where('sellerId', '==', uid).limit(50).get();
    return res.json({ listings: s.docs.map((d) => listingOut(d.id, d.data())).sort((a, b) => b.createdAt - a.createdAt), next: null });
  }
  const before = Number(qs.before) || Date.now() + 1000, word = keywordsOf(cleanText(qs.q, 60))[0], cat = MARKET_CATEGORIES.includes(qs.category) ? qs.category : '';
  let q = db.collection('listings').where('status', '==', 'active');
  if (word) q = q.where('keywords', 'array-contains', word);
  else if (cat) q = q.where('category', '==', cat);
  else if (qs.scope === 'mine') { const me = await profileOf(uid); if (me.country) q = q.where('country', '==', me.country); }
  const snap = await q.where('createdAt', '<', tsOf(before)).orderBy('createdAt', 'desc').limit(20).get();
  const blocked = await blockSet(uid);
  const listings = snap.docs.filter((d) => !d.data().hidden && !blocked.has(d.data().sellerId)).map((d) => listingOut(d.id, d.data()));
  res.json({ listings, next: snap.docs.length === 20 ? toMs(snap.docs[snap.docs.length - 1].data().createdAt) : null });
}));
app.get('/api/listings/:id', requireFirebaseAuth, rateLimit('listing-get', 120, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id;
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const s = await db.collection('listings').doc(id).get();
  if (!s.exists || (s.data().hidden && s.data().sellerId !== uid) || await blockedEither(uid, s.data().sellerId)) throw fail(404, 'Listing not found');
  res.json({ listing: listingOut(id, s.data()), mine: s.data().sellerId === uid });
}));
app.post('/api/listings/:id/edit', requireFirebaseAuth, rateLimit('listing-edit', 30, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id, b = req.body || {};
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('listings').doc(id), snap = await ref.get();
  if (!snap.exists) throw fail(404, 'Listing not found');
  if (snap.data().sellerId !== uid) throw fail(403, 'You can only edit your own listing');
  const title = cleanText(b.title, 100), description = cleanText(b.description, 1000), price = Number(b.price);
  if (title.length < 3) throw fail(400, 'Title must be at least 3 characters');
  if (!Number.isFinite(price) || price < 0 || price > 1e9) throw fail(400, 'Enter a valid price');
  const category = MARKET_CATEGORIES.includes(b.category) ? b.category : 'Other';
  if (hasBlocked(title + ' ' + description)) throw fail(400, 'Your listing contains words that are not allowed');
  await ref.update({ title, description, price: Math.round(price * 100) / 100, category, keywords: keywordsOf(title), editedAt: FieldValue.serverTimestamp() });
  res.json({ ok: true });
}));

app.post('/api/listings/:id/sold', requireFirebaseAuth, rateLimit('listing-mod', 60, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id;
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('listings').doc(id), s = await ref.get();
  if (!s.exists) throw fail(404, 'Listing not found');
  if (s.data().sellerId !== uid) throw fail(403, 'Not your listing');
  await ref.update({ status: (req.body || {}).sold === false ? 'active' : 'sold' });
  res.json({ ok: true });
}));
app.delete('/api/listings/:id', requireFirebaseAuth, rateLimit('listing-mod', 60, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, id = req.params.id;
  if (!ID_RE.test(id)) throw fail(400, 'Bad id');
  const ref = db.collection('listings').doc(id), s = await ref.get();
  if (!s.exists) return res.json({ ok: true });
  if (s.data().sellerId !== uid && !(await isAdmin(uid))) throw fail(403, 'Not your listing');
  await ref.delete(); deleteCloudinaryUrls(s.data().mediaUrls || []).catch(() => {});
  res.json({ ok: true });
}));

// ---------- creator dashboard ----------
function creatorStats(posts, tzOffsetMin, now) {
  const off = Number.isFinite(tzOffsetMin) ? tzOffsetMin : 0, eng = (p) => (p.likeCount || 0) + 3 * (p.commentCount || 0);
  const recent = posts.filter((p) => p.createdAt >= now - 30 * DAY_MS), byType = {}, hours = {};
  posts.forEach((p) => {
    byType[p.type] = (byType[p.type] || 0) + 1;
    const h = new Date(p.createdAt - off * 60000).getUTCHours(); (hours[h] = hours[h] || []).push(eng(p));
  });
  let best = null;
  if (posts.length >= 5) Object.entries(hours).forEach(([h, a]) => { const avg = a.reduce((x, y) => x + y, 0) / a.length; if (!best || avg > best.avg) best = { hour: Number(h), avg: Math.round(avg * 10) / 10, posts: a.length }; });
  const sum = (arr, f) => arr.reduce((t, p) => t + (p[f] || 0), 0);
  return {
    totals: { posts: posts.length, likes: sum(posts, 'likeCount'), comments: sum(posts, 'commentCount') },
    last30: { posts: recent.length, likes: sum(recent, 'likeCount'), comments: sum(recent, 'commentCount') },
    avgLikes: posts.length ? Math.round(sum(posts, 'likeCount') / posts.length * 10) / 10 : 0,
    byType, bestHour: best,
    top: [...posts].sort((a, b) => eng(b) - eng(a)).slice(0, 5).map((p) => ({ id: p.id, text: String(p.text || '').slice(0, 80), type: p.type, likes: p.likeCount || 0, comments: p.commentCount || 0 }))
  };
}
app.get('/api/creator', requireFirebaseAuth, rateLimit('creator', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid;
  const [ps, me, pg] = await Promise.all([
    db.collection('posts').where('authorId', '==', uid).orderBy('createdAt', 'desc').limit(200).get(),
    profileOf(uid), db.collection('pages').where('ownerId', '==', uid).limit(10).get()
  ]);
  const posts = ps.docs.map(postOut).filter(postVisible);
  res.json({ ...creatorStats(posts, parseInt(req.query.tz, 10), Date.now()), followers: me.followerCount || 0, following: me.followingCount || 0,
    pages: pg.docs.map((d) => ({ id: d.id, name: d.data().name, followers: d.data().followerCount || 0 })), sampled: ps.size === 200,
    note: 'Views are not tracked yet, so numbers show likes and comments.' });
}));

// ---------- recommendations ----------
const candCache = { t: 0, posts: [] };
const ctxCache = new Map();
const rankCache = new Map();
async function getCandidates() {
  if (Date.now() - candCache.t < 60000 && candCache.posts.length) return candCache.posts;
  const s = await db.collection('posts').where('hidden', '==', false).orderBy('createdAt', 'desc').limit(300).get();
  candCache.posts = s.docs.map(postOut); candCache.t = Date.now();
  return candCache.posts;
}
async function userCtx(uid) {
  const c = ctxCache.get(uid);
  if (c && Date.now() - c.t < 300000) return c.v;
  const [fs, pf, it, blocked] = await Promise.all([
    db.collection('users').doc(uid).collection('following').limit(300).get(),
    db.collection('pageFollows').where('uid', '==', uid).limit(200).get(),
    db.collection('interests').doc(uid).get(), blockSet(uid)
  ]);
  const d = it.exists ? it.data() : {};
  const v = { following: new Set(fs.docs.map((x) => x.id)), pages: new Set(pf.docs.map((x) => x.data().pageId)), tags: d.tags || {}, authors: d.authors || {}, blocked };
  ctxCache.set(uid, { t: Date.now(), v }); if (ctxCache.size > 5000) ctxCache.delete(ctxCache.keys().next().value);
  return v;
}
// Popularity (dampened) + who you follow + what you liked before, divided by age so fresh posts win.
function scorePost(p, ctx, now) {
  const ageH = Math.max(0, (now - p.createdAt) / 3600000);
  let s = Math.log2(2 + (p.likeCount || 0) + 3 * (p.commentCount || 0)) * 2;
  if (ctx.following.has(p.authorId)) s += 4;
  if (p.pageId && ctx.pages.has(p.pageId)) s += 4;
  s += Math.min(6, (ctx.authors[p.authorId] || 0) * 1.5);
  s += Math.min(6, (p.tags || []).reduce((t, x) => t + (ctx.tags[x] || 0), 0) * 1.2);
  if (p.type === 'reel' || p.type === 'video') s += 0.5;
  return s / Math.pow(ageH + 2, 0.8);
}
function diversify(sorted) { // never show the same author three times in a row
  const out = [], later = [];
  for (const p of sorted) {
    const n = out.length;
    if (n >= 2 && out[n - 1].authorId === p.authorId && out[n - 2].authorId === p.authorId) later.push(p); else out.push(p);
  }
  return out.concat(later);
}
async function recordInterest(uid, post) {
  const tags = {}; (post.tags || []).slice(0, 5).forEach((t) => { tags[t] = FieldValue.increment(1); });
  await db.collection('interests').doc(uid).set({ tags, authors: { [post.authorId]: FieldValue.increment(1) } }, { merge: true });
}
app.get('/api/feed/foryou', requireFirebaseAuth, rateLimit('foryou', 90, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, page = Math.max(0, Math.min(9, parseInt(req.query.page, 10) || 0));
  let r = rankCache.get(uid);
  const age = r ? Date.now() - r.t : Infinity;
  if (!r || (page === 0 && age > 30000) || age > 300000) {
    const [cands, ctx] = await Promise.all([getCandidates(), userCtx(uid)]), now = Date.now();
    const scored = (await dropPrivate(cands, uid, ctx.following)).filter((p) => p.authorId !== uid && !ctx.blocked.has(p.authorId)).map((p) => ({ p, s: scorePost(p, ctx, now) })).sort((a, b) => b.s - a.s);
    r = { t: now, ranked: diversify(scored.map((x) => x.p)).slice(0, 150) };
    rankCache.set(uid, r); if (rankCache.size > 3000) rankCache.delete(rankCache.keys().next().value);
  }
  const posts = r.ranked.slice(page * 15, page * 15 + 15);
  res.json({ posts, next: (page + 1) * 15 < r.ranked.length && page < 9 ? page + 1 : null });
}));
app.get('/api/recommend/people', requireFirebaseAuth, rateLimit('rec-people', 30, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, [me, ctx] = await Promise.all([profileOf(uid), userCtx(uid)]);
  const seen = new Set(), out = [];
  const take = (docs) => docs.forEach((d) => {
    const p = d.data();
    if (d.id === uid || seen.has(d.id) || ctx.following.has(d.id) || ctx.blocked.has(d.id) || p.banned) return;
    seen.add(d.id); out.push({ uid: d.id, name: p.name, pic: p.pic || '', city: p.city || '', isBusiness: !!p.isBusiness, vipUntil: p.vipUntil || 0, followerCount: p.followerCount || 0 });
  });
  if (me.country) take((await db.collection('profiles').where('country', '==', me.country).orderBy('followerCount', 'desc').limit(40).get()).docs);
  if (out.length < 10) take((await db.collection('profiles').orderBy('followerCount', 'desc').limit(40).get()).docs);
  res.json({ people: out.slice(0, 10) });
}));

// ---------------------------------------------------------------
// 15b. LAUNCH READINESS (added): health + readiness, runtime config / kill-switch banner,
//      beta feedback, client error reports, data export. Nothing above this block was changed.
// ---------------------------------------------------------------
const APP_VERSION = String(process.env.APP_VERSION || process.env.RENDER_GIT_COMMIT || 'dev').slice(0, 40);

// Liveness: the process is up. Point Render's health check at /healthz.
app.get('/healthz', (req, res) => res.json({ ok: true }));

// Readiness: Firebase is initialised AND Firestore answers. Cached 15 s so probes cannot cost reads.
let readyCache = { t: 0, ok: false };
app.get('/readyz', wrap(async (req, res) => {
  const now = Date.now();
  if (now - readyCache.t > 15000) {
    let ok = false;
    if (firebaseReady && db) {
      try {
        await Promise.race([db.collection('config').doc('app').get(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]);
        ok = true;
      } catch (e) { ok = false; }
    }
    readyCache = { t: now, ok };
  }
  res.status(readyCache.ok ? 200 : 503).json({ ready: readyCache.ok, version: APP_VERSION });
}));

// Runtime config, editable WITHOUT a redeploy: Firestore document config/app
//   { maintenance: true|false, notice: "text shown to everyone", minVersion: "" }
// (or env MAINTENANCE_MODE=1 / APP_NOTICE). The app shows a banner; used for incidents and rollbacks.
let cfgCache = { t: 0, v: null };
async function appConfig() {
  if (cfgCache.v && Date.now() - cfgCache.t < 30000) return cfgCache.v;
  let d = {};
  if (firebaseReady && db) { try { const s = await db.collection('config').doc('app').get(); d = s.exists ? s.data() : {}; } catch (e) { if (cfgCache.v) return cfgCache.v; } }
  const v = {
    maintenance: d.maintenance === true || process.env.MAINTENANCE_MODE === '1',
    notice: cleanText(d.notice || process.env.APP_NOTICE || '', 300),
    minVersion: cleanText(d.minVersion || '', 20),
    version: APP_VERSION
  };
  cfgCache = { t: Date.now(), v };
  return v;
}
app.get('/api/config', wrap(async (req, res) => { res.json(await appConfig()); }));

// Beta feedback / bug reports from inside the app.
const FEEDBACK_KINDS = ['bug', 'idea', 'abuse', 'other'];
app.post('/api/feedback', requireFirebaseAuth, rateLimit('feedback', 10, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const b = req.body || {}, ctx = b.context && typeof b.context === 'object' ? b.context : {};
  const text = cleanText(b.text, 2000);
  if (text.length < 5) throw fail(400, 'Please describe the problem in a few words.');
  await db.collection('feedback').add({
    uid: req.firebaseUser.uid,
    kind: FEEDBACK_KINDS.includes(b.kind) ? b.kind : 'other',
    text,
    context: { page: cleanText(ctx.page, 40), ua: cleanText(ctx.ua, 200), screen: cleanText(ctx.screen, 20), lang: cleanText(ctx.lang, 10), appVersion: cleanText(ctx.appVersion, 40), online: ctx.online !== false },
    serverVersion: APP_VERSION,
    status: 'open',
    createdAt: FieldValue.serverTimestamp()
  });
  track('feedback');
  res.json({ ok: true });
}));

// Automatic crash reports from the app (a few per session). Add a Firestore TTL policy on clientErrors.expireAt.
app.post('/api/client-error', requireFirebaseAuth, rateLimit('client-error', 20, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const b = req.body || {};
  await db.collection('clientErrors').add({
    uid: req.firebaseUser.uid,
    message: cleanText(b.message, 300), source: cleanText(b.source, 200), stack: cleanText(b.stack, 1000),
    ua: cleanText(b.ua, 200), appVersion: cleanText(b.appVersion, 40),
    expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 30 * DAY_MS),
    createdAt: FieldValue.serverTimestamp()
  });
  res.json({ ok: true });
}));

app.get('/api/admin/feedback', requireFirebaseAuth, requireAdmin, rateLimit('adm-feedback', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const [f, e] = await Promise.all([
    db.collection('feedback').orderBy('createdAt', 'desc').limit(100).get(),
    db.collection('clientErrors').orderBy('createdAt', 'desc').limit(50).get()
  ]);
  const row = (d) => { const x = d.data(); return { ...x, id: d.id, createdAt: x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : 0, expireAt: undefined }; };
  res.json({ feedback: f.docs.map(row), errors: e.docs.map(row) });
}));
app.post('/api/admin/feedback/:id/resolve', requireFirebaseAuth, requireAdmin, wrap(async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw fail(400, 'Bad id');
  await db.collection('feedback').doc(req.params.id).set({ status: 'closed', closedAt: FieldValue.serverTimestamp() }, { merge: true });
  res.json({ ok: true });
}));

// "Download my data" (privacy law: access / portability). Own data only; passwords, hashes and tokens are never included.
app.get('/api/me/export', requireStrictAuth, rateLimit('export', 3, 24 * 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, ms = (v) => (v && v.toMillis ? v.toMillis() : v);
  const clean = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : v)));
  const [acct, prof, posts, comments, following, followers, blocks, saves, orders, fb] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('profiles').doc(uid).get(),
    db.collection('posts').where('authorId', '==', uid).limit(1000).get(),
    db.collectionGroup('comments').where('authorId', '==', uid).limit(1000).get(),
    db.collection('users').doc(uid).collection('following').limit(5000).get(),
    db.collection('users').doc(uid).collection('followers').limit(5000).get(),
    db.collection('blocks').where('blocker', '==', uid).limit(500).get(),
    db.collection('saves').where('uid', '==', uid).limit(1000).get(),
    db.collection('paymentOrders').where('uid', '==', uid).limit(200).get(),
    db.collection('feedback').where('uid', '==', uid).limit(100).get()
  ]);
  const a = acct.exists ? acct.data() : {};
  const out = {
    exportedAt: Date.now(), uid,
    account: { name: a.name, email: a.email, phone: a.phone, country: a.country, city: a.city, currency: a.currency, accountType: a.accountType, createdAt: ms(a.createdAt) },
    profile: prof.exists ? prof.data() : null,
    posts: posts.docs.map((d) => ({ id: d.id, ...d.data() })),
    comments: comments.docs.map((d) => ({ id: d.id, postId: d.ref.parent.parent ? d.ref.parent.parent.id : null, ...d.data() })),
    following: following.docs.map((d) => d.id),
    followers: followers.docs.map((d) => d.id),
    blocked: blocks.docs.map((d) => d.data().blocked),
    saved: saves.docs.map((d) => d.data()),
    payments: orders.docs.map((d) => { const o = d.data(); return { reference: d.id, product: o.productId, amount: o.amount, currency: o.currency, status: o.status, createdAt: ms(o.createdAt) }; }),
    feedback: fb.docs.map((d) => { const o = d.data(); return { kind: o.kind, text: o.text, createdAt: ms(o.createdAt) }; })
  };
  res.setHeader('Content-Disposition', 'attachment; filename="godriadmedia-my-data.json"');
  res.json(clean(out));
}));


// ---------------------------------------------------------------
// 15c. ANTI-ABUSE (added): server-side calls with limits, SMS phone verification.
// ---------------------------------------------------------------
// Calls are created ONLY here (Firestore rules refuse direct creation), so they can be limited and block-checked.
app.post('/api/calls', requireFirebaseAuth,
  rateLimit('call', 20, 10 * 60 * 1000, byUid),
  rateLimit('call-pair', 4, 10 * 60 * 1000, (req) => req.firebaseUser.uid + '>' + String((req.body || {}).to || '').slice(0, 128)),
  wrap(async (req, res) => {
    needVerified(req);
    const uid = req.firebaseUser.uid, b = req.body || {}, to = b.to;
    if (typeof to !== 'string' || !UID_RE.test(to) || to === uid) throw fail(400, 'Bad request');
    const [mine, theirs] = await Promise.all([profileOf(uid), db.collection('profiles').doc(to).get()]);
    if (!theirs.exists || theirs.data().banned) throw fail(404, 'User not found');
    if (await blockedEither(uid, to)) throw fail(403, 'You cannot call this user');
    const ref = await db.collection('calls').add({
      from: uid, fromName: cleanText(mine.name, 80) || 'Someone', to, status: 'ringing', ...(b.voice === true ? { kind: 'voice' } : {}),
      createdAt: FieldValue.serverTimestamp(), expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60 * 1000)
    });
    track('calls');
    res.json({ id: ref.id });
  }));

// SMS phone verification. Off until SMS_PROVIDER is set. Providers: africastalking | twilio.
//   Africa's Talking: AT_USERNAME, AT_API_KEY, optional AT_SENDER_ID      Twilio: TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM (or TWILIO_MESSAGING_SID)
// To make it compulsory for posting/commenting/groups/calls set REQUIRE_PHONE_VERIFIED=1 (existing users must verify once).
const SMS_ON = () => ['africastalking', 'twilio'].includes(process.env.SMS_PROVIDER || '');
async function sendSms(toDigits, text) {
  const prov = process.env.SMS_PROVIDER;
  if (prov === 'africastalking') {
    const user = process.env.AT_USERNAME || '', body = new URLSearchParams({ username: user, to: '+' + toDigits, message: text });
    if (process.env.AT_SENDER_ID) body.set('from', process.env.AT_SENDER_ID);
    const r = await fetch((user === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com') + '/version1/messaging', {
      method: 'POST', signal: AbortSignal.timeout(15000), body,
      headers: { apiKey: process.env.AT_API_KEY || '', Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    const j = await r.json().catch(() => ({})), rc = j && j.SMSMessageData && j.SMSMessageData.Recipients && j.SMSMessageData.Recipients[0];
    if (!r.ok || (rc && Number(rc.statusCode) >= 400)) throw new Error('SMS provider refused (' + (rc ? rc.status : r.status) + ')');
    return;
  }
  if (prov === 'twilio') {
    const sid = process.env.TWILIO_SID || '', body = new URLSearchParams({ To: '+' + toDigits, Body: text });
    if (process.env.TWILIO_MESSAGING_SID) body.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SID); else body.set('From', process.env.TWILIO_FROM || '');
    const r = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(sid) + '/Messages.json', {
      method: 'POST', signal: AbortSignal.timeout(15000), body,
      headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + (process.env.TWILIO_TOKEN || '')).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    if (!r.ok) throw new Error('SMS provider refused (' + r.status + ')');
    return;
  }
  throw fail(503, 'Phone verification is not switched on yet');
}
const maskPhone = (p) => { p = String(p || ''); return p.length > 6 ? '+' + p.slice(0, 3) + '••••' + p.slice(-3) : ''; };

app.get('/accounts/phone/status', requireFirebaseAuth, rateLimit('otp-status', 60, 10 * 60 * 1000, byUid), wrap(async (req, res) => {
  const s = await db.collection('users').doc(req.firebaseUser.uid).get(), d = s.exists ? s.data() : {};
  res.json({ verified: d.phoneVerified === true, enabled: SMS_ON() && !!ACCOUNT_SECRET, required: process.env.REQUIRE_PHONE_VERIFIED === '1', masked: maskPhone(d.phone) });
}));

app.post('/accounts/phone/send-code', requireFirebaseAuth, rateLimit('otp-send', 5, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  if (!SMS_ON() || !ACCOUNT_SECRET) throw fail(503, 'Phone verification is not switched on yet');
  const uid = req.firebaseUser.uid, us = await db.collection('users').doc(uid).get();
  if (!us.exists || !us.data().phone) throw fail(404, 'Account not found');
  if (us.data().phoneVerified === true) return res.json({ ok: true, already: true });
  const phone = us.data().phone, day = dayKey(), capRef = db.collection('otpDaily').doc(hmac('otpday', phone) + '_' + day);
  // Only the number saved on the account can be texted, max 5 texts per number per day (stops SMS bombing and cost abuse).
  const allowed = await db.runTransaction(async (tx) => {
    const c = await tx.get(capRef), n = c.exists ? c.data().n || 0 : 0;
    if (n >= 5) return false;
    tx.set(capRef, { n: n + 1, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 3 * DAY_MS) });
    return true;
  });
  if (!allowed) throw fail(429, 'Too many codes were sent to this number today. Try again tomorrow.');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.collection('phoneOtps').doc(uid).set({ codeHash: hmac('otp:' + uid, code), expiresAt: Date.now() + 10 * 60 * 1000, attempts: 0, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + DAY_MS) });
  try { await sendSms(phone, 'GodriadMedia code: ' + code + '. It expires in 10 minutes. Never share it.'); }
  catch (e) { console.error('[SMS ERROR]', e && e.message); await db.collection('phoneOtps').doc(uid).delete().catch(() => {}); throw fail(502, 'We could not send the text. Try again later.'); }
  track('otp_sent');
  res.json({ ok: true });
}));

app.post('/accounts/phone/verify-code', requireFirebaseAuth, rateLimit('otp-verify', 15, 60 * 60 * 1000, byUid), wrap(async (req, res) => {
  const uid = req.firebaseUser.uid, code = String((req.body || {}).code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) throw fail(400, 'Enter the 6-digit code.');
  const ref = db.collection('phoneOtps').doc(uid), snap = await ref.get(), d = snap.exists ? snap.data() : null;
  if (!d || d.expiresAt < Date.now()) throw fail(400, 'That code has expired. Ask for a new one.');
  if ((d.attempts || 0) >= 5) { await ref.delete().catch(() => {}); throw fail(429, 'Too many wrong tries. Ask for a new code.'); }
  if (!safeEqual(d.codeHash, hmac('otp:' + uid, code))) { await ref.update({ attempts: FieldValue.increment(1) }); throw fail(400, 'Wrong code.'); }
  const cur = await admin.auth().getUser(uid);
  await admin.auth().setCustomUserClaims(uid, { ...(cur.customClaims || {}), phoneVerified: true });
  await db.collection('users').doc(uid).set({ phoneVerified: true, phoneVerifiedAt: FieldValue.serverTimestamp() }, { merge: true });
  await ref.delete().catch(() => {});
  track('otp_verified');
  res.json({ ok: true, refreshToken: true });
}));

// ----- optional own PeerJS call broker (set PEER_SERVER=1 and `npm install peer`); replaces the free public broker -----
const server = require('http').createServer(app);
if (process.env.PEER_SERVER === '1') {
  try {
    const { ExpressPeerServer } = require('peer');
    app.use('/peerjs', ExpressPeerServer(server, { path: '/', proxied: true, allow_discovery: false }));
    console.log('[PEER] own call broker enabled at /peerjs');
  } catch (e) { console.error('[PEER] package missing: run npm install peer'); }
}

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  if (err && err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error('[UNHANDLED ERROR]', err && err.message);
  res.status(500).json({ error: 'Server error' });
});

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason && reason.message ? reason.message : reason);
});

// ---------------------------------------------------------------
// 16. START
// ---------------------------------------------------------------
// Tell the owner (in the Render logs) exactly what is missing instead of a vague error.
(function startupCheck() {
  const need = [
    ['FIREBASE_SERVICE_ACCOUNT', !!process.env.FIREBASE_SERVICE_ACCOUNT && firebaseReady],
    ['ACCOUNT_SECRET', !!ACCOUNT_SECRET],
    ['FIREBASE_WEB_API_KEY', !!FIREBASE_WEB_API_KEY],
    ['PAYSTACK_SECRET_KEY (' + (paystackMode || 'none') + ' mode)', paystackTestReady],
    ['CLOUDINARY_*', !!(process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET && process.env.CLOUDINARY_CLOUD_NAME)],
    ['YOUTUBE_API_KEY', !!YOUTUBE_API_KEY],
    ['REDIS_URL (optional, shared rate limits)', !!redis],
    ['PEER_SERVER=1 (optional, own call broker)', process.env.PEER_SERVER === '1'],
    ['PAYSTACK_CURRENCIES = ' + ENABLED_CURRENCIES.join(',') + ' (add USD only after Paystack enables it)', true],
    ['REQUIRE_EMAIL_VERIFIED=1 (optional)', process.env.REQUIRE_EMAIL_VERIFIED === '1'],
    ['PUSH_ENABLED=1 (needed for notifications on phones)', process.env.PUSH_ENABLED === '1'],
    ['TURN_URLS (+ TURN_USERNAME/TURN_CREDENTIAL or TURN_SECRET)', !!process.env.TURN_URLS],
    ['ADMIN_UIDS (or admins/{uid} docs)', ADMIN_UIDS.size > 0],
    ['OWNER_UID + OWNER_EMAIL (exclusive owner access)', !!OWNER_UID && OWNER_EMAIL === 'godfreyowinyi6@gmail.com'],
    ['APP_VERSION (optional, shown in /readyz)', !!process.env.APP_VERSION],
  ];
  need.forEach(([name, ok]) => console.log(`[CONFIG] ${ok ? 'OK     ' : 'MISSING'} ${name}`));
})();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('GodriadMedia server on ' + PORT));
