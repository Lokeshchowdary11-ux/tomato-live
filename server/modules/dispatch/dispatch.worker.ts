import { Worker, type Job } from 'bullmq';
import { prisma } from '../../lib/prisma.ts';
import {
  getBullMQConnectionOptions,
  getRedis,
  ensureRedisConnected,
  publishTrackingEvent,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { env } from '../../config/env.ts';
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

/**
 * Queries Redis GEOSEARCH for riders near (lat, lng) within radiusKm,
 * filtering out offline riders (last ping > RIDER_OFFLINE_SECONDS ago).
 */
async function findNearbyOnlineRidersFromRedis(
  lat: number,
  lng: number,
  radiusKm: number
): Promise<GeoCandidate[]> {
  const redis = getRedis();
  const ready = await ensureRedisConnected(redis);
  if (!ready) return [];

  const raw = (await redis.call(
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
    pipe.hgetall(REDIS_KEYS.riderMeta(riderId));
  }
  const metaResults = await pipe.exec();
  const nowMs = Date.now();
  const offlineThresholdMs = env.RIDER_OFFLINE_SECONDS * 1000;

  const candidates: GeoCandidate[] = [];
  raw.forEach(([riderId, distStr], idx) => {
    const meta = (metaResults?.[idx]?.[1] ?? {}) as Record<string, string>;
    const lastSeenMs = Number(meta.lastSeenMs || 0);
    const isOnline = meta.online !== '0';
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
 * Computes simple geographic surge factor (demand-to-available-capacity ratio).
 */
async function computeZoneSurgeFactor(lat: number, lng: number, availableCapacity: number): Promise<number> {
  const openReadyCount = await prisma.order.count({
    where: {
      status: 'READY',
      assignment: null,
      restaurant: {
        lat: { gte: lat - 0.05, lte: lat + 0.05 },
        lng: { gte: lng - 0.05, lte: lng + 0.05 },
      },
    },
  });
  if (availableCapacity <= 0) return 2.0;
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

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: true,
      assignment: true,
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

  // Check if there is already a live, unexpired PENDING offer for this order
  const existingPendingOffer = await prisma.riderOffer.findFirst({
    where: {
      orderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  });
  if (existingPendingOffer) {
    logger.info('dispatch_skipped_active_offer_exists', {
      orderId,
      offerId: existingPendingOffer.id,
    });
    return;
  }

  const nearby = await findNearbyOnlineRidersFromRedis(
    order.restaurant.lat,
    order.restaurant.lng,
    radiusKm
  );

  // Exclude riders who already expired/rejected this order during recent attempts
  const pastOffers = await prisma.riderOffer.findMany({
    where: {
      orderId,
      status: { in: ['EXPIRED', 'REJECTED'] },
    },
    select: { riderId: true },
  });
  for (const po of pastOffers) {
    excludedIds.add(po.riderId);
  }

  const filteredIds = nearby
    .map((c) => c.riderId)
    .filter((id) => !excludedIds.has(id));

  // Authoritative capacity & online check in PostgreSQL
  const offlineCutoff = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000);
  const eligibleDbRiders = filteredIds.length
    ? await prisma.rider.findMany({
        where: {
          id: { in: filteredIds },
          isOnline: true,
          lastSeenAt: { gte: offlineCutoff },
        },
        include: {
          assignments: {
            where: { releasedAt: null },
            include: {
              order: {
                include: { restaurant: true },
              },
            },
          },
          offers: {
            where: {
              status: 'PENDING',
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          },
        },
      })
    : [];

  const distanceMap = new Map(nearby.map((c) => [c.riderId, c.distanceKm]));

  // Filter strictly by remaining capacity (activeOrdersCount < capacity) and route batch compatibility
  const rankedCandidates = eligibleDbRiders
    .filter((rider) => rider.activeOrdersCount < rider.capacity)
    .map((rider) => {
      const distanceKm = distanceMap.get(rider.id) ?? 999;
      let batchOrderId: string | null = null;
      let compatible = true;

      if (rider.activeOrdersCount > 0 && rider.assignments.length > 0) {
        const active = rider.assignments[0].order;
        compatible = isBatchCompatible(
          active.restaurant.lat,
          active.restaurant.lng,
          active.deliveryLat,
          active.deliveryLng,
          order.restaurant.lat,
          order.restaurant.lng,
          order.deliveryLat,
          order.deliveryLng
        );
        if (compatible) {
          batchOrderId = active.id;
        }
      }

      // Secondary scoring: penalize riders who already hold active pending offers slightly
      const effectiveScore =
        distanceKm + rider.offers.length * 0.4 + rider.activeOrdersCount * 0.25;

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

  // Atomically verify order is still READY & unassigned before persisting offer
  const createdOffer = await prisma.$transaction(async (tx) => {
    const freshOrder = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT "id", "status" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE
    `;
    if (freshOrder.length === 0 || freshOrder[0].status !== 'READY') {
      return null;
    }
    const existingAssign = await tx.riderAssignment.findUnique({ where: { orderId } });
    if (existingAssign) {
      return null;
    }
    const activePending = await tx.riderOffer.findFirst({
      where: { orderId, status: 'PENDING', expiresAt: { gt: new Date() } },
    });
    if (activePending) {
      return null;
    }

    const offer = await tx.riderOffer.create({
      data: {
        orderId,
        riderId: chosen.rider.id,
        status: 'PENDING',
        distanceKm: chosen.distanceKm,
        surgeFactor,
        attemptNumber,
        batchOrderId: chosen.batchOrderId,
        expiresAt,
        jobId: job.id ?? null,
      },
    });

    await tx.dispatchAttempt.create({
      data: {
        orderId,
        attemptNumber,
        radiusKm,
        candidatesSeen: nearby.length,
        selectedRiderId: chosen.rider.id,
        offerId: offer.id,
        status: 'OFFER_CREATED',
        latencyMs: Date.now() - startedAt,
        reason: chosen.batchOrderId
          ? `Batched offer sent to nearest eligible rider (${chosen.distanceKm} km)`
          : `Offer sent to nearest eligible rider (${chosen.distanceKm} km)`,
        jobId: job.id ?? null,
      },
    });

    return offer;
  }, { maxWait: 15000, timeout: 30000 });

  if (!createdOffer) {
    return;
  }

  const dispatchLatencyMs = Date.now() - order.readyAt!.getTime();
  metrics.inc('dispatch_offers_created_total');
  metrics.observeDispatchLatency(dispatchLatencyMs);

  // Schedule durable delayed expiry job in BullMQ (never relies solely on in-memory setTimeout)
  await enqueueOfferExpiryJob(
    {
      offerId: createdOffer.id,
      orderId,
      riderId: chosen.rider.id,
      attemptNumber,
    },
    env.OFFER_TIMEOUT_SECONDS
  );

  await publishTrackingEvent(orderId, 'status', {
    order_id: orderId,
    status: 'READY',
    offer_id: createdOffer.id,
    offer_expires_at: expiresAt.toISOString(),
    updated_at: new Date().toISOString(),
  });

  logger.info('dispatch_offer_created', {
    orderId,
    offerId: createdOffer.id,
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
    include: { assignment: true },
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

export function startDispatchWorkers(): StartedWorkers {
  const connection = getBullMQConnectionOptions();

  const dispatchWorker = new Worker<DispatchJobData>(QUEUE_NAMES.dispatch, processDispatchJob, {
    connection,
    concurrency: 10,
  });

  const expiryWorker = new Worker<OfferExpiryJobData>(
    QUEUE_NAMES.offerExpiry,
    processOfferExpiryJob,
    {
      connection,
      concurrency: 10,
    }
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error('dispatch_worker_job_failed', {
      jobId: job?.id,
      orderId: job?.data?.orderId,
      error: err.message,
    });
  });

  expiryWorker.on('failed', (job, err) => {
    logger.error('expiry_worker_job_failed', {
      jobId: job?.id,
      offerId: job?.data?.offerId,
      error: err.message,
    });
  });

  // Poll transactional outbox reliably every 1.5s to guarantee no READY event is ever lost
  const outboxTimer = setInterval(() => {
    relayPendingOutboxEvents().catch((err) => {
      logger.warn('outbox_relay_error', { error: err instanceof Error ? err.message : String(err) });
    });
  }, 1500);

  return {
    dispatchWorker,
    expiryWorker,
    outboxTimer,
    stop: async () => {
      clearInterval(outboxTimer);
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
    },
  };
}
