import crypto from 'crypto';
import { Worker, type Job } from 'bullmq';
import { prisma } from '../../lib/prisma.ts';
import {
  getBullMQConnectionOptions,
  getRedis,
  ensureRedisConnected,
  checkRedisHealth,
  inspectRedisPolicyAndMemory,
  isRedisQuotaCoolingDown,
  isRedisQuotaError,
  markRedisQuotaExceeded,
  publishTrackingEvent,
  redactRedisError,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { env } from '../../config/env.ts';
import { isUniqueConstraintError } from '../../lib/errors.ts';
import { logger } from '../../lib/logger.ts';
import { metrics } from '../../lib/metrics.ts';
import { haversineKm } from '../../../src/shared/types.ts';
import {
  QUEUE_NAMES,
  enqueueDispatchJob,
  enqueueOfferExpiryJob,
  relayPendingOutboxEvents,
  type DispatchJobData,
  type OfferExpiryJobData,
} from './dispatch.queue.ts';

interface GeoCandidate {
  riderId: string;
  distanceKm: number;
  lastSeenMs: number;
  isOnline: boolean;
}

interface EligibleRiderRow {
  id: string;
  capacity: number;
  activeOrdersCount: number;
  pendingOffersCount: number;
  activeOrderId: string | null;
  activePickupLat: number | null;
  activePickupLng: number | null;
  activeDropLat: number | null;
  activeDropLng: number | null;
}

const surgeCache = new Map<string, { openReadyCount: number; expiresAtMs: number }>();

/**
 * Queries Redis GEOSEARCH for riders near (lat, lng) within radiusKm,
 * filtering out offline riders (last ping > RIDER_OFFLINE_SECONDS ago).
 */
async function findNearbyOnlineRidersFromRedis(
  lat: number,
  lng: number,
  radiusKm: number
): Promise<GeoCandidate[]> {
  if (isRedisQuotaCoolingDown()) return [];
  const redis = getRedis();
  const ready = await ensureRedisConnected(redis);
  if (!ready) return [];

  let raw: Array<[string, string]> | null = null;
  let metaResults: Array<[Error | null, unknown]> | null = null;
  try {
    raw = (await redis.call(
      'GEOSEARCH',
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'WITHDIST',
      'COUNT',
      '100'
    )) as Array<[string, string]> | null;

    if (!raw || raw.length === 0) return [];

    const pipe = redis.pipeline();
    for (const [riderId] of raw) {
      pipe.hmget(REDIS_KEYS.riderMeta(riderId), 'lastSeenMs', 'online');
    }
    metaResults = await pipe.exec();
  } catch (err) {
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded('worker_geosearch', err instanceof Error ? err.message : String(err));
    }
    return [];
  }
  const nowMs = Date.now();
  const offlineThresholdMs = env.RIDER_OFFLINE_SECONDS * 1000;

  const candidates: GeoCandidate[] = [];
  raw.forEach(([riderId, distStr], idx) => {
    const vals = (metaResults?.[idx]?.[1] ?? []) as Array<string | null>;
    const lastSeenMs = Number(vals[0] || 0);
    const isOnline = vals[1] !== '0';
    if (!isOnline) return;
    if (lastSeenMs === 0 || nowMs - lastSeenMs > offlineThresholdMs) return;

    candidates.push({
      riderId,
      distanceKm: Number(parseFloat(distStr).toFixed(3)),
      lastSeenMs,
      isOnline,
    });
  });

  return candidates;
}

/**
 * Computes geographic surge factor (demand-to-available-capacity ratio) with a 2-second zone cache
 * to avoid redundant COUNT(*) queries during burst dispatch.
 */
async function computeZoneSurgeFactor(
  lat: number,
  lng: number,
  availableCapacity: number
): Promise<number> {
  if (availableCapacity <= 0) return 2.0;

  const cellKey = `${lat.toFixed(1)}:${lng.toFixed(1)}`;
  const nowMs = Date.now();
  const cached = surgeCache.get(cellKey);
  let openReadyCount: number;

  if (cached && cached.expiresAtMs > nowMs) {
    openReadyCount = cached.openReadyCount;
  } else {
    openReadyCount = await prisma.order.count({
      where: {
        status: 'READY',
        assignment: null,
        restaurant: {
          lat: { gte: lat - 0.05, lte: lat + 0.05 },
          lng: { gte: lng - 0.05, lte: lng + 0.05 },
        },
      },
    });
    surgeCache.set(cellKey, { openReadyCount, expiresAtMs: nowMs + 5000 });
  }

  const ratio = openReadyCount / availableCapacity;
  return Number(Math.max(1.0, Math.min(2.5, 1 + Math.max(0, ratio - 0.5) * 0.5)).toFixed(2));
}

