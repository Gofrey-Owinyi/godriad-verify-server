'use strict';
// GodriadMedia backend (Render) - v2
// Paystack TEST payments + webhook, entitlements, Safaricom callback,
// Cloudinary signing, push notifications (FCM via firebase-admin).
//
// Env vars (Render):
//   FIREBASE_SERVICE_ACCOUNT   full service-account JSON
//   PAYSTACK_TEST_SECRET_KEY   sk_test_...
//   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET
//   DARAJA_CALLBACK_SECRET     long random string, used inside the callback URL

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
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_TEST_SECRET_KEY || '';
const paystackTestReady = PAYSTACK_SECRET_KEY.startsWith('sk_test_');
const REF_RE = /^GM_[a-f0-9]{32}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

// Amounts are in the smallest unit (KES 200 = 20000). Only the server decides prices.
const PAYMENT_PRODUCTS = {
  vip_monthly: { name: 'VIP - 1 Month', amount: 20000, currency: 'KES', kind: 'vip', days: 30 },
  post_boost_week: { name: 'Post Boost - 7 Days', amount: 20000, currency: 'KES', kind: 'boost', days: 7 },
  sponsored_ad_week: { name: 'Sponsored Ad - 1 Week', amount: 50000, currency: 'KES', kind: 'ad', days: 7 }
};

const ALLOWED_ORIGINS = ['https://godriadmedia.vercel.app'];

// ---------------------------------------------------------------
// 3. SECURITY HEADERS + CORS
// ---------------------------------------------------------------
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  // Private API responses must never be stored by browsers, proxies or CDNs.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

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

