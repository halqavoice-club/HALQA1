'use strict';
/**
 * Stripe webhook integration tests — WS6 / EV-5.6
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests the REAL Stripe webhook handler (handleWebhook from stripe.controller.js)
 * with REAL Stripe SDK signature construction (generateTestHeaderString /
 * constructEvent) and the REAL MariaDB 10.11 test database at 127.0.0.1:3307.
 *
 * Architecture note — why a standalone Express app instead of require('../../app'):
 *   The full app registers `express.json()` globally (app.js:1257) BEFORE the
 *   stripe routes. When a request arrives at POST /webhook, Express has already
 *   parsed the JSON body into an object — req.body is a plain JS object, not a
 *   Buffer. stripe.webhooks.constructEvent() requires a Buffer or string of the
 *   raw signed bytes. Using the full app therefore makes signature verification
 *   impossible without product-code changes.
 *
 *   This test mounts only the stripe routes on a lightweight Express app (no
 *   global JSON parser) so that express.raw() on the webhook route receives the
 *   original signed bytes exactly as Stripe delivers them. All DB operations
 *   use the real Prisma client connected to the 3307 test MariaDB — there are no
 *   mocks for prisma, the Stripe SDK, or any other service. The controller code
 *   runs unmodified.
 *
 * Key design decisions:
 *  - Events are locally SDK-signed with a per-run crypto-random webhook secret
 *    (whsec_test_<hex>). No production Stripe secret ever used or printed.
 *  - STRIPE_SECRET_KEY set to a fake sk_test_ value (never contacts Stripe API).
 *  - STRIPE_SKIP_SIGNATURE is never set — real constructEvent verification runs.
 *  - Failure injection for case 9: a scoped MariaDB BEFORE INSERT trigger on
 *    platform_revenue_entries fires only when source_id = test session ID.
 *
 * Test cases:
 *   1.  Missing stripe-signature header          → 400
 *   2.  Invalid signature (wrong secret)         → 400
 *   3.  Missing STRIPE_WEBHOOK_SECRET            → 400 'Webhook secret not configured'
 *   4.  Tampered raw payload after signing       → 400
 *   5.  Unsupported event type                   → 200 acknowledged, no coin credit
 *   6.  Valid signed event                       → 200, coins credited exactly
 *   7.  Duplicate delivery (send twice)          → both 200, credit applied once
 *   8.  Replay (same session id re-sent)         → 200, no double credit
 *   9.  DB transaction failure (trigger)         → 500, no partial state
 *   10. Rejected events leave wallet unchanged
 *   11. Exactly-once: wallet query proves single credit
 *
 * Run: npm run test:integration -- --testPathPattern=stripe-webhook
 */

const crypto  = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt  = require('bcryptjs');
const Stripe  = require('stripe');
const prisma  = require('../../utils/prisma');

// ─── Database safety guard (school-isolation pattern) ────────────────────────
const DATABASE_URL      = process.env.DATABASE_URL      || '';
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || '';
const activeUrl         = TEST_DATABASE_URL || DATABASE_URL;

function isSafeTestDatabase(url) {
  if (!url) return false;
  try {
    const parsed   = new URL(url);
    const dbName   = parsed.pathname.slice(1).toLowerCase();
    const username = (parsed.username || '').toLowerCase();
    const safeDbName = /test|dev|staging|ci/.test(dbName);
    const safeUser   = username !== 'root' && username !== 'halqa_user';
    return safeDbName && safeUser;
  } catch {
    return false;
  }
}

const IS_SAFE_DB     = isSafeTestDatabase(activeUrl);
const describeOrSkip = IS_SAFE_DB ? describe : describe.skip;

// ─── Per-run crypto-random webhook secret ─────────────────────────────────────
// whsec_ prefix required by the Stripe SDK for constructEvent.
// Generated fresh each test run — never static, never production.
const TEST_WEBHOOK_SECRET = 'whsec_test_' + crypto.randomBytes(24).toString('hex');

