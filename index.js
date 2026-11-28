// GodriadMedia - PAYSTACK TEST BACKEND + FIREBASE + SAFARICOM + CLOUDINARY

const express = require('express');
const crypto = require('crypto');
const admin = require('firebase-admin');

const app = express();

// 1. FIREBASE ADMIN INITIALIZATION
let firebaseReady = false;
let db = null;

try {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!serviceAccountJson) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing');
  }

  const serviceAccount = JSON.parse(serviceAccountJson);

  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }

  db = admin.firestore();
  firebaseReady = true;

  console.log('[FIREBASE] Admin initialized');
} catch (error) {
  console.error('[FIREBASE INIT ERROR]', error.message);
}

// 2. PAYSTACK TEST CONFIGURATION
// This backend deliberately accepts TEST keys only.
// Keep your live key separate and do not put it in this variable.
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_TEST_SECRET_KEY || '';

const paystackTestReady =
  PAYSTACK_SECRET_KEY.startsWith('sk_test_');

// Fixed prices. Never accept prices supplied by the browser.
const PAYMENT_PRODUCTS = {
  vip_monthly: {
    name: 'VIP - 1 Month',
    amount: 20000,
    currency: 'KES'
  },

  post_boost_week: {
    name: 'Post Boost - 7 Days',
    amount: 20000,
    currency: 'KES'
  },

  sponsored_ad_week: {
    name: 'Sponsored Ad - 1 Week',
    amount: 50000,
    currency: 'KES'
  }
};

// 3. CORS
const ALLOWED_ORIGINS = [
  'https://godriadmedia.vercel.app'
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, OPTIONS'
  );
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: '2mb' }));

// 4. REQUEST LOGGING
app.use((req, res, next) => {
  console.log(`[REQUEST] ${req.method} ${req.path}`);
  next();
});

// 5. FIREBASE LOGIN VERIFICATION
async function requireFirebaseAuth(req, res, next) {
  if (!firebaseReady) {
    return res.status(503).json({
      error: 'Authentication service unavailable'
    });
  }

  const authorization = req.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return res.status(401).json({
      error: 'Firebase login required'
    });
  }

  try {
    const decodedToken = await admin.auth().verifyIdToken(match[1]);

    req.firebaseUser = decodedToken;
    return next();
  } catch (error) {
    console.log('[AUTH] Token rejected');

    return res.status(401).json({
      error: 'Invalid or expired login token'
    });
  }
}

// 6. HEALTH CHECK
app.get('/', (req, res) => {
  res.json({
    service: 'GodriadMedia Verify Server',
    status: 'running',
    firebaseReady,
    paystackMode: 'test',
    paystackTestReady
  });
});

// 7. EMAIL VALIDATION
function isValidEmail(email) {
  return (
    typeof email === 'string' &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

// 8. PAYSTACK API HELPER
async function paystackRequest(url, options = {}) {
  if (!paystackTestReady) {
    throw new Error('Paystack test key is not configured');
  }

  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers || {})
    }
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.status !== true) {
    console.error('[PAYSTACK API ERROR]', {
      status: response.status,
      message: result.message || 'Provider request failed'
    });

    throw new Error('Paystack request failed');
  }

  return result.data;
}