function rateLimit(name, max, windowMs, keyFn) {
  return (req, res, next) => {
    const r = hit(name + ':' + (keyFn ? keyFn(req) : req.ip), max, windowMs);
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

const ipLimiter = rateLimit('ip', 120, 60 * 1000);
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
  if (!paystackTestReady) throw new Error('Paystack test key is not configured');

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

  const result = await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(orderRef);
    if (!freshSnap.exists) throw new Error('Order disappeared');
    const fresh = freshSnap.data();

    if (fresh.status === 'paid') {
      return { alreadyProcessed: true, productId: fresh.productId };
    }

    // ---- all reads first ----
    let targetRef = null;
    let targetSnap = null;
    if (product.kind === 'vip') {
      targetRef = db.collection('entitlements').doc(fresh.uid);
      targetSnap = await tx.get(targetRef);
    } else if (product.kind === 'boost') {
      targetRef = db.collection('boosts').doc(String(fresh.postId));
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
      mode: 'test',
      status: 'verified',
      providerTransactionId: payment.id || null,
      verifiedAt: FieldValue.serverTimestamp()
    });

    if (product.kind === 'vip') {
      const current = targetSnap.exists ? Number(targetSnap.data().vipUntil) || 0 : 0;
      tx.set(
        targetRef,
        { vipUntil: Math.max(current, now) + addMs, updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
    } else if (product.kind === 'boost') {
      const current = targetSnap.exists ? Number(targetSnap.data().until) || 0 : 0;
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
      req.firebaseUser = await admin.auth().verifyIdToken(match[1], checkRevoked);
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
      if (!paystackTestReady) return res.status(503).json({ error: 'Paystack test key is not configured' });
      if (!db) return res.status(503).json({ error: 'Payment database unavailable' });

      const uid = req.firebaseUser.uid;
      const { productId, customerEmail } = req.body || {};
      const product = Object.prototype.hasOwnProperty.call(PAYMENT_PRODUCTS, productId)
        ? PAYMENT_PRODUCTS[productId]
        : null;

      if (!product) return res.status(400).json({ error: 'Invalid product' });
      if (!isValidEmail(customerEmail)) {
        return res.status(400).json({ error: 'A valid email address is required' });
      }

      // Product-specific details, validated BEFORE any money is requested.
      const extra = {};
      if (product.kind === 'boost') {
        const postId = cleanText(req.body.postId, 128);
        if (!postId) return res.status(400).json({ error: 'postId is required to boost a post' });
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
        amount: product.amount,
        currency: product.currency,
        customerEmail,
        ...extra,
        status: 'initializing',
        createdAt: FieldValue.serverTimestamp()
      });

      try {
        const payment = await paystackRequest('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          body: JSON.stringify({
            email: customerEmail,
            amount: product.amount,
            currency: product.currency,
            reference,
            metadata: { uid, productId, reference }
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
          mode: 'test',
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
    if (!paystackTestReady) return res.status(503).json({ paid: false, error: 'Paystack test key is not configured' });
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
      mode: 'test'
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
// 12. SAFARICOM (DARAJA) CALLBACK - still INCOMPLETE, now at least safe
// ---------------------------------------------------------------
// Set the callback URL in Daraja to:
//   https://<your-render-app>/daraja-callback/<DARAJA_CALLBACK_SECRET>
// Daraja callbacks are not signed, so the secret path keeps strangers out.
// STILL MISSING: the STK-push initiation endpoint, amount check, bundle fulfilment.
const CHECKOUT_RE = /^[A-Za-z0-9_-]{8,100}$/;

app.post('/daraja-callback/:secret', async (req, res) => {
  try {
    const secret = process.env.DARAJA_CALLBACK_SECRET || '';
    if (!secret || !db) return res.status(503).json({ ResultCode: 1, ResultDesc: 'Unavailable' });
    if (!safeEqual(req.params.secret, secret)) return res.status(401).json({ ResultCode: 1, ResultDesc: 'Rejected' });

    const stk = req.body && req.body.Body && req.body.Body.stkCallback;
    if (!stk || typeof stk.CheckoutRequestID !== 'string' || !CHECKOUT_RE.test(stk.CheckoutRequestID)) {
      return res.status(400).json({ ResultCode: 1, ResultDesc: 'Bad request' });
    }

    const items = (stk.CallbackMetadata && stk.CallbackMetadata.Item) || [];
    const pick = (name) => {
      const it = items.find((x) => x && x.Name === name);
      return it && it.Value !== undefined ? it.Value : null;
    };

    await db.collection('bundleCallbacks').doc(stk.CheckoutRequestID).set({
      checkoutRequestId: stk.CheckoutRequestID,
      resultCode: Number(stk.ResultCode),
      amount: pick('Amount'),
      receipt: pick('MpesaReceiptNumber'),
      receivedAt: FieldValue.serverTimestamp()
    });

    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (error) {
    console.error('[DARAJA CALLBACK ERROR]', error.message);
    return res.status(500).json({ ResultCode: 1, ResultDesc: 'Error' });
  }
});

app.post(
  '/verify-bundle',
  requireFirebaseAuth,
  rateLimit('bundle', 60, 10 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      if (!db) return res.status(503).json({ delivered: false });
      const { checkoutRequestId } = req.body || {};
      if (typeof checkoutRequestId !== 'string' || !CHECKOUT_RE.test(checkoutRequestId)) {
        return res.status(400).json({ delivered: false });
      }

      const snap = await db.collection('bundleCallbacks').doc(checkoutRequestId).get();
      const paid = snap.exists && Number(snap.data().resultCode) === 0;

      // "delivered" stays false until real bundle fulfilment exists.
      return res.json({ paid, verified: paid, delivered: false });
    } catch (error) {
      console.error('[BUNDLE VERIFY ERROR]', error.message);
      return res.status(500).json({ delivered: false });
    }
  }
);

// ---------------------------------------------------------------
// 13. CLOUDINARY SIGNING
// ---------------------------------------------------------------
const GM_PRESET_FOLDERS = {
  godriad_profile: 'godriadmedia/profile-photos',
  godriad_post: 'godriadmedia/post-images',
  godriad_reel: 'godriadmedia/videos',
  godriad_story: 'godriadmedia/stories'
};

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
      const toSign = `folder=${folder}&timestamp=${timestamp}&upload_preset=${preset}`;
      const signature = crypto.createHash('sha1').update(toSign + CLOUDINARY_API_SECRET).digest('hex');

      return res.json({ timestamp, signature, api_key: CLOUDINARY_API_KEY, folder, cloud_name: CLOUDINARY_CLOUD_NAME });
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
const PUSH_TEXT = {
  message: 'You have a new message',
  call: 'Incoming call',
  like: 'Someone liked your post',
  comment: 'Someone commented on your post',
  follow: 'You have a new follower'
};
const UID_RE = /^[A-Za-z0-9]{6,128}$/;

app.post(
  '/push/register',
  requireFirebaseAuth,
  rateLimit('push-reg', 20, 60 * 60 * 1000, byUid),
  async (req, res) => {
    try {
      const token = req.body && req.body.fcmToken;
      if (typeof token !== 'string' || token.length < 20 || token.length > 4096) {
        return res.status(400).json({ ok: false, error: 'Invalid token' });
      }
      // Keyed by the VERIFIED uid, so nobody can register a token for someone else.
      await db.collection('pushTokens').doc(req.firebaseUser.uid).set({
        token,
        updatedAt: FieldValue.serverTimestamp()
      });
      return res.json({ ok: true });
    } catch (error) {
      console.error('[PUSH REGISTER ERROR]', error.message);
      return res.status(500).json({ ok: false });
    }
  }
);

app.post(
  '/push/send',
  requireFirebaseAuth,
  rateLimit('push-send', 60, 60 * 1000, byUid),
  async (req, res) => {
    try {
      const { toUid, type } = req.body || {};
      const fromUid = req.firebaseUser.uid;

      if (typeof toUid !== 'string' || !UID_RE.test(toUid) || !Object.prototype.hasOwnProperty.call(PUSH_TEXT, type)) {
        return res.status(400).json({ ok: false, error: 'Invalid request' });
      }

      // Same answer in every case below, so this cannot be used to probe accounts.
      const quiet = () => res.json({ ok: true });
      if (toUid === fromUid) return quiet();

      // Per-recipient limit stops one user flooding another.
      if (hit('push-pair:' + fromUid + '>' + toUid, 10, 60 * 1000).limited) {
        return res.status(429).json({ ok: false, error: 'Too many requests' });
      }

      // A blocked sender is silently ignored. Document id: blocks/{blockerUid}_{blockedUid}
      const blocked = await db.collection('blocks').doc(`${toUid}_${fromUid}`).get();
      if (blocked.exists) return quiet();

      const tokenSnap = await db.collection('pushTokens').doc(toUid).get();
      if (!tokenSnap.exists) return quiet();

      try {
        await admin.messaging().send({
          token: tokenSnap.data().token,
          notification: { title: 'GodriadMedia', body: PUSH_TEXT[type] },
          data: { type, url: 'https://godriadmedia.vercel.app/' },
          android: {
            priority: 'high',
            notification: { channelId: type === 'call' ? 'godriad_calls' : 'godriad_messages' }
          }
        });
      } catch (error) {
        if (error && error.code === 'messaging/registration-token-not-registered') {
          await db.collection('pushTokens').doc(toUid).delete().catch(() => {});
        } else {
          console.error('[FCM ERROR]', error && error.code);
        }
      }
      return quiet();
    } catch (error) {
      console.error('[PUSH SEND ERROR]', error.message);
      return res.status(500).json({ ok: false });
    }
  }
);

// ---------------------------------------------------------------
// 14b. ACCOUNTS: register (phone/country rules + account limits),
//      new-phone transfer with a 3-minute single-use code, switching.
// ---------------------------------------------------------------
// Extra env vars:
//   ACCOUNT_SECRET        long random string (hashes phones and codes)
//   FIREBASE_WEB_API_KEY  your Firebase web apiKey (used to check a password on switch)
//   RESEND_API_KEY + MAIL_FROM            -> codes by email   (https://resend.com)
//   AT_API_KEY + AT_USERNAME [+ AT_SENDER] -> codes by SMS     (Africa's Talking)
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
const nameSlug = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const RESERVED_SLUGS = new Set(['godfrey_owinyi', 'admin', 'administrator', 'godriadmedia', 'godriad_media',
  'godriad', 'support', 'moderator', 'official', 'godriad_tv']);
const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase(); // only this email may use reserved names

// ----- register -----
app.post(
  '/accounts/register',
  rateLimit('register', 5, 60 * 60 * 1000),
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

      if (!NAME_RE.test(name) || name.split(/\s+/).length < 2) {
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
      if (slug.length < 3) {
        return res.status(400).json({ error: 'Use letters A-Z and numbers in your name so people can find you.' });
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
          name, bio: '', pic: '', country, city,
          isPrivate, isBusiness,
          updatedAt: FieldValue.serverTimestamp()
        });
      });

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

// ----- code delivery (goes ONLY to the contact stored on the account) -----
const mailReady = !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const smsReady = !!(process.env.AT_API_KEY && process.env.AT_USERNAME);
const transferReady = mailReady || smsReady;

async function deliverCode(email, phoneDigits, code) {
  const text = `Your GodriadMedia code is ${code}. It expires in 3 minutes. Never share it with anyone.`;
  let sent = false;

  if (mailReady) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.MAIL_FROM, to: [email], subject: 'Your GodriadMedia code', text })
      });
      sent = sent || r.ok;
    } catch (e) { console.error('[MAIL ERROR]', e && e.name); }
  }

  if (smsReady && phoneDigits) {
    try {
      const form = new URLSearchParams({
        username: process.env.AT_USERNAME, to: '+' + phoneDigits, message: text
      });
      if (process.env.AT_SENDER) form.set('from', process.env.AT_SENDER);
      const r = await fetch('https://api.africastalking.com/version1/messaging', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          apiKey: process.env.AT_API_KEY,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      });
      sent = sent || r.ok;
    } catch (e) { console.error('[SMS ERROR]', e && e.name); }
  }
  return sent;
}

