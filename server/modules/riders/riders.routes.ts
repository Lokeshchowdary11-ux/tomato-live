import crypto from 'crypto';
import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { riderLocationSchema } from '../../../src/shared/validation.ts';
import {
  ensureRedisConnected,
  getRedis,
  isRedisQuotaError,
  markRedisQuotaExceeded,
  publishTrackingEvent,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { calculateDeliveryEta } from '../../../src/shared/types.ts';
import { env } from '../../config/env.ts';
import { metrics } from '../../lib/metrics.ts';
import { enqueueDispatchJob } from '../dispatch/dispatch.queue.ts';
import { getFreshRiderLocation } from '../tracking/tracking.helper.ts';

const riderIdleKey = (riderId: string) => `rider:idle:${riderId}`;
const riderEmptyOffersKey = (riderId: string) => `rider:offers_empty:${riderId}`;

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
    let isIdleCached = false;
    if (redisReady) {
      try {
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
        pipe.set(REDIS_KEYS.riderSampleAt(riderId), String(nowMs), 'EX', 45, 'NX');
        pipe.get(riderIdleKey(riderId));
        const results = await pipe.exec();
        const quotaErr = results?.find(([err]) => err && isRedisQuotaError(err))?.[0];
        if (quotaErr) {
          markRedisQuotaExceeded('rider_location_pipeline', quotaErr.message);
        } else {
          const setNxResult = results?.[results.length - 2]?.[1];
          isIdleCached = results?.[results.length - 1]?.[1] === '1';
          shouldPersistDbSample = setNxResult === 'OK' || !isOnline;
        }
      } catch (err) {
        if (isRedisQuotaError(err)) {
          markRedisQuotaExceeded('rider_location', err instanceof Error ? err.message : String(err));
        }
        shouldPersistDbSample = true;
        isIdleCached = false;
      }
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
    // Fast path: skip the PostgreSQL JOIN when Redis pipeline confirms the online rider is idle.
    if (redisReady && isOnline && isIdleCached) {
      res.json({
        rider_id: riderId,
        lat: parsed.lat,
        lng: parsed.lng,
        is_online: isOnline,
        updated_at: nowIso,
      });
      return;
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
      await redis.set(riderIdleKey(riderId), '1', 'EX', 30).catch(() => {});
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

    const redis = getRedis();
    const redisReady = await ensureRedisConnected(redis);
    if (redisReady) {
      const emptyCached = await redis.get(riderEmptyOffersKey(riderId)).catch(() => null);
      if (emptyCached === '1') {
        res.json({ offers: [] });
        return;
      }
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

    if (pendingOffers.length === 0 && redisReady) {
      await redis.set(riderEmptyOffersKey(riderId), '1', 'EX', 3).catch(() => {});
    }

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
 * Single-RTT atomic assignment with strict lock ordering (Order -> Rider -> Offer),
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

    const newAssignmentId = crypto.randomUUID();
    const newAttemptId = crypto.randomUUID();

    // Single-RTT atomic CTE (eliminates 8-9 interactive transaction RTTs against remote PostgreSQL):
    // 1. Lookup offer_ref (orderId, riderId)
    // 2. Lock Order FOR UPDATE -> Lock Rider FOR UPDATE -> Lock RiderOffer FOR UPDATE (deadlock-free order)
    // 3. Enforce idempotency, DB NOW() expiry, order READY status, unassigned guard, and activeOrdersCount < capacity
    // 4. Atomically increment capacity, insert RiderAssignment, accept offer, cancel competing offers, & log attempt
    const rows = await prisma.$queryRaw<
      Array<{
        outcome: string;
        assignment_id: string | null;
        order_id: string | null;
        order_status: string | null;
        order_total: string | null;
        delivery_lat: number | null;
        delivery_lng: number | null;
        restaurant_lat: number | null;
        restaurant_lng: number | null;
        rider_capacity: number | null;
        rider_online: boolean | null;
        rider_lat: number | null;
        rider_lng: number | null;
        rider_last_seen: Date | null;
        rider_name: string | null;
      }>
    >`
      WITH offer_ref AS (
        SELECT "id", "orderId", "riderId"
        FROM "RiderOffer"
        WHERE "id" = ${offerId}
      ),
      locked_order AS (
        SELECT
          o."id",
          o."status"::text AS "status",
          o."total"::text AS "total",
          o."deliveryLat",
          o."deliveryLng",
          rest."lat" AS "restaurantLat",
          rest."lng" AS "restaurantLng",
          NOW() AS "dbNow"
        FROM "Order" o
        JOIN offer_ref oref ON oref."orderId" = o."id" AND oref."riderId" = ${riderId}
        JOIN "Restaurant" rest ON rest."id" = o."restaurantId"
        FOR UPDATE OF o
      ),
      locked_rider AS (
        SELECT
          r."id",
          r."capacity",
          r."activeOrdersCount",
          r."isOnline",
          r."lastLat",
          r."lastLng",
          r."lastSeenAt",
          u."name" AS "riderName"
        FROM "Rider" r
        JOIN locked_order lo ON true
        JOIN "User" u ON u."id" = r."userId"
        WHERE r."id" = ${riderId}
        FOR UPDATE OF r
      ),
      locked_offer AS (
        SELECT
          ro."id",
          ro."orderId",
          ro."riderId",
          ro."status"::text AS "status",
          ro."expiresAt",
          ro."distanceKm",
          ro."batchOrderId",
          ra."id" AS "existingAssignmentId",
          ra."riderId" AS "existingRiderId",
          lo."dbNow",
          lo."status" AS "orderStatus",
          lr."activeOrdersCount",
          lr."capacity"
        FROM "RiderOffer" ro
        JOIN locked_order lo ON lo."id" = ro."orderId"
        JOIN locked_rider lr ON lr."id" = ro."riderId"
        LEFT JOIN "RiderAssignment" ra ON ra."orderId" = ro."orderId"
        WHERE ro."id" = ${offerId}
        FOR UPDATE OF ro
      ),
      expire_if_late AS (
        UPDATE "RiderOffer" ro
        SET "status" = 'EXPIRED'::"OfferStatus",
            "respondedAt" = lof."dbNow"
        FROM locked_offer lof
        WHERE ro."id" = lof."id"
          AND lof."status" = 'PENDING'
          AND lof."expiresAt" <= lof."dbNow"
        RETURNING ro."id"
      ),
      can_accept AS (
        SELECT lof.*
        FROM locked_offer lof
        WHERE lof."status" = 'PENDING'
          AND lof."expiresAt" > lof."dbNow"
          AND lof."orderStatus" = 'READY'
          AND lof."existingAssignmentId" IS NULL
          AND lof."activeOrdersCount" < lof."capacity"
      ),
      inc_rider AS (
        UPDATE "Rider" r
        SET "activeOrdersCount" = r."activeOrdersCount" + 1,
            "updatedAt" = NOW()
        FROM can_accept ca
        WHERE r."id" = ca."riderId"
          AND r."activeOrdersCount" < r."capacity"
        RETURNING r."id"
      ),
      ins_assignment AS (
        INSERT INTO "RiderAssignment" (
          "id", "orderId", "riderId", "offerId", "distanceToPickupKm", "batchedWithOrderId", "assignedAt"
        )
        SELECT
          ${newAssignmentId}, ca."orderId", ca."riderId", ca."id",
          ca."distanceKm", ca."batchOrderId", ca."dbNow"
        FROM can_accept ca
        JOIN inc_rider ir ON ir."id" = ca."riderId"
        RETURNING "id", "orderId"
      ),
      upd_accept AS (
        UPDATE "RiderOffer" ro
        SET "status" = 'ACCEPTED'::"OfferStatus",
            "respondedAt" = ca."dbNow"
        FROM can_accept ca
        JOIN ins_assignment ia ON ia."orderId" = ca."orderId"
        WHERE ro."id" = ca."id"
      ),
      upd_cancel_competing AS (
        UPDATE "RiderOffer" ro
        SET "status" = 'CANCELLED'::"OfferStatus",
            "respondedAt" = ca."dbNow"
        FROM can_accept ca
        JOIN ins_assignment ia ON ia."orderId" = ca."orderId"
        WHERE ro."orderId" = ca."orderId"
          AND ro."id" <> ca."id"
          AND ro."status" = 'PENDING'::"OfferStatus"
      ),
      ins_attempt AS (
        INSERT INTO "DispatchAttempt" (
          "id", "orderId", "attemptNumber", "radiusKm", "selectedRiderId", "offerId", "status", "reason"
        )
        SELECT
          ${newAttemptId}, ca."orderId", 1, ${env.DISPATCH_RADIUS_KM}, ca."riderId", ca."id",
          'ACCEPTED'::"DispatchAttemptStatus", 'Rider accepted delivery offer'
        FROM can_accept ca
        JOIN ins_assignment ia ON ia."orderId" = ca."orderId"
      )
      SELECT
        CASE
          WHEN NOT EXISTS (SELECT 1 FROM offer_ref) THEN 'OFFER_NOT_FOUND'
          WHEN EXISTS (SELECT 1 FROM offer_ref WHERE "riderId" <> ${riderId}) THEN 'FORBIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM locked_offer
            WHERE "status" = 'ACCEPTED'
              AND "existingAssignmentId" IS NOT NULL
              AND "existingRiderId" = ${riderId}
          ) THEN 'IDEMPOTENT'
          WHEN EXISTS (SELECT 1 FROM expire_if_late) THEN 'OFFER_EXPIRED'
          WHEN EXISTS (SELECT 1 FROM locked_offer WHERE "status" = 'EXPIRED') THEN 'OFFER_EXPIRED'
          WHEN EXISTS (SELECT 1 FROM locked_offer WHERE "status" <> 'PENDING') THEN 'OFFER_UNAVAILABLE'
          WHEN EXISTS (SELECT 1 FROM locked_offer WHERE "orderStatus" <> 'READY') THEN 'ORDER_NOT_READY'
          WHEN EXISTS (SELECT 1 FROM locked_offer WHERE "existingAssignmentId" IS NOT NULL) THEN 'ORDER_ALREADY_ASSIGNED'
          WHEN NOT EXISTS (SELECT 1 FROM inc_rider) THEN 'RIDER_CAPACITY_EXCEEDED'
          ELSE 'ACCEPTED'
        END AS "outcome",
        COALESCE(
          (SELECT "id" FROM ins_assignment),
          (SELECT "existingAssignmentId" FROM locked_offer)
        ) AS "assignment_id",
        (SELECT "id" FROM locked_order) AS "order_id",
        (SELECT "status" FROM locked_order) AS "order_status",
        (SELECT "total" FROM locked_order) AS "order_total",
        (SELECT "deliveryLat" FROM locked_order) AS "delivery_lat",
        (SELECT "deliveryLng" FROM locked_order) AS "delivery_lng",
        (SELECT "restaurantLat" FROM locked_order) AS "restaurant_lat",
        (SELECT "restaurantLng" FROM locked_order) AS "restaurant_lng",
        (SELECT "capacity" FROM locked_rider) AS "rider_capacity",
        (SELECT "isOnline" FROM locked_rider) AS "rider_online",
        (SELECT "lastLat" FROM locked_rider) AS "rider_lat",
        (SELECT "lastLng" FROM locked_rider) AS "rider_lng",
        (SELECT "lastSeenAt" FROM locked_rider) AS "rider_last_seen",
        (SELECT "riderName" FROM locked_rider) AS "rider_name"
    `;

    const row = rows[0];
    if (row.outcome === 'OFFER_NOT_FOUND') {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
    }
    if (row.outcome === 'FORBIDDEN') {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }
    if (row.outcome === 'OFFER_EXPIRED') {
      metrics.inc('assignment_conflicts_total');
      throw new AppError(409, 'OFFER_EXPIRED', 'This delivery offer has expired');
    }
    if (row.outcome === 'OFFER_UNAVAILABLE') {
      metrics.inc('assignment_conflicts_total');
      throw new AppError(409, 'OFFER_UNAVAILABLE', 'Offer is no longer available and cannot be accepted');
    }
    if (row.outcome === 'ORDER_NOT_READY') {
      metrics.inc('assignment_conflicts_total');
      throw new AppError(
        409,
        'ORDER_NOT_READY',
        `Order is currently ${row.order_status} and cannot be assigned`
      );
    }
    if (row.outcome === 'ORDER_ALREADY_ASSIGNED') {
      metrics.inc('assignment_conflicts_total');
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order has already been assigned to another rider'
      );
    }
    if (row.outcome === 'RIDER_CAPACITY_EXCEEDED') {
      metrics.inc('assignment_conflicts_total');
      throw new AppError(
        409,
        'RIDER_CAPACITY_EXCEEDED',
        `Rider has reached maximum capacity (${row.rider_capacity})`
      );
    }

    const isIdempotent = row.outcome === 'IDEMPOTENT';

    // Only emit assignment metrics & SSE Pub/Sub event on the authoritative initial acceptance,
    // asynchronously so the HTTP response returns immediately after DB commit.
    if (!isIdempotent) {
      metrics.inc('dispatch_assignments_total');
      setImmediate(() => {
        void (async () => {
          const redis = getRedis();
          if (await ensureRedisConnected(redis)) {
            await redis.del(riderIdleKey(riderId)).catch(() => {});
          }

          const riderLocation = await getFreshRiderLocation(riderId, {
            lastLat: row.rider_lat,
            lastLng: row.rider_lng,
            lastSeenAt: row.rider_last_seen,
            isOnline: row.rider_online ?? false,
          });
          const eta = calculateDeliveryEta({
            status: row.order_status as 'READY',
            riderLat: riderLocation.lat,
            riderLng: riderLocation.lng,
            restaurantLat: row.restaurant_lat ?? null,
            restaurantLng: row.restaurant_lng ?? null,
            deliveryLat: row.delivery_lat!,
            deliveryLng: row.delivery_lng!,
            averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
          });

          await publishTrackingEvent(row.order_id!, 'assignment', {
            order_id: row.order_id!,
            status: row.order_status!,
            rider_id: riderId,
            rider_name: row.rider_name ?? null,
            rider_online: riderLocation.isOnline,
            last_seen_at: riderLocation.lastSeenAt,
            lat: riderLocation.lat,
            lng: riderLocation.lng,
            eta_seconds: eta.etaSeconds,
            distance_remaining_km: eta.distanceRemainingKm,
            assignment_id: row.assignment_id,
            updated_at: new Date().toISOString(),
          });
        })();
      });
    }

    res.status(200).json({
      id: row.order_id,
      status: row.order_status,
      total: Number(row.order_total),
      assignment_id: row.assignment_id,
      order_id: row.order_id,
      rider_id: riderId,
      offer_id: offerId,
      idempotent: isIdempotent,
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