// Fake Stripe secret key — satisfies getStripe() ≠ null in the controller.
// sk_test_ prefix makes it structurally valid; it never contacts Stripe's API.
const FAKE_STRIPE_SK = 'sk_test_HALQA_INTEGRATION_TEST_' + crypto.randomBytes(8).toString('hex');

// Real Stripe client used only to generate signed headers for requests.
const stripeHelper = new Stripe(FAKE_STRIPE_SK, { apiVersion: '2024-11-20.acacia' });

// Unique suffix to scope all fixture rows to this run.
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// Scoped trigger name so it doesn't collide across repeated runs.
const TRIGGER_NAME = `sw_itest_fail_${uid().replace(/-/g, '').slice(0, 24)}`;

// ─── Fixtures ─────────────────────────────────────────────────────────────────
let webhookApp;   // isolated Express app that mounts only stripe routes
let testUser;
let coinPackage;

const testEmailDomain = '@stripe-webhook-test.halqa';

// ─── buildWebhookApp ──────────────────────────────────────────────────────────
// Creates a minimal Express app with ONLY the stripe routes mounted.
// No global JSON body parser — express.raw() on the webhook route receives
// the raw signed bytes exactly as Stripe delivers them.
// The sockets mock prevents the controller from calling getIo() on a real server.
function buildWebhookApp(overrideSecret) {
  // Apply env overrides before requiring routes/controller (they read process.env).
  if (overrideSecret !== undefined) {
    if (overrideSecret === null) {
      delete process.env.STRIPE_WEBHOOK_SECRET;
    } else {
      process.env.STRIPE_WEBHOOK_SECRET = overrideSecret;
    }
  }
  const app = express();
  // Mount stripe routes without any preceding JSON body parser.
  // The route definition applies express.raw({ type: 'application/json' })
  // as route-level middleware before handleWebhook — it will now capture the
  // raw Buffer correctly.
  const stripeRoutes = require('../../routes/stripe.routes');
  app.use('/api/v1/stripe', stripeRoutes);
  return app;
}

// ─── Event builders ───────────────────────────────────────────────────────────
function makeCheckoutEvent(overrides = {}, sessionId = null) {
  const sid = sessionId || `cs_test_${uid()}`;
  return {
    sid,
    payload: JSON.stringify({
      type: 'checkout.session.completed',
      id:   `evt_${sid}`,
      data: {
        object: {
          id:             sid,
          payment_status: 'paid',
          metadata: {
            userId:    testUser ? testUser.id : 'placeholder',
            packageId: coinPackage ? coinPackage.id : 'placeholder',
            coins:     String(coinPackage ? coinPackage.coins : 100),
            bonus:     String(coinPackage ? coinPackage.bonusCoins : 0),
            ...overrides,
          },
        },
      },
    }),
  };
}

function signPayload(payloadStr, secret) {
  return stripeHelper.webhooks.generateTestHeaderString({
    payload: payloadStr,
    secret,
  });
}

// Send a webhook as a raw string body. supertest sends the string without
// JSON-encoding it when Content-Type is application/json — express.raw()
// on the route captures it as a Buffer.
function sendWebhook(appInstance, rawBody, sigHeader) {
  const bodyStr = typeof rawBody === 'string' ? rawBody : String(rawBody);
  const req = request(appInstance)
    .post('/api/v1/stripe/webhook')
    .set('Content-Type', 'application/json');
  if (sigHeader !== undefined) {
    req.set('stripe-signature', sigHeader);
  }
  return req.send(bodyStr);
}

// ─── DB helpers ───────────────────────────────────────────────────────────────
async function getWalletCoins(userId) {
  const w = await prisma.wallet.findUnique({ where: { userId } });
  return w ? w.coins : null;
}

async function countWalletTx(sessionId) {
  return prisma.walletTransaction.count({ where: { stripeSessionId: sessionId } });
}