// 9. INITIALIZE A PAYMENT
app.post(
  '/payments/initialize',
  requireFirebaseAuth,
  async (req, res) => {
    try {
      if (!paystackTestReady) {
        return res.status(503).json({
          error: 'Paystack test key is not configured'
        });
      }

      if (!db) {
        return res.status(503).json({
          error: 'Payment database unavailable'
        });
      }

      const uid = req.firebaseUser.uid;
      const { productId, customerEmail } = req.body || {};

      const product = PAYMENT_PRODUCTS[productId];

      if (!product) {
        return res.status(400).json({
          error: 'Invalid product'
        });
      }

      if (!isValidEmail(customerEmail)) {
        return res.status(400).json({
          error: 'A valid email address is required'
        });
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
        status: 'initializing',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      try {
        const payment = await paystackRequest(
          'https://api.paystack.co/transaction/initialize',
          {
            method: 'POST',
            body: JSON.stringify({
              email: customerEmail,
              amount: product.amount,
              currency: product.currency,
              reference,
              metadata: {
                uid,
                productId,
                reference
              }
            })
          }
        );

        await orderRef.update({
          status: 'pending',
          authorizationUrl: payment.authorization_url || null,
          accessCode: payment.access_code || null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        console.log('[PAYSTACK] Test transaction initialized');

        return res.json({
          success: true,
          mode: 'test',
          reference,
          authorization_url: payment.authorization_url,
          access_code: payment.access_code
        });
      } catch (error) {
        await orderRef.update({
          status: 'initialization_failed',
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }).catch(() => {});

        throw error;
      }
    } catch (error) {
      console.error('[PAYMENT INITIALIZE ERROR]', error.message);

      return res.status(502).json({
        success: false,
        error: 'Unable to initialize payment'
      });
    }
  }
);

// 10. VERIFY A PAYMENT
async function verifyPayment(req, res) {
  try {
    if (!paystackTestReady) {
      return res.status(503).json({
        paid: false,
        error: 'Paystack test key is not configured'
      });
    }

    if (!db) {
      return res.status(503).json({
        paid: false,
        error: 'Payment database unavailable'
      });
    }

    const uid = req.firebaseUser.uid;
    const { reference } = req.body || {};

    if (
      typeof reference !== 'string' ||
      !/^GM_[a-f0-9]{32}$/i.test(reference)
    ) {
      return res.status(400).json({
        paid: false,
        error: 'Invalid payment reference'
      });
    }

    const orderRef = db.collection('paymentOrders').doc(reference);
    const orderSnapshot = await orderRef.get();

    if (!orderSnapshot.exists) {
      return res.status(404).json({
        paid: false,
        error: 'Payment order not found'
      });
    }

    const order = orderSnapshot.data();

    if (order.uid !== uid) {
      return res.status(403).json({
        paid: false,
        error: 'This payment does not belong to this account'
      });
    }

    if (order.status === 'paid') {
      return res.json({
        paid: true,
        alreadyProcessed: true,
        reference,
        productId: order.productId
      });
    }

    const payment = await paystackRequest(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      { method: 'GET' }
    );

    const metadata = payment.metadata || {};

    const isVerified =
      payment.status === 'success' &&
      payment.reference === reference &&
      Number(payment.amount) === Number(order.amount) &&
      payment.currency === order.currency &&
      metadata.uid === uid &&
      metadata.productId === order.productId &&
      metadata.reference === reference;

    if (!isVerified) {
      return res.json({
        paid: false,
        error: 'Payment has not been verified'
      });
    }

    const paymentRef = db.collection('payments').doc(reference);

    const result = await db.runTransaction(async (transaction) => {
      const freshOrderSnapshot = await transaction.get(orderRef);

      if (!freshOrderSnapshot.exists) {
        throw new Error('Payment order no longer exists');
      }

      const freshOrder = freshOrderSnapshot.data();

      if (freshOrder.uid !== uid) {
        throw new Error('Payment account mismatch');
      }

      if (freshOrder.status === 'paid') {
        return {
          alreadyProcessed: true,
          productId: freshOrder.productId
        };
      }

      transaction.update(orderRef, {
        status: 'paid',
        verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        providerTransactionId: payment.id || null
      });

      transaction.set(paymentRef, {
        reference,
        uid,
        productId: freshOrder.productId,
        amount: freshOrder.amount,
        currency: freshOrder.currency,
        provider: 'paystack',
        mode: 'test',
        status: 'verified',
        providerTransactionId: payment.id || null,
        verifiedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return {
        alreadyProcessed: false,
        productId: freshOrder.productId
      };
    });

    console.log('[PAYSTACK] Payment verified:', reference);

    return res.json({
      paid: true,
      alreadyProcessed: result.alreadyProcessed,
      reference,
      productId: result.productId,
      mode: 'test'
    });
  } catch (error) {
    console.error('[PAYMENT VERIFY ERROR]', error.message);

    return res.status(500).json({
      paid: false,
      error: 'Unable to verify payment'
    });
  }
}

app.post('/payments/verify', requireFirebaseAuth, verifyPayment);

// Keep the old route name, but it now requires a reference and Firebase login.
app.post('/verify', requireFirebaseAuth, verifyPayment);

// 11. SAFARICOM BUNDLE CALLBACK
// Temporary in-memory storage. Persistent storage and callback
// authenticity verification are still required before production use.

const verifiedBundles = new Map();

app.post('/daraja-callback', (req, res) => {
  try {
    const stk = req.body?.Body?.stkCallback;

    if (stk && stk.ResultCode === 0 && stk.CheckoutRequestID) {
      verifiedBundles.set(stk.CheckoutRequestID, {
        delivered: true,
        time: Date.now()
      });

      console.log('[DARAJA] Successful callback received');
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error('[DARAJA CALLBACK ERROR]', error.message);
    return res.status(500).json({ ok: false });
  }
});

app.post('/verify-bundle', (req, res) => {
  const { checkoutRequestId } = req.body || {};

  if (!checkoutRequestId) {
    return res.status(400).json({ delivered: false });
  }

  const found = verifiedBundles.get(checkoutRequestId);

  return res.json({
    delivered: !!(found && found.delivered)
  });
});

// 12. CLOUDINARY SIGNING
const GM_ALLOWED_PRESETS = [
  'godriad_profile',
  'godriad_post',
  'godriad_reel',
  'godriad_story'
];

const GM_PRESET_FOLDERS = {
  godriad_profile: 'godriadmedia/profile-photos',
  godriad_post: 'godriadmedia/post-images',
  godriad_reel: 'godriadmedia/videos',
  godriad_story: 'godriadmedia/stories'
};

app.post('/sign-cloudinary', requireFirebaseAuth, (req, res) => {
  try {
    const {
      CLOUDINARY_API_KEY,
      CLOUDINARY_API_SECRET,
      CLOUDINARY_CLOUD_NAME
    } = process.env;

    if (
      !CLOUDINARY_API_KEY ||
      !CLOUDINARY_API_SECRET ||
      !CLOUDINARY_CLOUD_NAME
    ) {
      return res.status(503).json({
        error: 'Cloudinary configuration is incomplete'
      });
    }

    const { preset } = req.body || {};

    if (!GM_ALLOWED_PRESETS.includes(preset)) {
      return res.status(400).json({
        error: 'Preset not allowed'
      });
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = GM_PRESET_FOLDERS[preset];

    const toSign =
      `folder=${folder}` +
      `&timestamp=${timestamp}` +
      `&upload_preset=${preset}`;

    const signature = crypto
      .createHash('sha1')
      .update(toSign + CLOUDINARY_API_SECRET)
      .digest('hex');

    console.log(`[CLOUDINARY] Authorized signature for ${preset}`);

    return res.json({
      timestamp,
      signature,
      api_key: CLOUDINARY_API_KEY,
      folder,
      cloud_name: CLOUDINARY_CLOUD_NAME
    });
  } catch (error) {
    console.error('[CLOUDINARY SIGN ERROR]', error.message);

    return res.status(500).json({
      error: 'Unable to create Cloudinary signature'
    });
  }
});

// 13. START SERVER
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log('Godriad verify server on ' + PORT);
});
