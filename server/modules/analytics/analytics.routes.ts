import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { asyncHandler } from '../../lib/errors.ts';
import { authenticate, requireRoles } from '../../middleware/auth.ts';
import { env } from '../../config/env.ts';
import { metrics } from '../../lib/metrics.ts';
import { ensureRedisConnected, getRedis, REDIS_KEYS } from '../../lib/redis.ts';

export const analyticsRouter = Router();

/**
 * GET /api/analytics/overview - Real operational metrics queried from PostgreSQL & Redis
 */
analyticsRouter.get(
  '/overview',
  authenticate,
  requireRoles('ADMIN'),
  asyncHandler(async (_req, res) => {
    const offlineCutoff = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000);

    const [
      totalOrders,
      activeDeliveries,
      pendingDispatches,
      deliveredOrders,
      cancelledOrders,
      statusGroups,
      paymentGroups,
      riderAgg,
      expiredOffers,
      recentAttempts,
      delayGroups,
      recentOrders,
      restaurants,
      onlineRiders,
    ] = await Promise.all([
      prisma.order.count(),
      prisma.order.count({ where: { status: { in: ['READY', 'PICKED_UP'] }, assignment: { isNot: null } } }),
      prisma.order.count({ where: { status: 'READY', assignment: null } }),
      prisma.order.count({ where: { status: 'DELIVERED' } }),
      prisma.order.count({ where: { status: 'CANCELLED' } }),
      prisma.order.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.payment.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.rider.findMany({
        where: { isOnline: true, lastSeenAt: { gte: offlineCutoff } },
        select: {
          id: true,
          capacity: true,
          activeOrdersCount: true,
          lastLat: true,
          lastLng: true,
          vehicleType: true,
          user: { select: { name: true } },
        },
      }),
      prisma.riderOffer.count({ where: { status: 'EXPIRED' } }),
      prisma.dispatchAttempt.findMany({
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: {
          id: true,
          orderId: true,
          attemptNumber: true,
          radiusKm: true,
          candidatesSeen: true,
          status: true,
          latencyMs: true,
          reason: true,
          createdAt: true,
        },
      }),
      prisma.delayClassification.groupBy({ by: ['reasonCode'], _count: { _all: true } }),
      prisma.order.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          restaurant: { select: { name: true } },
          assignment: { include: { rider: { include: { user: { select: { name: true } } } } } },
        },
      }),
      prisma.restaurant.findMany({
        select: { id: true, name: true, cuisine: true, lat: true, lng: true, isOpen: true },
      }),
      prisma.rider.count({ where: { isOnline: true, lastSeenAt: { gte: offlineCutoff } } }),
    ]);

    // Compute real average delivery time across delivered orders
    const deliveredWithTimestamps = await prisma.order.findMany({
      where: { status: 'DELIVERED', deliveredAt: { not: null } },
      select: { placedAt: true, deliveredAt: true },
      take: 200,
    });
    const avgDeliveryMins =
      deliveredWithTimestamps.length > 0
        ? Number(
            (
              deliveredWithTimestamps.reduce(
                (sum, o) => sum + ((o.deliveredAt!.getTime() - o.placedAt.getTime()) / 60000),
                0
              ) / deliveredWithTimestamps.length
            ).toFixed(1)
          )
        : 0;

    // Total & available capacity across online riders
    const totalCapacity = riderAgg.reduce((sum, r) => sum + r.capacity, 0);
    const activeAssignedSlots = riderAgg.reduce((sum, r) => sum + r.activeOrdersCount, 0);
    const availableCapacity = Math.max(0, totalCapacity - activeAssignedSlots);

    // Payment success rate
    const paymentTotal = paymentGroups.reduce((sum, g) => sum + g._count._all, 0);
    const paymentSucceeded = paymentGroups.find((g) => g.status === 'SUCCEEDED')?._count._all ?? 0;
    const paymentSuccessRate = paymentTotal > 0 ? Number(((paymentSucceeded / paymentTotal) * 100).toFixed(1)) : 0;

    // Average dispatch latency from persisted dispatch attempts
    const validLatencies = recentAttempts
      .map((a) => a.latencyMs)
      .filter((v): v is number => typeof v === 'number' && v >= 0);
    const avgDispatchLatencyMs =
      validLatencies.length > 0
        ? Math.round(validLatencies.reduce((s, v) => s + v, 0) / validLatencies.length)
        : metrics.getLatencyStats().avgMs;

    // Redis GEO live coordinates count
    let redisTrackedRiders = 0;
    const redis = getRedis();
    if (await ensureRedisConnected(redis)) {
      try {
        redisTrackedRiders = await redis.zcount(
          REDIS_KEYS.ridersLastSeen,
          Date.now() - env.RIDER_OFFLINE_SECONDS * 1000,
          '+inf'
        );
      } catch {
        redisTrackedRiders = 0;
      }
    }

    res.json({
      kpis: {
        totalOrders,
        activeDeliveries,
        onlineRiders: Math.max(onlineRiders, redisTrackedRiders),
        pendingDispatches,
        deliveredOrders,
        cancelledOrders,
        availableCapacity,
        totalCapacity,
        avgDispatchLatencyMs,
        avgDeliveryMins,
        paymentSuccessRate,
        expiredOffers,
      },
      statusDistribution: statusGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
      })),
      delayClassifications: delayGroups.map((g) => ({
        reasonCode: g.reasonCode,
        count: g._count._all,
      })),
      riderUtilization: riderAgg.slice(0, 20).map((r) => ({
        id: r.id,
        name: r.user.name,
        active: r.activeOrdersCount,
        capacity: r.capacity,
        utilizationPct: r.capacity > 0 ? Math.round((r.activeOrdersCount / r.capacity) * 100) : 0,
      })),
      map: {
        restaurants,
        riders: riderAgg
          .filter((r) => r.lastLat != null && r.lastLng != null)
          .map((r) => ({
            id: r.id,
            name: r.user.name,
            lat: r.lastLat!,
            lng: r.lastLng!,
            activeOrdersCount: r.activeOrdersCount,
            capacity: r.capacity,
            vehicleType: r.vehicleType,
          })),
      },
      eventFeed: recentAttempts.map((a) => ({
        id: a.id,
        orderId: a.orderId,
        attemptNumber: a.attemptNumber,
        radiusKm: a.radiusKm,
        candidatesSeen: a.candidatesSeen,
        status: a.status,
        latencyMs: a.latencyMs,
        reason: a.reason,
        createdAt: a.createdAt.toISOString(),
      })),
      orders: recentOrders.map((o) => ({
        id: o.id,
        status: o.status,
        total: Number(o.total),
        paymentStatus: o.paymentStatus,
        restaurantName: o.restaurant.name,
        riderName: o.assignment?.rider?.user?.name ?? null,
        placedAt: o.placedAt.toISOString(),
      })),
    });
  })
);
