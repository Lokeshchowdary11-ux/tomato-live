import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { riderLocationSchema } from '../../../src/shared/validation.ts';
import {
  ensureRedisConnected,
  getRedis,
  publishTrackingEvent,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { calculateDeliveryEta } from '../../../src/shared/types.ts';
import { env } from '../../config/env.ts';
import { metrics } from '../../lib/metrics.ts';
import { enqueueDispatchJob } from '../dispatch/dispatch.queue.ts';
import { getFreshRiderLocation } from '../tracking/tracking.helper.ts';

const riderIdleKey = (riderId: string) => `rider:idle:${riderId}`;

export const ridersRouter = Router();

// Generous limit to support 5s rider GPS pings across dense fleets
const locationLimiter = createRateLimiter({
  bucket: 'rider_location',
  windowSeconds: 60,
  maxRequests: 600,
  bypassWhenEvalEnabled: true,
  keyFn: (req) => req.params.id || req.ip || 'rider',
});

/**
 * GET /api/riders/me - Fetch authenticated rider profile & active assignments
 */
ridersRouter.get(
  '/me',
  authenticate,
  requireRoles('RIDER'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.user!.riderId;
    if (!riderId) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile missing');

    const rider = await prisma.rider.findUnique({
      where: { id: riderId },
      include: {
        user: { select: { name: true, email: true } },
        assignments: {
          where: { releasedAt: null },
          include: {
            order: {
              include: {
                restaurant: { select: { name: true, address: true, lat: true, lng: true } },
                items: true,
              },
            },
          },
          orderBy: { assignedAt: 'desc' },
        },
      },
    });
    if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile missing');

    res.json({
      rider: {
        id: rider.id,
        name: rider.user.name,
        email: rider.user.email,
        vehicleType: rider.vehicleType,
        capacity: rider.capacity,
        activeOrdersCount: rider.activeOrdersCount,
        isOnline: rider.isOnline,
        lastLat: rider.lastLat,
        lastLng: rider.lastLng,
        lastSeenAt: rider.lastSeenAt?.toISOString() ?? null,
        activeAssignments: rider.assignments.map((a) => ({
          id: a.id,
          orderId: a.orderId,
          status: a.order.status,
          total: Number(a.order.total),
          restaurantName: a.order.restaurant.name,
          restaurantAddress: a.order.restaurant.address,
          restaurantLat: a.order.restaurant.lat,
          restaurantLng: a.order.restaurant.lng,
          deliveryAddress: a.order.deliveryAddress,
          deliveryLat: a.order.deliveryLat,
          deliveryLng: a.order.deliveryLng,
          assignedAt: a.assignedAt.toISOString(),
          distanceToPickupKm: a.distanceToPickupKm,
        })),
      },
    });
  })
);

/**
 * POST /api/riders/:id/location - High-throughput Redis GEO location ingestion
 * Does NOT write every 5s ping synchronously to PostgreSQL; samples DB persistence once per 20s.
 */