// ─── beforeAll / afterAll ─────────────────────────────────────────────────────
beforeAll(async () => {
  if (!IS_SAFE_DB) return;

  // Set env before requiring any module.
  process.env.STRIPE_SECRET_KEY     = FAKE_STRIPE_SK;
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  delete process.env.STRIPE_SKIP_SIGNATURE;

  // Build the isolated webhook app.
  webhookApp = buildWebhookApp();

  // Create test user.
  testUser = await prisma.user.create({
    data: {
      email:         `sw-member-${uid()}${testEmailDomain}`,
      passwordHash:  await bcrypt.hash('Test1234!', 10),
      firstName:     'StripeWebhook',
      lastName:      'IntTest',
      role:          'MEMBER',
      status:        'ACTIVE',
      emailVerified: true,
    },
  });

  coinPackage = await prisma.coinPackage.create({
    data: {
      name:       `Test Gold Pack ${uid()}`,
      coins:      500,
      priceUsd:   4.99,
      bonusCoins: 50,
      isActive:   true,
    },
  });

  await prisma.wallet.upsert({
    where:  { userId: testUser.id },
    create: { userId: testUser.id, coins: 0, diamonds: 0, totalSpent: 0, totalEarned: 0 },
    update: { coins: 0 },
  });
}, 60000);

afterAll(async () => {
  if (!IS_SAFE_DB) return;

  try {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS \`${TRIGGER_NAME}\``);
  } catch { /* ignore */ }

  if (testUser) {
    try { await prisma.walletTransaction.deleteMany({ where: { userId: testUser.id } }); } catch { /* ignore */ }
    try { await prisma.platformRevenueEntry.deleteMany({ where: { userId: testUser.id } }); } catch { /* ignore */ }
    try { await prisma.wallet.deleteMany({ where: { userId: testUser.id } }); } catch { /* ignore */ }
    try { await prisma.user.delete({ where: { id: testUser.id } }); } catch { /* ignore */ }
  }
  if (coinPackage) {
    try { await prisma.coinPackage.delete({ where: { id: coinPackage.id } }); } catch { /* ignore */ }
  }

  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;

  await prisma.$disconnect();
}, 30000);

// Reset wallet balance before each test for independence.
beforeEach(async () => {
  if (!IS_SAFE_DB || !testUser) return;
  await prisma.walletTransaction.deleteMany({ where: { userId: testUser.id } });
  await prisma.platformRevenueEntry.deleteMany({ where: { userId: testUser.id } });
  await prisma.wallet.update({ where: { userId: testUser.id }, data: { coins: 0 } });
  // Ensure the main secret is restored (case 3 manipulates it).
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  process.env.STRIPE_SECRET_KEY     = FAKE_STRIPE_SK;
});

// ─── Test suites ─────────────────────────────────────────────────────────────

describeOrSkip('Stripe webhook — signature rejection (cases 1-4)', () => {
  it('case 1: missing stripe-signature header → 400', async () => {
    const { payload } = makeCheckoutEvent();
    // No sig header — controller must reject because sig is undefined/null.
    const res = await sendWebhook(webhookApp, payload, undefined);
    expect(res.status).toBe(400);

    const coins = await getWalletCoins(testUser.id);
    expect(coins).toBe(0);
  });

  it('case 2: invalid signature (wrong secret) → 400', async () => {
    const { payload } = makeCheckoutEvent();
    const wrongSecret = 'whsec_test_wrong_' + crypto.randomBytes(16).toString('hex');
    const badSig = signPayload(payload, wrongSecret);
    const res = await sendWebhook(webhookApp, payload, badSig);
    expect(res.status).toBe(400);

    const coins = await getWalletCoins(testUser.id);
    expect(coins).toBe(0);
  });

  it('case 3: missing STRIPE_WEBHOOK_SECRET → 400 Webhook secret not configured', async () => {
    // Build a fresh isolated app with no webhook secret in env.
    // jest.resetModules() so the fresh require() picks up the mutated env.
    const savedSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const savedSk     = process.env.STRIPE_SECRET_KEY;

    delete process.env.STRIPE_WEBHOOK_SECRET;
    process.env.STRIPE_SECRET_KEY = FAKE_STRIPE_SK;

    jest.resetModules();
    const noSecretApp = buildWebhookApp(null); // null = already deleted above

    const { payload } = makeCheckoutEvent();
    // Sign with the saved secret — but the app has no secret configured.
    const sig = signPayload(payload, savedSecret);

    const res = await sendWebhook(noSecretApp, payload, sig);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/webhook secret not configured/i);

    // Restore env and re-require for subsequent tests.
    process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
    process.env.STRIPE_SECRET_KEY     = savedSk;
    jest.resetModules();
    // Rebuild shared webhookApp with restored env.
    webhookApp = buildWebhookApp();

    const coins = await getWalletCoins(testUser.id);
    expect(coins).toBe(0);
  });

  it('case 4: tampered payload after signing → 400', async () => {
    const { payload } = makeCheckoutEvent();
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);
    const tampered = payload.replace('"paid"', '"unpaid"');
    const res = await sendWebhook(webhookApp, payload.replace('"paid"', '"unpaid"'), sig);
    expect(res.status).toBe(400);

    const coins = await getWalletCoins(testUser.id);
    expect(coins).toBe(0);
  });
});

