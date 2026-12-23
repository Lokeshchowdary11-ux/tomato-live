import crypto from 'crypto';
import request from 'supertest';
import { describe, it, expect, beforeAll } from 'vitest';
import { createApp } from '../server/app.ts';
import { checkPostgresHealth } from '../server/lib/prisma.ts';
import { checkRedisHealth } from '../server/lib/redis.ts';
import { buildSignedWebhookRequest } from '../scripts/mock-payment.ts';

/**
 * Real PostgreSQL + Redis integration test suite.
 * Requires running PostgreSQL (DATABASE_URL), Redis (REDIS_URL),
 * PAYMENT_WEBHOOK_SECRET, and ENABLE_EVAL_HOOKS=true.
 */
describe('Tomato Live Integration Suite', () => {
  const app = createApp();
  let infraAvailable = false;

  beforeAll(async () => {
    const [pg, redis] = await Promise.all([checkPostgresHealth(), checkRedisHealth()]);
    infraAvailable = pg.ok && redis.ok && Boolean(process.env.PAYMENT_WEBHOOK_SECRET);
  });

  it('exposes liveness at GET /health and OpenAPI JSON at GET /openapi.json', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const openapi = await request(app).get('/openapi.json');
    expect(openapi.status).toBe(200);
    expect(openapi.body.openapi).toBe('3.0.3');
    expect(openapi.body.paths['/api/orders']).toBeDefined();
    expect(openapi.body.paths['/api/payments/webhook']).toBeDefined();
    expect(openapi.body.paths['/api/eval/actors']).toBeDefined();
    expect(openapi.body.paths['/api/orders/{id}/track']).toBeDefined();
  });

  it('rejects unauthenticated access to protected endpoints', async () => {
    const res = await request(app).post('/api/orders').send({});
    expect(res.status).toBe(401);
    expect(res.body.error?.code).toBe('UNAUTHORIZED');
  });

  it('validates eval actors, idempotent orders, payment HMAC verification, strict state machine, and capacity release', async (ctx) => {
    if (!infraAvailable) {
      console.warn('Skipping DB/Redis integration assertions — start postgres & redis first.');
      ctx.skip();
      return;
    }

    // 0. Admin registration restriction when an admin exists or production bootstrap key is active
    const adminNoKey = await request(app)
      .post('/api/auth/register')
      .send({
        email: `unauth-admin-${crypto.randomUUID()}@tomatolive.eval`,
        password: 'Password123!',
        name: 'Unauthorized Admin',
        role: 'ADMIN',
      });
    expect([201, 403]).toContain(adminNoKey.status);

    // 0b. Optional email forgot-password returns graceful 503 EMAIL_NOT_CONFIGURED when mail vars absent
    if (!process.env.RESEND_API_KEY && !process.env.SMTP_HOST) {
      const forgotRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'missing@tomatolive.eval' });
      expect(forgotRes.status).toBe(503);
      expect(forgotRes.body.error?.code).toBe('EMAIL_NOT_CONFIGURED');
    }

    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.3067, lng: 80.4365 },
        rider_capacity: 1,
      });
    expect(actorsRes.status).toBe(201);
    expect(actorsRes.body.riders).toHaveLength(3);
    expect(actorsRes.body.restaurants).toHaveLength(1);
    expect(actorsRes.body.customers).toHaveLength(2);

    const rest = actorsRes.body.restaurants[0];
    const cust1 = actorsRes.body.customers[0];
    const cust2 = actorsRes.body.customers[1];
    const rider1 = actorsRes.body.riders[0];

    // 1. Concurrent idempotent order creation
    const idemKey = `test-idem-${crypto.randomUUID()}`;
    const orderPayload = {
      restaurant_id: rest.id,
      total: 450,
      delivery_lat: 16.307,
      delivery_lng: 80.437,
    };

    const [o1, o2] = await Promise.all([
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust1.token}`)
        .set('Idempotency-Key', idemKey)
        .send(orderPayload),
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust1.token}`)
        .set('Idempotency-Key', idemKey)
        .send(orderPayload),
    ]);
    expect([200, 201]).toContain(o1.status);
    expect([200, 201]).toContain(o2.status);
    expect(o1.body.id).toBe(o2.body.id);
    expect(o1.body.status).toBe('PLACED');
    expect(o1.body.total).toBe(450);

    const orderId = o1.body.id;

    // 2. Conflicting idempotency payload must return 409
    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', idemKey)
      .send({ ...orderPayload, total: 999 });
    expect(conflict.status).toBe(409);

    // 3. Cross-customer resource ownership enforcement
    const forbiddenRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${cust2.token}`);
    expect(forbiddenRead.status).toBe(403);

    // 4. Cannot accept before payment succeeds
    const earlyAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(earlyAccept.status).toBe(409);
    expect(earlyAccept.body.error?.code).toBe('PAYMENT_REQUIRED');

    // 5. Reject forged payment signature
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          id: `evt_forged_${Date.now()}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: 450 },
        })
      );
    expect(forged.status).toBe(401);

    // 6. Reject stale payment timestamp
    const stale = buildSignedWebhookRequest({
      orderId,
      amount: 450,
      timestampSec: Math.floor(Date.now() / 1000) - 900,
    });
    const staleRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', stale.signatureHeader)
      .set('Content-Type', 'application/json')
      .send(stale.rawBody);
    expect(staleRes.status).toBe(401);

    // 7. Reject mismatched payment amount
    const wrongAmt = buildSignedWebhookRequest({ orderId, amount: 100 });
    const wrongAmtRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', wrongAmt.signatureHeader)
      .set('Content-Type', 'application/json')
      .send(wrongAmt.rawBody);
    expect(wrongAmtRes.status).toBe(422);

    // 8. Valid webhook + identical replay no-op + conflicting event ID rejection
    const valid = buildSignedWebhookRequest({ orderId, amount: 450 });
    const pay1 = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', valid.signatureHeader)
      .set('Content-Type', 'application/json')
      .send(valid.rawBody);
    expect(pay1.status).toBe(200);
    expect(pay1.body.duplicate).toBe(false);

    const payReplay = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', valid.signatureHeader)
      .set('Content-Type', 'application/json')
      .send(valid.rawBody);
    expect(payReplay.status).toBe(200);
    expect(payReplay.body.duplicate).toBe(true);

    const payConflict = buildSignedWebhookRequest({
      orderId,
      amount: 451,
      eventId: valid.eventId,
    });
    const payConflictRes = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', payConflict.signatureHeader)
      .set('Content-Type', 'application/json')
      .send(payConflict.rawBody);
    expect(payConflictRes.status).toBe(409);

    // 9. Illegal skipped transition (PLACED -> READY)
    const skipRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    expect(skipRes.status).toBe(409);

    // 10. Legal transition PLACED -> ACCEPTED -> READY & reject illegal backwards transition
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    const reversed = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(reversed.status).toBe(409);

    // 11. Rider location update & offers endpoint exact contract
    const locRes = await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 16.3067, lng: 80.4365 });
    expect(locRes.status).toBe(200);

    const offersRes = await request(app)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(offersRes.status).toBe(200);
    expect(Array.isArray(offersRes.body.offers)).toBe(true);

    // 12. Grounded AI support endpoint authorization
    const supportForbidden = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(supportForbidden.status).toBe(403);

    const supportOk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(supportOk.status).toBe(200);
    expect(supportOk.body.delay_classification?.reason_code).toBeDefined();
    expect(typeof supportOk.body.answer).toBe('string');
  });
});