ridersRouter.post(
  '/:id/location',
  authenticate,
  requireRoles('RIDER', 'ADMIN'),
  locationLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.params.id;
    if (req.user!.role === 'RIDER' && req.user!.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
    }

    const parsed = riderLocationSchema.parse(req.body);
    const isOnline = parsed.is_online ?? parsed.isOnline ?? true;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const redis = getRedis();
    const redisReady = await ensureRedisConnected(redis);

    let shouldPersistDbSample = true;
    if (redisReady) {
      const pipe = redis.pipeline();
      if (isOnline) {
        pipe.geoadd(REDIS_KEYS.ridersGeo, parsed.lng, parsed.lat, riderId);
      } else {
        pipe.zrem(REDIS_KEYS.ridersGeo, riderId);
      }
      pipe.hset(REDIS_KEYS.riderMeta(riderId), {
        lat: String(parsed.lat),
        lng: String(parsed.lng),
        lastSeenMs: String(nowMs),
        online: isOnline ? '1' : '0',
      });
      pipe.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
      pipe.set(REDIS_KEYS.riderSampleAt(riderId), String(nowMs), 'EX', 20, 'NX');
      const results = await pipe.exec();
      const setNxResult = results?.[results.length - 1]?.[1];
      shouldPersistDbSample = setNxResult === 'OK' || !isOnline;
    }

    if (shouldPersistDbSample) {
      const exists = await prisma.rider.updateMany({
        where: { id: riderId },
        data: {
          lastLat: parsed.lat,
          lastLng: parsed.lng,
          lastSeenAt: new Date(nowMs),
          isOnline,
        },
      });
      if (exists.count === 0) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }
    }

    metrics.inc('location_updates_total');

    // Broadcast updated location + recomputed ETA to active assigned orders via Redis Pub/Sub.
    // Fast path: skip the 4-table PostgreSQL JOIN when Redis confirms the rider is idle (TTL 30s, invalidated on accept).
    if (redisReady) {
      const isIdleCached = await redis.get(riderIdleKey(riderId));
      if (isIdleCached === '1') {
        res.json({
          rider_id: riderId,
          lat: parsed.lat,
          lng: parsed.lng,
          is_online: isOnline,
          updated_at: nowIso,
        });
        return;
      }
    }

    const activeAssignments = await prisma.riderAssignment.findMany({
      where: {
        riderId,
        releasedAt: null,
        order: {
          status: { notIn: ['DELIVERED', 'CANCELLED'] },
        },
      },
      include: {
        rider: { include: { user: { select: { name: true } } } },
        order: {
          include: {
            restaurant: { select: { lat: true, lng: true } },
          },
        },
      },
    });

    if (activeAssignments.length === 0 && redisReady) {
      await redis.set(riderIdleKey(riderId), '1', 'EX', 30);
    }

    await Promise.all(
      activeAssignments.map(async (assignment) => {
        if (!isOnline) {
          await publishTrackingEvent(assignment.orderId, 'location', {
            order_id: assignment.orderId,
            status: assignment.order.status,
            rider_id: riderId,
            rider_name: assignment.rider.user.name,
            rider_online: false,
            last_seen_at: nowIso,
            lat: null,
            lng: null,
            eta_seconds: null,
            distance_remaining_km: null,
            updated_at: nowIso,
          });
          return;
        }
        const eta = calculateDeliveryEta({
          status: assignment.order.status,
          riderLat: parsed.lat,
          riderLng: parsed.lng,
          restaurantLat: assignment.order.restaurant.lat,
          restaurantLng: assignment.order.restaurant.lng,
          deliveryLat: assignment.order.deliveryLat,
          deliveryLng: assignment.order.deliveryLng,
          averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
        });
        await publishTrackingEvent(assignment.orderId, 'location', {
          order_id: assignment.orderId,
          status: assignment.order.status,
          rider_id: riderId,
          rider_name: assignment.rider.user.name,
          rider_online: true,
          last_seen_at: nowIso,
          lat: parsed.lat,
          lng: parsed.lng,
          eta_seconds: eta.etaSeconds,
          distance_remaining_km: eta.distanceRemainingKm,
          updated_at: nowIso,
        });
      })
    );

    res.json({
      rider_id: riderId,
      lat: parsed.lat,
      lng: parsed.lng,
      is_online: isOnline,
      updated_at: nowIso,
    });
  })
);

/**
 * GET /api/riders/:id/offers - Exact evaluation contract: { offers: [{ offer_id, order_id }] }
 * Returns only PENDING, unexpired offers belonging to the authenticated rider.
 */
ridersRouter.get(
  '/:id/offers',
  authenticate,
  requireRoles('RIDER', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.params.id;
    if (req.user!.role === 'RIDER' && req.user!.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view your own delivery offers');
    }

    const now = new Date();
    const pendingOffers = await prisma.riderOffer.findMany({
      where: {
        riderId,
        status: 'PENDING',
        expiresAt: { gt: now },
        order: {
          status: 'READY',
          assignment: null,
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        orderId: true,
      },
    });

    res.json({
      offers: pendingOffers.map((o) => ({
        offer_id: o.id,
        order_id: o.orderId,
      })),
    });
  })
);

/**
 * GET /api/riders/:id/offers/details - Extended offer metadata for the Rider Portal UI
 */
