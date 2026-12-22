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
          delay: 1500,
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
 * Reliable transactional outbox relay: drains PENDING OutboxEvent rows into BullMQ.
 * Safe to invoke from the dedicated worker process or opportunistically after committing READY.
 */
export async function relayPendingOutboxEvents(batchSize = 50): Promise<number> {
  if (isRelayingOutbox) return 0;
  isRelayingOutbox = true;
  try {
    const ready = await ensureRedisConnected(getRedis());
    if (!ready) return 0;

    const events = await prisma.outboxEvent.findMany({
      where: {
        status: 'PENDING',
        eventType: 'ORDER_READY_FOR_DISPATCH',
      },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    let published = 0;
    for (const evt of events) {
      try {
        const payload = evt.payload as { orderId?: string };
        if (!payload.orderId) {
          await prisma.outboxEvent.update({
            where: { id: evt.id },
            data: { status: 'FAILED', lastError: 'Missing orderId in outbox payload' },
          });
          continue;
        }

        await enqueueDispatchJob({
          orderId: payload.orderId,
          attemptNumber: 1,
          radiusKm: env.DISPATCH_RADIUS_KM,
          outboxEventId: evt.id,
        });

        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: {
            status: 'PUBLISHED',
            publishedAt: new Date(),
            attempts: { increment: 1 },
          },
        });
        published += 1;
      } catch (err) {
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: {
            attempts: { increment: 1 },
            lastError: err instanceof Error ? err.message : String(err),
            ...(evt.attempts >= 5 ? { status: 'FAILED' } : {}),
          },
        });
      }
    }
    return published;
  } finally {
    isRelayingOutbox = false;
  }
}