describeOrSkip('Stripe webhook — event handling', () => {
  it('case 5: unsupported event type → 200 acknowledged, no coin credit', async () => {
    const payload = JSON.stringify({
      type: 'payment_intent.created',
      id:   `evt_pi_${uid()}`,
      data: { object: { id: `pi_${uid()}` } },
    });
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);
    const res = await sendWebhook(webhookApp, payload, sig);
    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);

    const coins = await getWalletCoins(testUser.id);
    expect(coins).toBe(0);
  });

  it('case 6: valid signed checkout.session.completed → 200, coins credited', async () => {
    const { payload, sid } = makeCheckoutEvent();
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);

    expect(await getWalletCoins(testUser.id)).toBe(0);

    const res = await sendWebhook(webhookApp, payload, sig);
    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);

    const expectedCoins = coinPackage.coins + coinPackage.bonusCoins; // 550
    expect(await getWalletCoins(testUser.id)).toBe(expectedCoins);

    expect(await countWalletTx(sid)).toBe(1);

    const revEntry = await prisma.platformRevenueEntry.findFirst({
      where: { sourceType: 'COIN_PURCHASE', sourceId: sid },
    });
    expect(revEntry).not.toBeNull();
    expect(revEntry.userId).toBe(testUser.id);
  });

  it('case 7: duplicate delivery (same session sent twice) → both 200, credited once', async () => {
    const { payload, sid } = makeCheckoutEvent();
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);

    expect((await sendWebhook(webhookApp, payload, sig)).status).toBe(200);
    expect((await sendWebhook(webhookApp, payload, sig)).status).toBe(200);

    const expectedCoins = coinPackage.coins + coinPackage.bonusCoins;
    expect(await getWalletCoins(testUser.id)).toBe(expectedCoins);
    expect(await countWalletTx(sid)).toBe(1);
  });

  it('case 8: replay (same session id re-sent) → 200, no double credit', async () => {
    const { payload, sid } = makeCheckoutEvent();
    await sendWebhook(webhookApp, payload, signPayload(payload, TEST_WEBHOOK_SECRET));
    const res = await sendWebhook(webhookApp, payload, signPayload(payload, TEST_WEBHOOK_SECRET));
    expect(res.status).toBe(200);

    const expectedCoins = coinPackage.coins + coinPackage.bonusCoins;
    expect(await getWalletCoins(testUser.id)).toBe(expectedCoins);
    expect(await countWalletTx(sid)).toBe(1);
  });
});

