import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { isUniqueConstraintError } from '../server/lib/errors.ts';
import { isRedisQuotaError, redactRedisError } from '../server/lib/redis.ts';
import {
  bindSafeZoomTransition,
  disposeLeafletMap,
  type LeafletLifecycleTarget,
} from '../src/lib/leafletLifecycle.ts';
import { calculateDeliveryEta } from '../src/shared/types.ts';
import { env, normalizeRedisUrl, validateRedisUrl } from '../server/config/env.ts';
import { createApp } from '../server/app.ts';

describe('Unique constraint race detection (dispatch & idempotency)', () => {
  it('detects direct Prisma P2002 and PostgreSQL 23505 codes', () => {
    expect(isUniqueConstraintError({ code: 'P2002' })).toBe(true);
    expect(isUniqueConstraintError({ code: '23505' })).toBe(true);
  });

  it('detects Prisma $executeRaw P2010 wrappers carrying PG 23505 metadata or message', () => {
    expect(
      isUniqueConstraintError({
        code: 'P2010',
        meta: { code: '23505', message: 'Key ("customerId", key)=(u1, k1) already exists.' },
      })
    ).toBe(true);

    expect(
      isUniqueConstraintError({
        code: 'P2010',
        message: 'Raw query failed. Code: `23505`. Message: `Key already exists.`',
      })
    ).toBe(true);

    expect(
      isUniqueConstraintError({
        code: 'P2010',
        message: 'duplicate key value violates unique constraint "RiderOffer_orderId_pending_unique"',
      })
    ).toBe(true);

    expect(
      isUniqueConstraintError({
        meta: { driverAdapterError: { cause: { originalCode: '23505' } } },
      })
    ).toBe(true);
  });

  it('does not misclassify unrelated Prisma or runtime errors', () => {
    expect(isUniqueConstraintError({ code: 'P2025', message: 'Record not found' })).toBe(false);
    expect(isUniqueConstraintError({ code: 'P1001', message: 'Can not reach database' })).toBe(false);
    expect(isUniqueConstraintError(new Error('Network timeout'))).toBe(false);
    expect(isUniqueConstraintError(null)).toBe(false);
    expect(isUniqueConstraintError(undefined)).toBe(false);
  });
});

describe('Redis quota detection and credential redaction', () => {
  it('redacts passwords inside redis:// and rediss:// error strings and query params', () => {
    const raw = 'Connection failed for rediss://default:superSecretPass123@redis.example.com:6379';
    expect(redactRedisError(raw)).toBe(
      'Connection failed for rediss://default:[REDACTED]@redis.example.com:6379'
    );
    expect(redactRedisError('ERR redis://user:pw99@localhost:6379 failed')).toBe(
      'ERR redis://user:[REDACTED]@localhost:6379 failed'
    );
    expect(redactRedisError('ERR GET /check?token=abc123&password=xyz')).toBe(
      'ERR GET /check?token=[REDACTED]&password=[REDACTED]'
    );
  });

  it('normalizes Redis URLs with quotes, REDIS_URL= prefixes, CLI flags, whitespace, and trailing semicolons', () => {
    expect(normalizeRedisUrl('  "REDIS_URL=redis://default:pw@redis-12345.c1.us-east-1.ec2.redislabs.com:12345;"  ')).toBe(
      'redis://default:pw@redis-12345.c1.us-east-1.ec2.redislabs.com:12345'
    );
    expect(normalizeRedisUrl('REDIS_URL="rediss://default:pw@db.redis.cloud:6380"')).toBe(
      'rediss://default:pw@db.redis.cloud:6380'
    );
    expect(normalizeRedisUrl('redis-cli --tls -u rediss://default:pw@db.redis.io:6379')).toBe(
      'rediss://default:pw@db.redis.io:6379'
    );
    expect(normalizeRedisUrl('export REDIS_URL=redis://localhost:6379')).toBe(
      'redis://localhost:6379'
    );
  });

  it('validates Redis URIs, detects providers accurately, and never exposes credentials', () => {
    const rc = validateRedisUrl('"REDIS_URL=redis://default:topSecret@redis-1.redislabs.com:12345"');
    expect(rc).toEqual({
      configured: true,
      valid: true,
      protocol: 'redis:',
      tls: false,
      provider: 'redis-cloud',
    });
    expect(JSON.stringify(rc)).not.toContain('topSecret');

    const up = validateRedisUrl('rediss://default:secret@abc.upstash.io:6379');
    expect(up.valid).toBe(true);
    expect(up.provider).toBe('upstash');
    expect(up.tls).toBe(true);
    expect(JSON.stringify(up)).not.toContain('secret');

    const bad = validateRedisUrl('redis://host with spaces:6379');
    expect(bad.valid).toBe(false);
    expect(bad.provider).toBe('invalid');
    expect(bad.issue).toBeTruthy();

    const badPort = validateRedisUrl('redis://example.com:99999');
    expect(badPort.valid).toBe(false);
    expect(badPort.provider).toBe('invalid');
  });

  it('classifies Redis quota, client-limit, and OOM errors accurately', () => {
    expect(
      isRedisQuotaError(new Error('ERR max requests limit exceeded. Limit: 500000, Usage: 500000'))
    ).toBe(true);
    expect(isRedisQuotaError(new Error('ERR max daily requests exceeded'))).toBe(true);
    expect(isRedisQuotaError(new Error('ERR max number of clients reached'))).toBe(true);
    expect(isRedisQuotaError(new Error("OOM command not allowed when used memory > 'maxmemory'"))).toBe(
      true
    );
    expect(isRedisQuotaError(new Error('ECONNREFUSED 127.0.0.1:6379'))).toBe(false);
  });
});