// ----- new-phone transfer: step 1, ask for a code -----
app.post(
  '/transfer/request',
  rateLimit('transfer-req', 10, 60 * 60 * 1000),
  async (req, res) => {
    try {
      if (!firebaseReady || !ACCOUNT_SECRET) return res.status(503).json({ error: 'Unavailable' });
      if (!transferReady) return res.status(503).json({ error: 'Account transfer is not available yet.' });

      const b = req.body || {};
      const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
      const country = typeof b.country === 'string' ? b.country.toUpperCase() : '';
      const name = cleanText(b.name, 80).toLowerCase();
      const phone = normalizePhone(b.phone, country);

      // Same reply whatever happens, so this cannot be used to find accounts.
      const same = () => res.json({ ok: true, message: 'If the details match, a code was sent to the contact registered on the account. It expires in 3 minutes.' });

      if (!isValidEmail(email) || !phone || !name) return same();

      let record;
      try { record = await admin.auth().getUserByEmail(email); } catch (e) { return same(); }

      const uSnap = await db.collection('users').doc(record.uid).get();
      if (!uSnap.exists) return same();
      const u = uSnap.data();

      const matches =
        String(u.name || '').toLowerCase() === name &&
        safeEqual(u.phoneHash || '', hmac('phone', phone));
      if (!matches) return same();

      const codeRef = db.collection('transferCodes').doc(record.uid);
      const prev = await codeRef.get();
      if (prev.exists && Date.now() - Number(prev.data().createdAtMs || 0) < 60 * 1000) return same(); // 1 code per minute

      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await codeRef.set({
        hash: hmac('code', record.uid + ':' + code),
        expiresAtMs: Date.now() + CODE_TTL_MS,
        createdAtMs: Date.now(),
        attempts: 0,
        used: false
      });

      // Sent to the contact stored on the account, NEVER to anything typed by the requester.
      await deliverCode(u.email, u.phone, code);
      return same();
    } catch (error) {
      console.error('[TRANSFER REQUEST ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to start transfer' });
    }
  }
);

