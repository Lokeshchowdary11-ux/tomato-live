import { Queue } from 'bullmq';
import { getBullMQConnectionOptions, ensureRedisConnected, getRedis } from '../../lib/redis.ts';
import { env } from '../../config/env.ts';
import { prisma } from '../../lib/prisma.ts';
import { logger } from '../../lib/logger.ts';

export const QUEUE_NAMES = {
  dispatch: 'tomato-dispatch',
  offerExpiry: 'tomato-offer-expiry',
} as const;

export interface DispatchJobData {
  orderId: string;
  attemptNumber: number;
  radiusKm?: number;
  excludedRiderIds?: string[];
  outboxEventId?: string;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
  riderId: string;
  attemptNumber: number;
}

let dispatchQueue: Queue<DispatchJobData> | null = null;
let offerExpiryQueue: Queue<OfferExpiryJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(QUEUE_NAMES.dispatch, {
      connection: getBullMQConnectionOptions(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 2000 },
      },
    });
  }
  return dispatchQueue;
}

export function getOfferExpiryQueue(): Queue<OfferExpiryJobData> {
  if (!offerExpiryQueue) {
    offerExpiryQueue = new Queue<OfferExpiryJobData>(QUEUE_NAMES.offerExpiry, {
      connection: getBullMQConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'fixed',
          delay: 1000,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 2000 },
      },
    });
  }
  return offerExpiryQueue;
}

export async function enqueueDispatchJob(data: DispatchJobData, delayMs = 0): Promise<string | null> {
  const ready = await ensureRedisConnected(getRedis());
  if (!ready) {
    logger.warn('enqueue_dispatch_skipped_redis_offline', { orderId: data.orderId });
    return null;
  }
  const jobId = `dispatch-${data.orderId}-attempt-${data.attemptNumber}`;
  const queue = getDispatchQueue();
  const job = await queue.add('assign-rider', data, {
    jobId,
    delay: delayMs,
  });
  return job.id ?? jobId;
}

/**
 * Fast-path non-blocking dispatch after committing READY + OutboxEvent:
 * Immediately enqueues the deduplicated BullMQ job and marks that exact outbox row PUBLISHED,
 * eliminating the up-to-1s polling delay while preserving durable outbox recovery on failure.
 */
export async function triggerImmediateDispatchFromOutbox(
  orderId: string,
  outboxEventId: string
): Promise<void> {
  const jobId = await enqueueDispatchJob({
    orderId,
    attemptNumber: 1,
    radiusKm: env.DISPATCH_RADIUS_KM,
    outboxEventId,
  });
  if (!jobId) return;

  await prisma.outboxEvent
    .updateMany({
      where: { id: outboxEventId, status: 'PENDING' },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        attempts: { increment: 1 },
      },
    })
    .catch(() => {});
}

export async function enqueueOfferExpiryJob(
  data: OfferExpiryJobData,
  timeoutSeconds = env.OFFER_TIMEOUT_SECONDS
): Promise<string | null> {
  const ready = await ensureRedisConnected(getRedis());
  if (!ready) {
    logger.warn('enqueue_expiry_skipped_redis_offline', { offerId: data.offerId });
    return null;
  }
  const jobId = `expiry-${data.offerId}`;
  const queue = getOfferExpiryQueue();
  const job = await queue.add('expire-offer', data, {
    jobId,
    delay: Math.max(1000, timeoutSeconds * 1000),
  });
  return job.id ?? jobId;
}

let isRelayingOutbox = false;

/**
 * Reliable batched transactional outbox relay: drains PENDING OutboxEvent rows into BullMQ
 * using a single queue.addBulk() Redis round trip and a single batch updateMany() DB round trip.
 */
export async function relayPendingOutboxEvents(batchSize = 100): Promise<number> {
  if (isRelayingOutbox) return 0;
  isRelayingOutbox = true;
  try {
    const ready = await ensureRedisConnected(getRedis());
    if (!ready) return 0;

    // Only relay rows older than 250ms so immediate triggers handle fresh READY commits without lock churn
    const relayCutoff = new Date(Date.now() - 250);
    const events = await prisma.outboxEvent.findMany({
      where: {
        status: 'PENDING',
        eventType: 'ORDER_READY_FOR_DISPATCH',
        createdAt: { lte: relayCutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    if (events.length === 0) return 0;

    const invalidIds: string[] = [];
    const validJobs: Array<{
      evtId: string;
      name: string;
      data: DispatchJobData;
      opts: { jobId: string };
    }> = [];

    for (const evt of events) {
      const payload = evt.payload as { orderId?: string };
      if (!payload?.orderId) {
        invalidIds.push(evt.id);
        continue;
      }
      validJobs.push({
        evtId: evt.id,
        name: 'assign-rider',
        data: {
          orderId: payload.orderId,
          attemptNumber: 1,
          radiusKm: env.DISPATCH_RADIUS_KM,
          outboxEventId: evt.id,
        },
        opts: {
          jobId: `dispatch-${payload.orderId}-attempt-1`,
        },
      });
    }

    if (invalidIds.length > 0) {
      await prisma.outboxEvent.updateMany({
        where: { id: { in: invalidIds } },
        data: { status: 'FAILED', lastError: 'Missing orderId in outbox payload' },
      });
    }

    if (validJobs.length === 0) return 0;

    const queue = getDispatchQueue();
    await queue.addBulk(
      validJobs.map((j) => ({
        name: j.name,
        data: j.data,
        opts: j.opts,
      }))
    );

    const publishedIds = validJobs.map((j) => j.evtId);
    await prisma.outboxEvent.updateMany({
      where: { id: { in: publishedIds }, status: 'PENDING' },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        attempts: { increment: 1 },
      },
    });

    return publishedIds.length;
  } catch (err) {
    logger.warn('outbox_batch_relay_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  } finally {
    isRelayingOutbox = false;
  }
}