ridersRouter.get(
  '/:id/offers/details',
  authenticate,
  requireRoles('RIDER', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.params.id;
    if (req.user!.role === 'RIDER' && req.user!.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view your own delivery offers');
    }

    const offers = await prisma.riderOffer.findMany({
      where: {
        riderId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
        order: {
          status: 'READY',
          assignment: null,
        },
      },
      include: {
        order: {
          include: {
            restaurant: { select: { name: true, address: true, lat: true, lng: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({
      offers: offers.map((o) => ({
        offer_id: o.id,
        order_id: o.orderId,
        distance_km: o.distanceKm,
        surge_factor: o.surgeFactor,
        batch_order_id: o.batchOrderId,
        expires_at: o.expiresAt.toISOString(),
        restaurant_name: o.order.restaurant.name,
        restaurant_address: o.order.restaurant.address,
        restaurant_lat: o.order.restaurant.lat,
        restaurant_lng: o.order.restaurant.lng,
        delivery_address: o.order.deliveryAddress,
        delivery_lat: o.order.deliveryLat,
        delivery_lng: o.order.deliveryLng,
        order_total: Number(o.order.total),
      })),
    });
  })
);

/**
 * POST /api/riders/:id/offers/:offerId/accept
 * Fully transactional assignment with consistent SELECT ... FOR UPDATE locking (order -> rider),
 * DB clock expiration verification, atomic capacity check & increment, and idempotent retry handling.
 */
ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles('RIDER', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.params.id;
    const offerId = req.params.offerId;

    if (req.user!.role === 'RIDER' && req.user!.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only accept offers belonging to your account');
    }

    const offerLookup = await prisma.riderOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offerLookup) {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
    }
    if (offerLookup.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }

    const result = await prisma.$transaction(async (tx) => {
      // Acquire authoritative database clock timestamp once inside the transaction
      const clockRows = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS "now"`;
      const dbNow = clockRows[0].now;

      // Consistent lock ordering: Order -> Rider -> Offer
      const orderRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT "id", "status" FROM "Order" WHERE "id" = ${offerLookup.orderId} FOR UPDATE
      `;
      if (orderRows.length === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Associated order no longer exists');
      }
      const orderRow = orderRows[0];

      const riderRows = await tx.$queryRaw<
        Array<{ id: string; capacity: number; activeOrdersCount: number; isOnline: boolean }>
      >`
        SELECT "id", "capacity", "activeOrdersCount", "isOnline"
        FROM "Rider"
        WHERE "id" = ${riderId}
        FOR UPDATE
      `;
      if (riderRows.length === 0) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }
      const riderRow = riderRows[0];

      const offerRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: string;
          expiresAt: Date;
          distanceKm: number | null;
          batchOrderId: string | null;
        }>
      >`
        SELECT "id", "status", "expiresAt", "distanceKm", "batchOrderId"
        FROM "RiderOffer"
        WHERE "id" = ${offerId}
        FOR UPDATE
      `;
      const offerRow = offerRows[0];

      // Idempotent handling: if this exact offer was already accepted by this rider, return success
      if (offerRow.status === 'ACCEPTED') {
        const existingAssignment = await tx.riderAssignment.findUnique({
          where: { orderId: orderRow.id },
        });
        if (existingAssignment && existingAssignment.riderId === riderId) {
          const orderObj = await tx.order.findUniqueOrThrow({ where: { id: orderRow.id } });
          return { idempotent: true, assignment: existingAssignment, order: orderObj };
        }
      }

      if (offerRow.status !== 'PENDING') {
        metrics.inc('assignment_conflicts_total');
        throw new AppError(
          409,
          offerRow.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_UNAVAILABLE',
          `Offer is ${offerRow.status} and cannot be accepted`
        );
      }

      // Strictly enforce expiration against database NOW() even if delayed worker has not run yet
      if (new Date(offerRow.expiresAt).getTime() <= dbNow.getTime()) {
        await tx.riderOffer.update({
          where: { id: offerId },
          data: { status: 'EXPIRED', respondedAt: dbNow },
        });
        metrics.inc('assignment_conflicts_total');
        throw new AppError(409, 'OFFER_EXPIRED', 'This delivery offer has expired');
      }

      if (orderRow.status !== 'READY') {
        metrics.inc('assignment_conflicts_total');
        throw new AppError(
          409,
          'ORDER_NOT_READY',
          `Order is currently ${orderRow.status} and cannot be assigned`
        );
      }

      const existingOrderAssignment = await tx.riderAssignment.findUnique({
        where: { orderId: orderRow.id },
      });
      if (existingOrderAssignment) {
        metrics.inc('assignment_conflicts_total');
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider'
        );
      }

      // Atomic conditional capacity check & increment (also protected by PostgreSQL CHECK constraint)
      const capUpdate = await tx.$executeRaw`
        UPDATE "Rider"
        SET "activeOrdersCount" = "activeOrdersCount" + 1,
            "updatedAt" = NOW()
        WHERE "id" = ${riderId}
          AND "activeOrdersCount" < "capacity"
      `;
      if (capUpdate === 0) {
        metrics.inc('assignment_conflicts_total');
        throw new AppError(
          409,
          'RIDER_CAPACITY_EXCEEDED',
          `Rider has reached maximum capacity (${riderRow.capacity})`
        );
      }

      const assignment = await tx.riderAssignment.create({
        data: {
          orderId: orderRow.id,
          riderId,
          offerId,
          distanceToPickupKm: offerRow.distanceKm,
          batchedWithOrderId: offerRow.batchOrderId,
          assignedAt: dbNow,
        },
      });

      await tx.riderOffer.update({
        where: { id: offerId },
        data: { status: 'ACCEPTED', respondedAt: dbNow },
      });

      // Invalidate any competing pending offers on this order
      await tx.riderOffer.updateMany({
        where: {
          orderId: orderRow.id,
          id: { not: offerId },
          status: 'PENDING',
        },
        data: { status: 'CANCELLED', respondedAt: dbNow },
      });

      await tx.dispatchAttempt.create({
        data: {
          orderId: orderRow.id,
          attemptNumber: 1,
          radiusKm: env.DISPATCH_RADIUS_KM,
          selectedRiderId: riderId,
          offerId,
          status: 'ACCEPTED',
          reason: 'Rider accepted delivery offer',
        },
      });

      const orderObj = await tx.order.findUniqueOrThrow({ where: { id: orderRow.id } });
      return { idempotent: false, assignment, order: orderObj };
    }, { maxWait: 15000, timeout: 30000 });

    if (!result.idempotent) {
      metrics.inc('dispatch_assignments_total');
    }

    // Immediately invalidate idle-rider cache so the very next 5s GPS ping broadcasts live SSE updates
    const redis = getRedis();
    if (await ensureRedisConnected(redis)) {
      await redis.del(riderIdleKey(riderId)).catch(() => {});
    }

    const [riderProfile, restaurantProfile] = await Promise.all([
      prisma.rider.findUnique({
        where: { id: riderId },
        include: { user: { select: { name: true } } },
      }),
      prisma.restaurant.findUnique({
        where: { id: result.order.restaurantId },
        select: { lat: true, lng: true },
      }),
    ]);

    const riderLocation = await getFreshRiderLocation(riderId, riderProfile);
    const eta = calculateDeliveryEta({
      status: result.order.status,
      riderLat: riderLocation.lat,
      riderLng: riderLocation.lng,
      restaurantLat: restaurantProfile?.lat ?? null,
      restaurantLng: restaurantProfile?.lng ?? null,
      deliveryLat: result.order.deliveryLat,
      deliveryLng: result.order.deliveryLng,
      averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
    });

    await publishTrackingEvent(result.order.id, 'assignment', {
      order_id: result.order.id,
      status: result.order.status,
      rider_id: riderId,
      rider_name: riderProfile?.user?.name ?? null,
      rider_online: riderLocation.isOnline,
      last_seen_at: riderLocation.lastSeenAt,
      lat: riderLocation.lat,
      lng: riderLocation.lng,
      eta_seconds: eta.etaSeconds,
      distance_remaining_km: eta.distanceRemainingKm,
      assignment_id: result.assignment.id,
      updated_at: new Date().toISOString(),
    });

    res.status(200).json({
      id: result.order.id,
      status: result.order.status,
      total: Number(result.order.total),
      assignment_id: result.assignment.id,
      order_id: result.order.id,
      rider_id: riderId,
      offer_id: offerId,
      idempotent: result.idempotent,
    });
  })
);

/**
 * POST /api/riders/:id/offers/:offerId/reject
 */
ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRoles('RIDER', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const riderId = req.params.id;
    const offerId = req.params.offerId;
    if (req.user!.role === 'RIDER' && req.user!.riderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only reject your own offers');
    }

    const offer = await prisma.riderOffer.findUnique({ where: { id: offerId } });
    if (!offer || offer.riderId !== riderId) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_UNAVAILABLE', `Offer is already ${offer.status}`);
    }

    await prisma.riderOffer.update({
      where: { id: offerId },
      data: { status: 'REJECTED', respondedAt: new Date() },
    });

    // Immediately queue next candidate search
    await enqueueDispatchJob({
      orderId: offer.orderId,
      attemptNumber: offer.attemptNumber + 1,
      excludedRiderIds: [riderId],
    });

    res.json({ rejected: true, offer_id: offerId, order_id: offer.orderId });
  })
);
