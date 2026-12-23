import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { isUniqueConstraintError } from '../server/lib/errors.ts';
import { isRedisQuotaError, redactRedisError } from '../server/lib/redis.ts';
import {
  bindSafeZoomTransition,
  disposeLeafletMap,
  type LeafletLifecycleTarget,
} from '../src/lib/leafletLifecycle.ts';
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
  it('redacts passwords inside redis:// and rediss:// error strings', () => {
    const raw = 'Connection failed for rediss://default:superSecretPass123@redis.example.com:6379';
    expect(redactRedisError(raw)).toBe(
      'Connection failed for rediss://default:[REDACTED]@redis.example.com:6379'
    );
    expect(redactRedisError('ERR redis://user:pw99@localhost:6379 failed')).toBe(
      'ERR redis://user:[REDACTED]@localhost:6379 failed'
    );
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
});
