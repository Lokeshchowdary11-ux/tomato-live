import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { authenticate, type AuthenticatedRequest } from '../../middleware/auth.ts';
import {
  createRedisSubscriber,
  ensureRedisConnected,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { calculateDeliveryEta, type TrackingEventPayload } from '../../../src/shared/types.ts';
import { env } from '../../config/env.ts';
import { getFreshRiderLocation } from './tracking.helper.ts';

export const trackingRouter = Router();

/**
 * GET /api/orders/:id/track - Real-time Server-Sent Events tracking stream
 * Uses Redis Pub/Sub for cross-instance fanout, sends initial snapshot, heartbeats, and cleans up on close.
 */
trackingRouter.get(
  '/:id/track',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const orderId = req.params.id;
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { name: true, lat: true, lng: true } },
        assignment: {
          include: {
            rider: {
              include: { user: { select: { name: true } } },
            },
          },
        },
      },
    });

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    const user = req.user!;
    const allowed =
      user.role === 'ADMIN' ||
      (user.role === 'CUSTOMER' && user.customerId === order.customerId) ||
      (user.role === 'RESTAURANT' && user.restaurantId === order.restaurantId) ||
      (user.role === 'RIDER' && user.riderId === order.assignment?.riderId);

    if (!allowed) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to track this order');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let seq = 0;
    const writeEvent = (eventName: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      seq += 1;
      res.write(`id: ${Date.now()}-${seq}\n`);
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    res.write('retry: 3000\n\n');

    const channel = REDIS_KEYS.trackingChannel(orderId);
    let subscriber: ReturnType<typeof createRedisSubscriber> | null = null;
    let subscribed = false;
    let cleaned = false;
    let snapshotSent = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const pendingMessages: Array<{ eventName: string; payload: unknown }> = [];

    const dispatchOrBuffer = (eventName: string, payload: unknown) => {
      if (cleaned) return;
      if (!snapshotSent) {
        pendingMessages.push({ eventName, payload });
        return;
      }
      writeEvent(eventName, payload);
    };

    const onMessage = (chan: string, rawMessage: string) => {
      if (chan !== channel || cleaned) return;
      try {
        const parsed = JSON.parse(rawMessage) as { event?: string; data?: Record<string, unknown> };
        const eventName = parsed.event || 'update';
        const dataObj = parsed.data && typeof parsed.data === 'object' ? parsed.data : null;
        dispatchOrBuffer(eventName, dataObj ?? parsed);
        if (dataObj && 'eta_seconds' in dataObj) {
          dispatchOrBuffer('eta', {
            order_id: orderId,
            eta_seconds: dataObj.eta_seconds ?? null,
            distance_remaining_km: dataObj.distance_remaining_km ?? null,
            updated_at: dataObj.updated_at ?? new Date().toISOString(),
          });
        }
      } catch {
        // Skip malformed pub/sub payloads
      }
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (subscriber) {
        const sub = subscriber;
        subscriber = null;
        sub.off('message', onMessage);
        if (subscribed) {
          subscribed = false;
          sub.unsubscribe(channel).catch(() => {}).finally(() => {
            sub.disconnect();
          });
        } else {
          sub.disconnect();
        }
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    req.on('error', cleanup);

    if (cleaned) return;

    // 1. Subscribe FIRST so no live event is dropped between snapshot read and subscription readiness
    subscriber = createRedisSubscriber();
    try {
      const connected = await ensureRedisConnected(subscriber);
      if (cleaned) {
        subscriber?.disconnect();
        subscriber = null;
        return;
      }
      if (connected && subscriber) {
        subscriber.on('message', onMessage);
        await subscriber.subscribe(channel);
        if (cleaned) {
          subscriber?.off('message', onMessage);
          subscriber?.unsubscribe(channel).catch(() => {}).finally(() => {
            subscriber?.disconnect();
          });
          subscriber = null;
          return;
        }
        subscribed = true;
      }
    } catch {
      // Redis Pub/Sub unavailable — keep SSE stream open with snapshot & heartbeats
      if (subscriber) {
        subscriber.off('message', onMessage);
        subscriber.disconnect();
        subscriber = null;
      }
    }

    if (cleaned) return;

    // 2. Fetch authoritative snapshot after subscribing (strictly online-verified, never inventing coords/ETA)
    const riderLocation = await getFreshRiderLocation(
      order.assignment?.riderId ?? null,
      order.assignment?.rider ?? null
    );
    if (cleaned) return;

    const eta = calculateDeliveryEta({
      status: order.status,
      riderLat: riderLocation.lat,
      riderLng: riderLocation.lng,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
    });

    const snapshot: TrackingEventPayload = {
      order_id: order.id,
      status: order.status,
      rider_id: order.assignment?.riderId ?? null,
      rider_name: order.assignment?.rider?.user?.name ?? null,
      rider_online: order.assignment?.riderId ? riderLocation.isOnline : null,
      last_seen_at: order.assignment?.riderId ? riderLocation.lastSeenAt : null,
      lat: riderLocation.lat,
      lng: riderLocation.lng,
      eta_seconds: eta.etaSeconds,
      distance_remaining_km: eta.distanceRemainingKm,
      updated_at: new Date().toISOString(),
    };

    writeEvent('snapshot', snapshot);
    snapshotSent = true;

    // Flush any live events buffered while the snapshot was being read
    for (const buffered of pendingMessages) {
      writeEvent(buffered.eventName, buffered.payload);
    }
    pendingMessages.length = 0;

    heartbeat = setInterval(() => {
      if (cleaned) return;
      writeEvent('heartbeat', { order_id: orderId, ts: new Date().toISOString() });
    }, 15000);
  })
);