// ----- new-phone transfer: step 2, verify the code, return a sign-in token -----
app.post(
  '/transfer/verify',
  rateLimit('transfer-verify', 20, 60 * 60 * 1000),
  async (req, res) => {
    try {
      if (!firebaseReady || !ACCOUNT_SECRET) return res.status(503).json({ error: 'Unavailable' });

      const email = typeof (req.body || {}).email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const code = typeof (req.body || {}).code === 'string' ? req.body.code.trim() : '';
      const bad = () => res.status(400).json({ error: 'Invalid or expired code.' });

      if (!isValidEmail(email) || !/^[0-9]{6}$/.test(code)) return bad();

      let record;
      try { record = await admin.auth().getUserByEmail(email); } catch (e) { return bad(); }

      const codeRef = db.collection('transferCodes').doc(record.uid);

      const ok = await db.runTransaction(async (tx) => {
        const snap = await tx.get(codeRef);
        if (!snap.exists) return false;
        const d = snap.data();

        if (d.used || Date.now() > Number(d.expiresAtMs) || d.attempts >= CODE_MAX_ATTEMPTS) return false;

        const match = safeEqual(d.hash, hmac('code', record.uid + ':' + code));
        if (!match) {
          tx.update(codeRef, { attempts: d.attempts + 1 });
          return false;
        }
        tx.update(codeRef, { used: true, usedAtMs: Date.now() }); // single use
        return true;
      });

      if (!ok) return bad();

      const customToken = await admin.auth().createCustomToken(record.uid, { via: 'transfer' });
      await db.collection('loginEvents').add({
        uid: record.uid, kind: 'transfer', at: FieldValue.serverTimestamp()
      }).catch(() => {});

      return res.json({ success: true, customToken });
    } catch (error) {
      console.error('[TRANSFER VERIFY ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to verify code' });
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

      await admin.auth().deleteUser(uid);
      return res.json({ success: true });
    } catch (error) {
      console.error('[DELETE ACCOUNT ERROR]', error && error.message);
      return res.status(500).json({ error: 'Unable to delete account' });
    }
  }
);

// ---------------------------------------------------------------
// 15. 404 + ERROR HANDLERS (always JSON, never stack traces)
// ---------------------------------------------------------------
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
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
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('GodriadMedia server on ' + PORT));