describe('Leaflet zoom transition & StrictMode teardown guards', () => {
  it('invokes original _onZoomTransitionEnd while mounted and suppresses it after disposal', () => {
    const originalHandler = vi.fn(() => {
      if (!target._mapPane) {
        throw new TypeError("Cannot read properties of undefined (reading '_leaflet_pos')");
      }
    });

    const target: LeafletLifecycleTarget = {
      _mapPane: {},
      _loaded: true,
      _animatingZoom: true,
      _onZoomTransitionEnd: originalHandler,
      stop: vi.fn(),
      off: vi.fn(),
      remove: vi.fn(() => {
        target._mapPane = undefined;
      }),
    };

    const state = { disposed: false };
    bindSafeZoomTransition(target, () => state.disposed);

    // Active map: invokes original transition handler normally
    target._onZoomTransitionEnd?.();
    expect(originalHandler).toHaveBeenCalledTimes(1);

    // Tear down map and simulate delayed browser transitionend firing post-unmount
    disposeLeafletMap(target, state);
    expect(target._animatingZoom).toBe(false);
    expect(target._loaded).toBe(false);
    expect(() => target._onZoomTransitionEnd?.()).not.toThrow();
    expect(originalHandler).toHaveBeenCalledTimes(1);
  });

  it('prevents duplicate teardown under React StrictMode double cleanup', () => {
    const stop = vi.fn();
    const off = vi.fn();
    const remove = vi.fn();
    const target: LeafletLifecycleTarget = {
      _mapPane: {},
      _loaded: true,
      stop,
      off,
      remove,
    };

    const state = { disposed: false };
    disposeLeafletMap(target, state);
    disposeLeafletMap(target, state);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(off).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP API contracts (DB-free sanity)', () => {
  const app = createApp();

  it('returns 200 on GET /health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body?.status).toBe('ok');
  });

  it('serves OpenAPI 3.0 spec on GET /openapi.json', async () => {
    const res = await request(app).get('/openapi.json');
    expect(res.status).toBe(200);
    expect(String(res.body?.openapi || '')).toMatch(/^3\./);
  });

  it('returns structured 404 JSON on unknown API routes', async () => {
    const res = await request(app).get('/api/does-not-exist-regression-check');
    expect(res.status).toBe(404);
    expect(res.body?.error?.code).toBe('ROUTE_NOT_FOUND');
  });

  it('rejects unauthenticated POST /api/orders with 401', async () => {
    const res = await request(app).post('/api/orders').send({});
    expect(res.status).toBe(401);
  });

  it('rejects expired JWT tokens with 401 TOKEN_EXPIRED on Bearer and SSE /track/ query param', async () => {
    const expired = jwt.sign(
      { sub: 'u-exp', email: 'exp@tomatolive.local', name: 'Expired', role: 'CUSTOMER', customerId: 'c-exp' },
      env.JWT_SECRET,
      { expiresIn: -10, algorithm: 'HS256' }
    );

    const bearerRes = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${expired}`);
    expect(bearerRes.status).toBe(401);
    expect(bearerRes.body?.error?.code).toBe('TOKEN_EXPIRED');

    const sseRes = await request(app).get(`/api/orders/order-123/track/?token=${encodeURIComponent(expired)}`);
    expect(sseRes.status).toBe(401);
    expect(sseRes.body?.error?.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects malformed JWT tokens with 401 INVALID_TOKEN', async () => {
    const res = await request(app)
      .get('/api/orders')
      .set('Authorization', 'Bearer not-a-valid-jwt');
    expect(res.status).toBe(401);
    expect(res.body?.error?.code).toBe('INVALID_TOKEN');
  });
});

describe('Tracking ETA calculation (no fabricated values)', () => {
  it('returns null ETA and distance when rider coordinates are missing', () => {
    const eta = calculateDeliveryEta({
      status: 'READY',
      riderLat: null,
      riderLng: null,
      restaurantLat: 16.3069,
      restaurantLng: 80.4342,
      deliveryLat: 16.3055,
      deliveryLng: 80.4295,
    });
    expect(eta.etaSeconds).toBeNull();
    expect(eta.distanceRemainingKm).toBeNull();
  });

  it('returns null ETA when restaurant coordinates are missing before PICKED_UP', () => {
    const eta = calculateDeliveryEta({
      status: 'READY',
      riderLat: 16.3067,
      riderLng: 80.4365,
      restaurantLat: null,
      restaurantLng: null,
      deliveryLat: 16.3055,
      deliveryLng: 80.4295,
    });
    expect(eta.etaSeconds).toBeNull();
    expect(eta.distanceRemainingKm).toBeNull();
  });

  it('computes direct rider-to-customer leg after PICKED_UP and zero on DELIVERED', () => {
    const pickedUp = calculateDeliveryEta({
      status: 'PICKED_UP',
      riderLat: 16.3067,
      riderLng: 80.4365,
      restaurantLat: null,
      restaurantLng: null,
      deliveryLat: 16.3055,
      deliveryLng: 80.4295,
    });
    expect(pickedUp.distanceRemainingKm).not.toBeNull();
    expect(pickedUp.etaSeconds).not.toBeNull();
    expect(pickedUp.etaSeconds!).toBeGreaterThanOrEqual(30);

    const delivered = calculateDeliveryEta({
      status: 'DELIVERED',
      riderLat: null,
      riderLng: null,
      restaurantLat: null,
      restaurantLng: null,
      deliveryLat: 16.3055,
      deliveryLng: 80.4295,
    });
    expect(delivered.distanceRemainingKm).toBe(0);
    expect(delivered.etaSeconds).toBe(0);
  });
});