/**
 * Checks if an existing active order on a rider (capacity=2) is route-compatible for batching.
 */
function isBatchCompatible(
  activePickupLat: number,
  activePickupLng: number,
  activeDropLat: number,
  activeDropLng: number,
  newPickupLat: number,
  newPickupLng: number,
  newDropLat: number,
  newDropLng: number
): boolean {
  const pickupGap = haversineKm(activePickupLat, activePickupLng, newPickupLat, newPickupLng);
  const dropGap = haversineKm(activeDropLat, activeDropLng, newDropLat, newDropLng);
  return pickupGap <= 1.5 && dropGap <= 2.0;
}

export async function processDispatchJob(job: Job<DispatchJobData>): Promise<void> {
  const startedAt = Date.now();
  const { orderId, attemptNumber } = job.data;
  const radiusKm = job.data.radiusKm ?? env.DISPATCH_RADIUS_KM;
  const excludedIds = new Set(job.data.excludedRiderIds ?? []);

  // Single DB query for order, restaurant coordinates, assignment check, and past/pending offers
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      readyAt: true,
      deliveryLat: true,
      deliveryLng: true,
      restaurant: { select: { lat: true, lng: true } },
      assignment: { select: { id: true } },
      offers: {
        where: { status: { in: ['PENDING', 'EXPIRED', 'REJECTED'] } },
        select: { id: true, riderId: true, status: true, expiresAt: true },
      },
    },
  });

  if (!order) {
    logger.info('dispatch_order_not_found', { orderId, jobId: job.id });
    return;
  }

  // Stop dispatching if no longer READY or already assigned (idempotent protection against duplicate jobs)
  if (order.status !== 'READY' || order.assignment) {
    logger.info('dispatch_skipped_ineligible', {
      orderId,
      status: order.status,
      alreadyAssigned: Boolean(order.assignment),
    });
    return;
  }

  const nowMs = Date.now();
  const existingPendingOffer = order.offers.find(
    (o) => o.status === 'PENDING' && o.expiresAt.getTime() > nowMs
  );
  if (existingPendingOffer) {
    logger.info('dispatch_skipped_active_offer_exists', {
      orderId,
      offerId: existingPendingOffer.id,
    });
    return;
  }

  for (const po of order.offers) {
    if (po.status === 'EXPIRED' || po.status === 'REJECTED') {
      excludedIds.add(po.riderId);
    }
  }

  const nearby = await findNearbyOnlineRidersFromRedis(
    order.restaurant.lat,
    order.restaurant.lng,
    radiusKm
  );

  const filteredIds = nearby
    .map((c) => c.riderId)
    .filter((id) => !excludedIds.has(id));

  // Authoritative capacity & online check in PostgreSQL via single lean parameterized query
  const offlineCutoff = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000);
  const rawRiderRows = filteredIds.length
    ? await prisma.$queryRaw<EligibleRiderRow[]>`
        SELECT
          r."id",
          r."capacity",
          r."activeOrdersCount",
          (
            SELECT COUNT(*)::int
            FROM "RiderOffer" ro
            WHERE ro."riderId" = r."id"
              AND ro."status" = 'PENDING'
              AND ro."expiresAt" > NOW()
          ) AS "pendingOffersCount",
          ao."id" AS "activeOrderId",
          arest."lat" AS "activePickupLat",
          arest."lng" AS "activePickupLng",
          ao."deliveryLat" AS "activeDropLat",
          ao."deliveryLng" AS "activeDropLng"
        FROM "Rider" r
        LEFT JOIN "RiderAssignment" ra ON ra."riderId" = r."id" AND ra."releasedAt" IS NULL
        LEFT JOIN "Order" ao ON ao."id" = ra."orderId"
        LEFT JOIN "Restaurant" arest ON arest."id" = ao."restaurantId"
        WHERE r."id" = ANY(${filteredIds}::text[])
          AND r."isOnline" = true
          AND r."lastSeenAt" >= ${offlineCutoff}
          AND r."activeOrdersCount" < r."capacity"
      `
    : [];

  // Deduplicate rows if a rider with capacity > 2 has multiple active assignments
  const riderMap = new Map<
    string,
    {
      id: string;
      capacity: number;
      activeOrdersCount: number;
      pendingOffersCount: number;
      activeAssignments: Array<{
        orderId: string;
        pickupLat: number;
        pickupLng: number;
        dropLat: number;
        dropLng: number;
      }>;
    }
  >();

  for (const row of rawRiderRows) {
    let entry = riderMap.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        capacity: row.capacity,
        activeOrdersCount: row.activeOrdersCount,
        pendingOffersCount: row.pendingOffersCount,
        activeAssignments: [],
      };
      riderMap.set(row.id, entry);
    }
    if (
      row.activeOrderId &&
      row.activePickupLat != null &&
      row.activePickupLng != null &&
      row.activeDropLat != null &&
      row.activeDropLng != null
    ) {
      entry.activeAssignments.push({
        orderId: row.activeOrderId,
        pickupLat: row.activePickupLat,
        pickupLng: row.activePickupLng,
        dropLat: row.activeDropLat,
        dropLng: row.activeDropLng,
      });
    }
  }

  const distanceMap = new Map(nearby.map((c) => [c.riderId, c.distanceKm]));

  const rankedCandidates = Array.from(riderMap.values())
    .map((rider) => {
      const distanceKm = distanceMap.get(rider.id) ?? 999;
      let batchOrderId: string | null = null;
      let compatible = true;

      if (rider.activeOrdersCount > 0 && rider.activeAssignments.length > 0) {
        const active = rider.activeAssignments[0];
        compatible = isBatchCompatible(
          active.pickupLat,
          active.pickupLng,
          active.dropLat,
          active.dropLng,
          order.restaurant.lat,
          order.restaurant.lng,
          order.deliveryLat,
          order.deliveryLng
        );
        if (compatible) {
          batchOrderId = active.orderId;
        }
      }

      // Secondary scoring balances nearest proximity with active pending offer fairness
      const effectiveScore =
        distanceKm + rider.pendingOffersCount * 0.4 + rider.activeOrdersCount * 0.25;

      return {
        rider,
        distanceKm,
        effectiveScore,
        batchOrderId,
        compatible,
      };
    })
    .filter((c) => c.compatible)
    .sort((a, b) => a.effectiveScore - b.effectiveScore);

  const totalRemainingCap = rankedCandidates.reduce(
    (sum, c) => sum + (c.rider.capacity - c.rider.activeOrdersCount),
    0
  );
  const surgeFactor = await computeZoneSurgeFactor(
    order.restaurant.lat,
    order.restaurant.lng,
    totalRemainingCap
  );

  if (rankedCandidates.length === 0) {
    const latencyMs = Date.now() - startedAt;
    await prisma.dispatchAttempt.create({
      data: {
        orderId,
        attemptNumber,
        radiusKm,
        candidatesSeen: nearby.length,
        status: 'NO_RIDER_FOUND',
        latencyMs,
        reason: `No eligible online rider with available capacity within ${radiusKm} km`,
        jobId: job.id ?? null,
      },
    });

    // Controlled radius expansion and retry backoff (max 12 attempts)
    if (attemptNumber < 12) {
      const nextRadius = Math.min(env.MAX_DISPATCH_RADIUS_KM, radiusKm + 2.5);
      const retryDelayMs = Math.min(30000, 2000 * attemptNumber);
      await enqueueDispatchJob(
        {
          orderId,
          attemptNumber: attemptNumber + 1,
          radiusKm: nextRadius,
          // Reset exclusion list once radius reaches max so recovered riders can be re-evaluated
          excludedRiderIds: nextRadius >= env.MAX_DISPATCH_RADIUS_KM ? [] : Array.from(excludedIds),
        },
        retryDelayMs
      );
    }
    return;
  }

  const chosen = rankedCandidates[0];
  const expiresAt = new Date(Date.now() + env.OFFER_TIMEOUT_SECONDS * 1000);
  const offerId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const reasonText = chosen.batchOrderId
    ? `Batched offer sent to nearest eligible rider (${chosen.distanceKm} km)`
    : `Offer sent to nearest eligible rider (${chosen.distanceKm} km)`;

  // Atomically lock Order -> expire stale pending offers -> insert RiderOffer & DispatchAttempt in 1 DB RTT
  let createdOfferId: string | null = null;
  try {
    const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
      WITH locked_order AS (
        SELECT "id"
        FROM "Order"
        WHERE "id" = ${orderId}
          AND "status" = 'READY'
        FOR UPDATE
      ),
      expire_stale AS (
        UPDATE "RiderOffer"
        SET "status" = 'EXPIRED', "respondedAt" = NOW()
        FROM locked_order
        WHERE "RiderOffer"."orderId" = locked_order."id"
          AND "RiderOffer"."status" = 'PENDING'
          AND "RiderOffer"."expiresAt" <= NOW()
        RETURNING "RiderOffer"."id"
      ),
      guard AS (
        SELECT lo."id" AS "orderId"
        FROM locked_order lo
        WHERE (SELECT COUNT(*) FROM expire_stale) >= 0
          AND NOT EXISTS (SELECT 1 FROM "RiderAssignment" ra WHERE ra."orderId" = lo."id")
          AND NOT EXISTS (
            SELECT 1 FROM "RiderOffer" ro
            WHERE ro."orderId" = lo."id" AND ro."status" = 'PENDING' AND ro."expiresAt" > NOW()
          )
      ),
      ins_offer AS (
        INSERT INTO "RiderOffer" (
          "id", "orderId", "riderId", "status", "distanceKm", "surgeFactor",
          "attemptNumber", "batchOrderId", "expiresAt", "jobId"
        )
        SELECT
          ${offerId}, g."orderId", ${chosen.rider.id}, 'PENDING'::"OfferStatus",
          ${chosen.distanceKm}, ${surgeFactor}, ${attemptNumber},
          ${chosen.batchOrderId}, ${expiresAt}, ${job.id ?? null}
        FROM guard g
        RETURNING "id"
      ),
      ins_attempt AS (
        INSERT INTO "DispatchAttempt" (
          "id", "orderId", "attemptNumber", "radiusKm", "candidatesSeen",
          "selectedRiderId", "offerId", "status", "latencyMs", "reason", "jobId"
        )
        SELECT
          ${attemptId}, ${orderId}, ${attemptNumber}, ${radiusKm}, ${nearby.length},
          ${chosen.rider.id}, io."id", 'OFFER_CREATED'::"DispatchAttemptStatus",
          ${Date.now() - startedAt}, ${reasonText}, ${job.id ?? null}
        FROM ins_offer io
      )
      SELECT "id" FROM ins_offer
    `;
    createdOfferId = inserted[0]?.id ?? null;
  } catch (err) {
    // Handle partial unique index collision cleanly (Prisma $queryRaw wraps PG 23505 in P2010)
    if (isUniqueConstraintError(err)) {
      logger.info('dispatch_concurrent_offer_deduped', { orderId, jobId: job.id });
      return;
    }
    throw err;
  }

  if (!createdOfferId) {
    return;
  }

  const dispatchLatencyMs = Date.now() - order.readyAt!.getTime();
  metrics.inc('dispatch_offers_created_total');
  metrics.observeDispatchLatency(dispatchLatencyMs);

  // Schedule durable delayed expiry job synchronously; fire-and-forget cache clear & SSE publish
  const redisClient = getRedis();
  void publishTrackingEvent(orderId, 'status', {
    order_id: orderId,
    status: 'READY',
    offer_id: createdOfferId,
    offer_expires_at: expiresAt.toISOString(),
    updated_at: new Date().toISOString(),
  });
  void ensureRedisConnected(redisClient).then((ok) =>
    ok ? redisClient.del(`rider:offers_empty:${chosen.rider.id}`).catch(() => {}) : Promise.resolve()
  );
  await enqueueOfferExpiryJob(
    {
      offerId: createdOfferId,
      orderId,
      riderId: chosen.rider.id,
      attemptNumber,
    },
    env.OFFER_TIMEOUT_SECONDS
  );

  logger.info('dispatch_offer_created', {
    orderId,
    offerId: createdOfferId,
    riderId: chosen.rider.id,
    distanceKm: chosen.distanceKm,
    attemptNumber,
    dispatchLatencyMs,
  });
}

export async function processOfferExpiryJob(job: Job<OfferExpiryJobData>): Promise<void> {
  const { offerId, orderId, riderId, attemptNumber } = job.data;

  const expired = await prisma.$transaction(async (tx) => {
    const offer = await tx.riderOffer.findUnique({ where: { id: offerId } });
    if (!offer || offer.status !== 'PENDING') {
      return false;
    }

    await tx.riderOffer.update({
      where: { id: offerId },
      data: {
        status: 'EXPIRED',
        respondedAt: new Date(),
      },
    });

    await tx.dispatchAttempt.create({
      data: {
        orderId,
        attemptNumber,
        radiusKm: env.DISPATCH_RADIUS_KM,
        selectedRiderId: riderId,
        offerId,
        status: 'EXPIRED',
        reason: `Offer expired after ${env.OFFER_TIMEOUT_SECONDS}s without acceptance`,
        jobId: job.id ?? null,
      },
    });

    return true;
  }, { maxWait: 15000, timeout: 30000 });

  if (!expired) {
    return;
  }

  logger.info('dispatch_offer_expired', { offerId, orderId, riderId, attemptNumber });

  // Re-dispatch to the next eligible rider if order is still READY & unassigned
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { status: true, assignment: { select: { id: true } } },
  });
  if (order && order.status === 'READY' && !order.assignment) {
    await enqueueDispatchJob({
      orderId,
      attemptNumber: attemptNumber + 1,
      radiusKm: env.DISPATCH_RADIUS_KM,
      excludedRiderIds: [riderId],
    });
  }
}

export interface StartedWorkers {
  dispatchWorker: Worker<DispatchJobData>;
  expiryWorker: Worker<OfferExpiryJobData>;
  outboxTimer: NodeJS.Timeout;
  stop: () => Promise<void>;
}

export interface DispatchWorkerStatus {
  running: boolean;
  pausedForQuota: boolean;
  lastRecoveryAt: string | null;
  lastRecoveredOrders: number;
  lastRecoveredOffers: number;
  lastRelayedOutbox: number;
  lastError: string | null;
}

const workerStatus: DispatchWorkerStatus = {
  running: false,
  pausedForQuota: false,
  lastRecoveryAt: null,
  lastRecoveredOrders: 0,
  lastRecoveredOffers: 0,
  lastRelayedOutbox: 0,
  lastError: null,
};

export function getDispatchWorkerStatus(): DispatchWorkerStatus {
  return { ...workerStatus };
}

export function startDispatchWorkers(): StartedWorkers {
  const connection = getBullMQConnectionOptions();

  const dispatchWorker = new Worker<DispatchJobData>(QUEUE_NAMES.dispatch, processDispatchJob, {
    connection,
    concurrency: 50,
    stalledInterval: 120000,
    drainDelay: 30,
  });

  const expiryWorker = new Worker<OfferExpiryJobData>(
    QUEUE_NAMES.offerExpiry,
    processOfferExpiryJob,
    {
      connection,
      concurrency: 30,
      stalledInterval: 120000,
      drainDelay: 30,
    }
  );

  workerStatus.running = true;
  workerStatus.pausedForQuota = false;
  workerStatus.lastError = null;

  let workersPausedForQuota = false;
  let quotaResumeTimer: NodeJS.Timeout | null = null;
  let stopped = false;

  const scheduleQuotaResumeCheck = () => {
    if (stopped || quotaResumeTimer) return;
    quotaResumeTimer = setTimeout(async () => {
      quotaResumeTimer = null;
      if (stopped || !workersPausedForQuota) return;
      const health = await checkRedisHealth();
      if (health.ok) {
        workersPausedForQuota = false;
        workerStatus.pausedForQuota = false;
        workerStatus.lastError = null;
        dispatchWorker.resume();
        expiryWorker.resume();
        logger.info('dispatch_workers_resumed_after_redis_recovery');
        void recoverPendingDispatchState();
      } else {
        workerStatus.lastError = health.error ? redactRedisError(health.error) : 'Redis unavailable';
        scheduleQuotaResumeCheck();
      }
    }, 60000);
  };

  const handleWorkerRedisError = (workerName: string, err: Error) => {
    const safeMsg = redactRedisError(err.message);
    workerStatus.lastError = safeMsg;
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded(workerName, err.message);
      if (!workersPausedForQuota) {
        workersPausedForQuota = true;
        workerStatus.pausedForQuota = true;
        void Promise.allSettled([dispatchWorker.pause(), expiryWorker.pause()]);
        scheduleQuotaResumeCheck();
      }
      return;
    }
    logger.warn(`${workerName}_error`, { error: safeMsg });
  };

  dispatchWorker.on('error', (err) => handleWorkerRedisError('dispatch_worker', err));
  expiryWorker.on('error', (err) => handleWorkerRedisError('expiry_worker', err));

  dispatchWorker.on('failed', (job, err) => {
    logger.error('dispatch_worker_job_failed', {
      jobId: job?.id,
      orderId: job?.data?.orderId,
      error: redactRedisError(err.message),
    });
  });

  expiryWorker.on('failed', (job, err) => {
    logger.error('expiry_worker_job_failed', {
      jobId: job?.id,
      offerId: job?.data?.offerId,
      error: redactRedisError(err.message),
    });
  });

  let isRecovering = false;
  const recoverPendingDispatchState = async () => {
    if (isRecovering || workersPausedForQuota || isRedisQuotaCoolingDown()) return;
    isRecovering = true;
    try {
      const policyInfo = await inspectRedisPolicyAndMemory();
      if (policyInfo.evictionPolicy && policyInfo.evictionPolicy !== 'noeviction') {
        logger.warn('redis_eviction_policy_warning', {
          evictionPolicy: policyInfo.evictionPolicy,
          recommended: 'noeviction',
          usedMemory: policyInfo.usedMemoryHuman,
          maxMemory: policyInfo.maxMemoryHuman,
        });
      } else if (policyInfo.evictionPolicy) {
        logger.info('redis_policy_verified', {
          evictionPolicy: policyInfo.evictionPolicy,
          usedMemory: policyInfo.usedMemoryHuman,
          maxMemory: policyInfo.maxMemoryHuman,
          connectedClients: policyInfo.connectedClients,
        });
      }

      const relayed = await relayPendingOutboxEvents(100);

      // Recover READY unassigned orders whose OutboxEvent may have been published to a previous Redis instance
      const orphanedOrders = await prisma.order.findMany({
        where: {
          status: 'READY',
          assignment: { is: null },
          offers: {
            none: {
              status: 'PENDING',
              expiresAt: { gt: new Date() },
            },
          },
        },
        select: {
          id: true,
          offers: {
            select: { attemptNumber: true },
            orderBy: { attemptNumber: 'desc' },
            take: 1,
          },
        },
        take: 200,
      });

      let recoveredOrders = 0;
      for (const ord of orphanedOrders) {
        const nextAttempt = (ord.offers[0]?.attemptNumber ?? 0) + 1;
        const jobId = await enqueueDispatchJob({
          orderId: ord.id,
          attemptNumber: nextAttempt,
          radiusKm: env.DISPATCH_RADIUS_KM,
        });
        if (jobId) recoveredOrders += 1;
      }

      // Recover active or overdue PENDING offers onto the current Redis offer-expiry queue
      const pendingOffers = await prisma.riderOffer.findMany({
        where: { status: 'PENDING' },
        select: { id: true, orderId: true, riderId: true, attemptNumber: true, expiresAt: true },
        take: 200,
      });
      const nowMs = Date.now();
      for (const off of pendingOffers) {
        const remainingSec = Math.max(1, Math.ceil((off.expiresAt.getTime() - nowMs) / 1000));
        await enqueueOfferExpiryJob(
          {
            offerId: off.id,
            orderId: off.orderId,
            riderId: off.riderId,
            attemptNumber: off.attemptNumber,
          },
          off.expiresAt.getTime() <= nowMs ? 1 : remainingSec
        );
      }

      workerStatus.lastRecoveryAt = new Date().toISOString();
      workerStatus.lastRelayedOutbox = relayed;
      workerStatus.lastRecoveredOrders = recoveredOrders;
      workerStatus.lastRecoveredOffers = pendingOffers.length;

      if (relayed > 0 || recoveredOrders > 0 || pendingOffers.length > 0) {
        logger.info('dispatch_recovery_completed', {
          relayedOutbox: relayed,
          recoveredOrders,
          recoveredOffers: pendingOffers.length,
        });
      }
    } catch (err) {
      logger.warn('dispatch_recovery_failed', {
        error: err instanceof Error ? redactRedisError(err.message) : String(err),
      });
    } finally {
      isRecovering = false;
    }
  };

  void recoverPendingDispatchState();

  // Poll transactional outbox reliably every 3s as durable fallback for missed immediate dispatches
  const outboxTimer = setInterval(() => {
    if (workersPausedForQuota || isRedisQuotaCoolingDown()) return;
    relayPendingOutboxEvents().catch((err) => {
      logger.warn('outbox_relay_error', {
        error: err instanceof Error ? redactRedisError(err.message) : String(err),
      });
    });
  }, 3000);

  return {
    dispatchWorker,
    expiryWorker,
    outboxTimer,
    stop: async () => {
      stopped = true;
      workerStatus.running = false;
      workerStatus.pausedForQuota = false;
      clearInterval(outboxTimer);
      if (quotaResumeTimer) clearTimeout(quotaResumeTimer);
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
    },
  };
}
