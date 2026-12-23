import crypto from 'crypto';
import { Router } from 'express';
import { UserRole } from '@prisma/client';
import { env } from '../../config/env.ts';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { hashPassword, signAuthToken } from '../../middleware/auth.ts';
import { evalActorsSchema } from '../../../src/shared/validation.ts';
import {
  ensureRedisConnected,
  getRedis,
  isRedisQuotaError,
  markRedisQuotaExceeded,
  REDIS_KEYS,
} from '../../lib/redis.ts';

export const evalRouter = Router();

function jitterCoord(base: number, maxOffsetDeg = 0.015): number {
  return Number((base + (Math.random() - 0.5) * 2 * maxOffsetDeg).toFixed(6));
}

evalRouter.post(
  '/actors',
  asyncHandler(async (req, res) => {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw new AppError(404, 'NOT_FOUND', 'Evaluation hooks are disabled in this environment');
    }

    const parsed = evalActorsSchema.parse(req.body);
    const batchTag = crypto.randomBytes(4).toString('hex');
    const sharedHash = await hashPassword(crypto.randomBytes(16).toString('hex'));

    const createdRiders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
    const createdRestaurants: Array<{ id: string; token: string }> = [];
    const createdCustomers: Array<{ id: string; token: string }> = [];

    const now = new Date();
    const userRows: Array<{
      id: string;
      email: string;
      passwordHash: string;
      name: string;
      role: UserRole;
    }> = [];
    const restaurantRows: Array<{
      id: string;
      userId: string;
      name: string;
      cuisine: string;
      address: string;
      lat: number;
      lng: number;
      isOpen: boolean;
    }> = [];
    const customerRows: Array<{
      id: string;
      userId: string;
      lat: number;
      lng: number;
      address: string;
    }> = [];
    const riderRows: Array<{
      id: string;
      userId: string;
      vehicleType: string;
      capacity: number;
      activeOrdersCount: number;
      isOnline: boolean;
      lastLat: number;
      lastLng: number;
      lastSeenAt: Date;
    }> = [];

    for (let i = 0; i < parsed.restaurants; i++) {
      const userId = crypto.randomUUID();
      const restaurantId = crypto.randomUUID();
      const email = `eval-rest-${batchTag}-${i}@tomatolive.eval`;
      const name = `Eval Kitchen ${i + 1}`;
      userRows.push({ id: userId, email, passwordHash: sharedHash, name, role: UserRole.RESTAURANT });
      restaurantRows.push({
        id: restaurantId,
        userId,
        name,
        cuisine: 'Eval Kitchen',
        address: `Eval Block ${i + 1}`,
        lat: jitterCoord(parsed.near.lat, 0.008),
        lng: jitterCoord(parsed.near.lng, 0.008),
        isOpen: true,
      });
      const token = signAuthToken({
        sub: userId,
        email,
        name,
        role: UserRole.RESTAURANT,
        restaurantId,
      });
      createdRestaurants.push({ id: restaurantId, token });
    }

    for (let i = 0; i < parsed.customers; i++) {
      const userId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const email = `eval-cust-${batchTag}-${i}@tomatolive.eval`;
      const name = `Eval Customer ${i + 1}`;
      userRows.push({ id: userId, email, passwordHash: sharedHash, name, role: UserRole.CUSTOMER });
      customerRows.push({
        id: customerId,
        userId,
        lat: jitterCoord(parsed.near.lat, 0.015),
        lng: jitterCoord(parsed.near.lng, 0.015),
        address: `Eval Delivery Address ${i + 1}`,
      });
      const token = signAuthToken({
        sub: userId,
        email,
        name,
        role: UserRole.CUSTOMER,
        customerId,
      });
      createdCustomers.push({ id: customerId, token });
    }

    for (let i = 0; i < parsed.riders; i++) {
      const userId = crypto.randomUUID();
      const riderId = crypto.randomUUID();
      const email = `eval-rider-${batchTag}-${i}@tomatolive.eval`;
      const name = `Eval Rider ${i + 1}`;
      const lat = jitterCoord(parsed.near.lat, 0.012);
      const lng = jitterCoord(parsed.near.lng, 0.012);
      userRows.push({ id: userId, email, passwordHash: sharedHash, name, role: UserRole.RIDER });
      riderRows.push({
        id: riderId,
        userId,
        vehicleType: 'EV Scooter',
        capacity: parsed.rider_capacity,
        activeOrdersCount: 0,
        isOnline: true,
        lastLat: lat,
        lastLng: lng,
        lastSeenAt: now,
      });
      const token = signAuthToken({
        sub: userId,
        email,
        name,
        role: UserRole.RIDER,
        riderId,
      });
      createdRiders.push({
        id: riderId,
        token,
        capacity: parsed.rider_capacity,
        lat,
        lng,
      });
    }

    await prisma.$transaction(
      async (tx) => {
        if (userRows.length > 0) await tx.user.createMany({ data: userRows });
        if (restaurantRows.length > 0) await tx.restaurant.createMany({ data: restaurantRows });
        if (customerRows.length > 0) await tx.customer.createMany({ data: customerRows });
        if (riderRows.length > 0) await tx.rider.createMany({ data: riderRows });
      },
      { maxWait: 15000, timeout: 60000 }
    );

    // Seed all rider coordinates and online status in Redis GEO via pipeline
    const redis = getRedis();
    const ready = await ensureRedisConnected(redis);
    if (ready && createdRiders.length > 0) {
      try {
        const nowMs = Date.now();
        const pipe = redis.pipeline();
        for (const r of createdRiders) {
          pipe.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
          pipe.hset(REDIS_KEYS.riderMeta(r.id), {
            lat: String(r.lat),
            lng: String(r.lng),
            lastSeenMs: String(nowMs),
            online: '1',
            capacity: String(r.capacity),
          });
          pipe.zadd(REDIS_KEYS.ridersLastSeen, nowMs, r.id);
        }
        const results = await pipe.exec();
        const quotaErr = results?.find(([err]) => err && isRedisQuotaError(err))?.[0];
        if (quotaErr) {
          markRedisQuotaExceeded('eval_seed_pipeline', quotaErr.message);
        }
      } catch (err) {
        if (isRedisQuotaError(err)) {
          markRedisQuotaExceeded('eval_seed', err instanceof Error ? err.message : String(err));
        }
      }
    }

    res.status(201).json({
      riders: createdRiders.map(({ id, token, capacity }) => ({ id, token, capacity })),
      restaurants: createdRestaurants,
      customers: createdCustomers,
    });
  })
);