describeOrSkip('Stripe webhook — DB transaction failure (case 9)', () => {
  let faultSessionId;

  beforeAll(async () => {
    if (!IS_SAFE_DB) return;
    faultSessionId = `cs_test_fault_${uid()}`;

    // Scoped BEFORE INSERT trigger on platform_revenue_entries.
    // Fires ONLY for our specific source_id — no other rows affected.
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER \`${TRIGGER_NAME}\`
      BEFORE INSERT ON platform_revenue_entries
      FOR EACH ROW
      BEGIN
        IF NEW.source_id = '${faultSessionId}' THEN
          SIGNAL SQLSTATE '45000'
          SET MESSAGE_TEXT = 'injected failure for stripe-webhook integration test';
        END IF;
      END
    `);
  });

  afterAll(async () => {
    if (!IS_SAFE_DB) return;
    try {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS \`${TRIGGER_NAME}\``);
    } catch { /* ignore */ }
  });

  it('case 9: DB transaction failure → 500, no partial state', async () => {
    const payload = JSON.stringify({
      type: 'checkout.session.completed',
      id:   `evt_${faultSessionId}`,
      data: {
        object: {
          id:             faultSessionId,
          payment_status: 'paid',
          metadata: {
            userId:    testUser.id,
            packageId: coinPackage.id,
            coins:     String(coinPackage.coins),
            bonus:     String(coinPackage.bonusCoins),
          },
        },
      },
    });
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);

    expect(await getWalletCoins(testUser.id)).toBe(0);

    const res = await sendWebhook(webhookApp, payload, sig);
    expect(res.status).toBe(500);

    // Transaction must have rolled back — no coins, no ledger rows.
    expect(await getWalletCoins(testUser.id)).toBe(0);
    expect(await countWalletTx(faultSessionId)).toBe(0);

    const revEntry = await prisma.platformRevenueEntry.findFirst({
      where: { sourceType: 'COIN_PURCHASE', sourceId: faultSessionId },
    });
    expect(revEntry).toBeNull();
  });
});

describeOrSkip('Stripe webhook — exactly-once wallet credit (case 11)', () => {
  it('case 11: wallet balance equals exactly one package credit after one delivery', async () => {
    const { payload, sid } = makeCheckoutEvent();
    const sig = signPayload(payload, TEST_WEBHOOK_SECRET);

    expect(await getWalletCoins(testUser.id)).toBe(0);

    await sendWebhook(webhookApp, payload, sig);

    // Hard DB query — not via HTTP API.
    const wallet = await prisma.wallet.findUnique({ where: { userId: testUser.id } });
    expect(wallet).not.toBeNull();

    const expectedTotal = coinPackage.coins + coinPackage.bonusCoins;
    expect(wallet.coins).toBe(expectedTotal);

    expect(await countWalletTx(sid)).toBe(1);

    const tx = await prisma.walletTransaction.findUnique({
      where: { stripeSessionId: sid },
    });
    expect(tx).not.toBeNull();
    expect(tx.type).toBe('STRIPE_PURCHASE');
    expect(tx.coins).toBe(expectedTotal);
    expect(tx.userId).toBe(testUser.id);

    const revEntries = await prisma.platformRevenueEntry.findMany({
      where: { sourceType: 'COIN_PURCHASE', sourceId: sid },
    });
    expect(revEntries).toHaveLength(1);
    expect(revEntries[0].userId).toBe(testUser.id);
    expect(revEntries[0].coins).toBe(expectedTotal);
  });
});

describeOrSkip('Stripe webhook — case 10: rejected events leave wallet unchanged', () => {
  it('balance stays at 0 after all rejection cases', async () => {
    const { payload } = makeCheckoutEvent();

    // 1. No signature header.
    await sendWebhook(webhookApp, payload, undefined);

    // 2. Wrong secret signature.
    const wrongSig = signPayload(payload, 'whsec_test_wrong_' + crypto.randomBytes(16).toString('hex'));
    await sendWebhook(webhookApp, payload, wrongSig);

    // 3. Tampered payload after signing.
    const { payload: p2 } = makeCheckoutEvent();
    const sig2 = signPayload(p2, TEST_WEBHOOK_SECRET);
    await sendWebhook(webhookApp, p2.replace('"paid"', '"free"'), sig2);

    expect(await getWalletCoins(testUser.id)).toBe(0);
  });
});
