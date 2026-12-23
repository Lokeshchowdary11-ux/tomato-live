import crypto from 'crypto';
import { Router } from 'express';
import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { createOrderSchema, updateOrderStatusSchema } from '../../../src/shared/validation.ts';
import { canTransitionOrder, calculateDeliveryEta } from '../../../src/shared/types.ts';
import { publishTrackingEvent } from '../../lib/redis.ts';
import { triggerImmediateDispatchFromOutbox } from '../dispatch/dispatch.queue.ts';
import { metrics } from '../../lib/metrics.ts';
import { env } from '../../config/env.ts';
import { getFreshRiderLocation } from '../tracking/tracking.helper.ts';

export const ordersRouter = Router();

const orderCreateLimiter = createRateLimiter({
  bucket: 'orders_create',
  windowSeconds: 60,
  maxRequests: 120,
  bypassWhenEvalEnabled: true,
  keyFn: (req) => (req as AuthenticatedRequest).user?.sub || req.ip || 'anon',
});

function serializeOrder(order: {
  id: string;
  status: OrderStatus;
  total: Prisma.Decimal | number | string;
  paymentStatus: string;
  customerId: string;
  restaurantId: string;
  deliveryLat: number;
  deliveryLng: number;
  deliveryAddress: string;
  notes?: string | null;
  cancellationReason?: string | null;
  placedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  restaurant?: { name: string; lat?: number; lng?: number } | null;
  items?: Array<{ id: string; menuItemId: string | null; name: string; quantity: number; unitPrice: Prisma.Decimal | number | string }>;
  assignment?: {
    id: string;
    riderId: string;
    assignedAt: Date;
    releasedAt: Date | null;
    distanceToPickupKm: number | null;
    rider?: { user?: { name: string } | null; lastLat?: number | null; lastLng?: number | null } | null;
  } | null;
  history?: Array<{ id: string; fromStatus: string | null; toStatus: string; actorRole: string | null; reason: string | null; createdAt: Date }>;
}) {
  return {
    id: order.id,
    status: order.status,
    total: Number(order.total),
    paymentStatus: order.paymentStatus,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurant?.name,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    deliveryAddress: order.deliveryAddress,
    notes: order.notes ?? null,
    cancellationReason: order.cancellationReason ?? null,
    placedAt: order.placedAt.toISOString(),
    acceptedAt: order.acceptedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    ...(order.items
      ? {
          items: order.items.map((item) => ({
            id: item.id,
            menuItemId: item.menuItemId,
            name: item.name,
            quantity: item.quantity,
            unitPrice: Number(item.unitPrice),
          })),
        }
      : {}),
    ...(order.assignment !== undefined
      ? {
          assignment: order.assignment
            ? {
                id: order.assignment.id,
                riderId: order.assignment.riderId,
                riderName: order.assignment.rider?.user?.name,
                assignedAt: order.assignment.assignedAt.toISOString(),
                releasedAt: order.assignment.releasedAt?.toISOString() ?? null,
                distanceToPickupKm: order.assignment.distanceToPickupKm,
                lastLat: order.assignment.rider?.lastLat ?? null,
                lastLng: order.assignment.rider?.lastLng ?? null,
              }
            : null,
        }
      : {}),
    ...(order.history
      ? {
          history: order.history.map((h) => ({
            id: h.id,
            fromStatus: h.fromStatus,
            toStatus: h.toStatus,
            actorRole: h.actorRole,
            reason: h.reason,
            createdAt: h.createdAt.toISOString(),
          })),
        }
      : {}),
  };
}

/**
 * GET /api/orders - List orders scoped strictly by authenticated role
 */
ordersRouter.get(
  '/',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const user = req.user!;
    let where: Prisma.OrderWhereInput = {};
    if (user.role === 'CUSTOMER') {
      if (!user.customerId) throw new AppError(403, 'FORBIDDEN', 'No customer profile attached');
      where = { customerId: user.customerId };
    } else if (user.role === 'RESTAURANT') {
      if (!user.restaurantId) throw new AppError(403, 'FORBIDDEN', 'No restaurant profile attached');
      where = { restaurantId: user.restaurantId };
    } else if (user.role === 'RIDER') {
      if (!user.riderId) throw new AppError(403, 'FORBIDDEN', 'No rider profile attached');
      where = { assignment: { riderId: user.riderId } };
    }

    const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (
      statusFilter &&
      ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(statusFilter)
    ) {
      where.status = statusFilter as OrderStatus;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        restaurant: { select: { name: true, lat: true, lng: true } },
        items: true,
        assignment: {
          include: {
            rider: {
              include: { user: { select: { name: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    res.json({ orders: orders.map(serializeOrder) });
  })
);

/**
 * POST /api/orders - Requires Idempotency-Key header scoped to the authenticated customer
 */
ordersRouter.post(
  '/',
  authenticate,
  requireRoles('CUSTOMER', 'ADMIN'),
  orderCreateLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey || idempotencyKey.length < 4 || idempotencyKey.length > 200) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header (4-200 characters) is required for POST /api/orders'
      );
    }

    const user = req.user!;
    const customerId = user.customerId;
    if (!customerId) {
      throw new AppError(403, 'CUSTOMER_REQUIRED', 'Authenticated user must have a customer profile');
    }

    const parsed = createOrderSchema.parse(req.body);
    const restaurantId = parsed.restaurant_id ?? parsed.restaurantId;
    if (!restaurantId) {
      throw new AppError(422, 'RESTAURANT_ID_REQUIRED', 'restaurant_id is required');
    }

    const [customer, restaurant, existingKey] = await Promise.all([
      prisma.customer.findUnique({ where: { id: customerId } }),
      prisma.restaurant.findUnique({
        where: { id: restaurantId },
        include: { menuItems: true },
      }),
      prisma.orderIdempotencyKey.findUnique({
        where: { customerId_key: { customerId, key: idempotencyKey } },
        include: {
          order: {
            include: {
              restaurant: { select: { name: true } },
              items: true,
              assignment: true,
            },
          },
        },
      }),
    ]);
    if (!customer) {
      throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer profile not found');
    }
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found`);
    }

    const deliveryLat =
      parsed.delivery_location?.lat ??
      parsed.delivery_lat ??
      parsed.deliveryLat ??
      customer.lat;
    const deliveryLng =
      parsed.delivery_location?.lng ??
      parsed.delivery_lng ??
      parsed.deliveryLng ??
      customer.lng;
    const deliveryAddress =
      parsed.delivery_address ?? parsed.deliveryAddress ?? customer.address ?? 'Customer Pin';

    // Build normalized order items & compute authoritative total
    const rawItems = parsed.items ?? [];
    const normalizedItems: Array<{
      menuItemId: string | null;
      name: string;
      quantity: number;
      unitPrice: number;
    }> = [];

    if (rawItems.length > 0) {
      const menuById = new Map(restaurant.menuItems.map((m) => [m.id, m]));
      for (const item of rawItems) {
        const refId = item.menu_item_id ?? item.menuItemId ?? null;
        if (refId && menuById.has(refId)) {
          const menuItem = menuById.get(refId)!;
          normalizedItems.push({
            menuItemId: menuItem.id,
            name: menuItem.name,
            quantity: item.quantity,
            unitPrice: Number(menuItem.price),
          });
        } else {
          const price = item.unit_price ?? item.unitPrice ?? item.price ?? 0;
          if (price <= 0 && !parsed.total) {
            throw new AppError(
              422,
              'INVALID_ITEM_PRICE',
              'Each item must reference a valid menu_item_id or supply a positive unit_price'
            );
          }
          normalizedItems.push({
            menuItemId: null,
            name: item.name || 'Chef Special',
            quantity: item.quantity,
            unitPrice: price,
          });
        }
      }
    }

    const itemsSum = normalizedItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
    const computedTotal = Number((parsed.total ?? itemsSum).toFixed(2));
    if (!Number.isFinite(computedTotal) || computedTotal <= 0) {
      throw new AppError(422, 'INVALID_TOTAL', 'Order total must be a positive number');
    }

    if (normalizedItems.length === 0) {
      normalizedItems.push({
        menuItemId: null,
        name: 'Standard Delivery Order',
        quantity: 1,
        unitPrice: computedTotal,
      });
    }

    const canonicalPayload = {
      restaurantId,
      total: computedTotal,
      deliveryLat: Number(deliveryLat.toFixed(6)),
      deliveryLng: Number(deliveryLng.toFixed(6)),
      items: normalizedItems.map((i) => ({
        menuItemId: i.menuItemId,
        name: i.name,
        quantity: i.quantity,
        unitPrice: Number(i.unitPrice.toFixed(2)),
      })),
    };
    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(canonicalPayload))
      .digest('hex');

    if (existingKey) {
      if (existingKey.payloadHash !== payloadHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      res.status(200).json(serializeOrder(existingKey.order));
      return;
    }

    const fetchExistingOnRace = async () => {
      const winner = await prisma.orderIdempotencyKey.findUnique({
        where: { customerId_key: { customerId, key: idempotencyKey } },
        include: {
          order: {
            include: {
              restaurant: { select: { name: true } },
              items: true,
              assignment: true,
            },
          },
        },
      });
      if (!winner) return null;
      if (winner.payloadHash !== payloadHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return winner.order;
    };

    const orderId = crypto.randomUUID();
    const now = new Date();
    const itemsWithIds = normalizedItems.map((i) => ({
      id: crypto.randomUUID(),
      menuItemId: i.menuItemId,
      name: i.name,
      quantity: i.quantity,
      unitPrice: Number(i.unitPrice.toFixed(2)),
    }));
    const itemsJson = JSON.stringify(itemsWithIds);
    const historyId = crypto.randomUUID();
    const paymentId = crypto.randomUUID();
    const idemId = crypto.randomUUID();

    try {
      // Single-RTT atomic PostgreSQL CTE (Order + Items + History + Payment + IdempotencyKey)
      await prisma.$executeRaw`
        WITH ins_order AS (
          INSERT INTO "Order" (
            "id", "customerId", "restaurantId", "status", "paymentStatus",
            "total", "deliveryLat", "deliveryLng", "deliveryAddress", "notes",
            "placedAt", "createdAt", "updatedAt"
          )
          VALUES (
            ${orderId}, ${customerId}, ${restaurantId}, 'PLACED'::"OrderStatus", 'PENDING'::"PaymentStatus",
            ${computedTotal}, ${deliveryLat}, ${deliveryLng}, ${deliveryAddress}, ${parsed.notes ?? null},
            ${now}, ${now}, ${now}
          )
          RETURNING "id"
        ),
        ins_items AS (
          INSERT INTO "OrderItem" ("id", "orderId", "menuItemId", "name", "quantity", "unitPrice")
          SELECT x."id", o."id", x."menuItemId", x."name", x."quantity", x."unitPrice"
          FROM ins_order o
          CROSS JOIN jsonb_to_recordset(${itemsJson}::jsonb) AS x(
            "id" text, "menuItemId" text, "name" text, "quantity" int, "unitPrice" numeric
          )
        ),
        ins_history AS (
          INSERT INTO "OrderStatusHistory" (
            "id", "orderId", "fromStatus", "toStatus", "actorUserId", "actorRole", "reason", "createdAt"
          )
          SELECT ${historyId}, o."id", NULL, 'PLACED'::"OrderStatus", ${user.sub}, ${user.role}::"UserRole", 'Order placed by customer', ${now}
          FROM ins_order o
        ),
        ins_payment AS (
          INSERT INTO "Payment" ("id", "orderId", "amount", "currency", "status", "createdAt", "updatedAt")
          SELECT ${paymentId}, o."id", ${computedTotal}, 'INR', 'PENDING'::"PaymentStatus", ${now}, ${now}
          FROM ins_order o
        )
        INSERT INTO "OrderIdempotencyKey" ("id", "customerId", "key", "payloadHash", "orderId", "createdAt")
        SELECT ${idemId}, ${customerId}, ${idempotencyKey}, ${payloadHash}, o."id", ${now}
        FROM ins_order o
      `;
    } catch (err) {
      // Concurrent race on unique (customerId, key): return original or 409 conflict
      const pgCode = (err as { code?: string; meta?: { code?: string } })?.code ||
        (err as { meta?: { code?: string } })?.meta?.code;
      if (pgCode === 'P2002' || pgCode === '23505') {
        const winner = await fetchExistingOnRace();
        if (winner) {
          res.status(200).json(serializeOrder(winner));
          return;
        }
      }
      throw err;
    }

    const createdOrder = {
      id: orderId,
      status: OrderStatus.PLACED,
      total: computedTotal,
      paymentStatus: 'PENDING',
      customerId,
      restaurantId,
      restaurant: { name: restaurant.name },
      deliveryLat,
      deliveryLng,
      deliveryAddress,
      notes: parsed.notes ?? null,
      cancellationReason: null,
      placedAt: now,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      items: itemsWithIds,
      assignment: null,
    };

    metrics.inc('orders_created_total');
    await publishTrackingEvent(createdOrder.id, 'status', {
      order_id: createdOrder.id,
      status: createdOrder.status,
      rider_id: null,
      rider_name: null,
      rider_online: null,
      last_seen_at: null,
      lat: null,
      lng: null,
      eta_seconds: null,
      distance_remaining_km: null,
      updated_at: now.toISOString(),
    });

    res.status(201).json(serializeOrder(createdOrder));
  })
);

/**
 * GET /api/orders/:id - Authorize owner, associated restaurant, assigned rider, or admin
 */
ordersRouter.get(
  '/:id',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: {
        restaurant: { select: { name: true, lat: true, lng: true, address: true } },
        items: true,
        assignment: {
          include: {
            rider: {
              include: { user: { select: { name: true } } },
            },
          },
        },
        history: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${req.params.id} not found`);
    }

    const user = req.user!;
    const isAllowed =
      user.role === 'ADMIN' ||
      (user.role === 'CUSTOMER' && order.customerId === user.customerId) ||
      (user.role === 'RESTAURANT' && order.restaurantId === user.restaurantId) ||
      (user.role === 'RIDER' && order.assignment?.riderId === user.riderId);

    if (!isAllowed) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this order');
    }

    const riderLocation = await getFreshRiderLocation(
      order.assignment?.riderId ?? null,
      order.assignment?.rider ?? null
    );

    const eta = calculateDeliveryEta({
      status: order.status,
      riderLat: riderLocation.lat,
      riderLng: riderLocation.lng,
      restaurantLat: order.restaurant?.lat ?? null,
      restaurantLng: order.restaurant?.lng ?? null,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
    });

    res.json({
      ...serializeOrder(order),
      rider_online: order.assignment?.riderId ? riderLocation.isOnline : null,
      last_seen_at: order.assignment?.riderId ? riderLocation.lastSeenAt : null,
      eta_seconds: eta.etaSeconds,
      distance_remaining_km: eta.distanceRemainingKm,
    });
  })
);

/**
 * POST /api/orders/:id/status - Strict state machine + transactional outbox + exactly-once capacity release
 */
ordersRouter.post(
  '/:id/status',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const parsed = updateOrderStatusSchema.parse(req.body);
    const targetStatus = parsed.status as OrderStatus;
    const orderId = req.params.id;
    const user = req.user!;

    const txResult = await prisma.$transaction(async (tx) => {
      // Lock order row in deterministic order (order -> rider) to prevent deadlocks and races
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          paymentStatus: string;
          customerId: string;
          restaurantId: string;
          capacityReleasedAt: Date | null;
        }>
      >`SELECT "id", "status", "paymentStatus", "customerId", "restaurantId", "capacityReleasedAt" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;

      if (lockedOrders.length === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }
      const orderRow = lockedOrders[0];

      const assignment = await tx.riderAssignment.findUnique({ where: { orderId } });

      // Authorization by target transition and resource ownership
      if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
        if (
          user.role !== 'ADMIN' &&
          !(user.role === 'RESTAURANT' && user.restaurantId === orderRow.restaurantId)
        ) {
          throw new AppError(
            403,
            'FORBIDDEN',
            `Only the associated restaurant can mark an order ${targetStatus}`
          );
        }
      } else if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
        if (
          user.role !== 'ADMIN' &&
          !(user.role === 'RIDER' && assignment && assignment.riderId === user.riderId)
        ) {
          throw new AppError(
            403,
            'FORBIDDEN',
            `Only the assigned rider can mark an order ${targetStatus}`
          );
        }
      } else if (targetStatus === 'CANCELLED') {
        const isCustomerCancel = user.role === 'CUSTOMER' && user.customerId === orderRow.customerId;
        const isRestaurantCancel = user.role === 'RESTAURANT' && user.restaurantId === orderRow.restaurantId;
        const isAdminCancel = user.role === 'ADMIN';
        if (!isCustomerCancel && !isRestaurantCancel && !isAdminCancel) {
          throw new AppError(403, 'FORBIDDEN', 'You are not authorized to cancel this order');
        }
        if (isCustomerCancel && orderRow.status !== 'PLACED') {
          throw new AppError(
            409,
            'CANCELLATION_NOT_ALLOWED',
            'Customers can only cancel orders before restaurant acceptance'
          );
        }
      }

      // Strict transition validation
      if (!canTransitionOrder(orderRow.status, targetStatus)) {
        throw new AppError(
          409,
          'INVALID_TRANSITION',
          `Cannot transition order from ${orderRow.status} to ${targetStatus}`
        );
      }

      // Gate ACCEPTED behind successful payment verification
      if (targetStatus === 'ACCEPTED' && orderRow.paymentStatus !== 'SUCCEEDED') {
        throw new AppError(
          409,
          'PAYMENT_REQUIRED',
          'Order cannot be accepted before payment succeeds'
        );
      }

      // PICKED_UP requires an active rider assignment
      if (targetStatus === 'PICKED_UP' && !assignment) {
        throw new AppError(
          409,
          'RIDER_NOT_ASSIGNED',
          'Order cannot be marked PICKED_UP before a rider is assigned'
        );
      }

      const now = new Date();
      const updateData: Prisma.OrderUpdateInput = {
        status: targetStatus,
      };
      if (targetStatus === 'ACCEPTED') updateData.acceptedAt = now;
      if (targetStatus === 'READY') updateData.readyAt = now;
      if (targetStatus === 'PICKED_UP') updateData.pickedUpAt = now;
      if (targetStatus === 'DELIVERED') updateData.deliveredAt = now;
      if (targetStatus === 'CANCELLED') {
        updateData.cancelledAt = now;
        updateData.cancellationReason = parsed.reason || `Cancelled by ${user.role}`;
      }

      let releasedCapacity = false;
      // Exactly-once rider capacity release on DELIVERED or CANCELLED
      if (
        (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') &&
        assignment &&
        !orderRow.capacityReleasedAt
      ) {
        await tx.$queryRaw`SELECT "id" FROM "Rider" WHERE "id" = ${assignment.riderId} FOR UPDATE`;
        const updatedRelease = await tx.riderAssignment.updateMany({
          where: { id: assignment.id, releasedAt: null },
          data: { releasedAt: now },
        });
        if (updatedRelease.count > 0) {
          await tx.$executeRaw`
            UPDATE "Rider"
            SET "activeOrdersCount" = GREATEST(0, "activeOrdersCount" - 1),
                "updatedAt" = NOW()
            WHERE "id" = ${assignment.riderId}
          `;
          updateData.capacityReleasedAt = now;
          releasedCapacity = true;
        }
      }

      // Invalidate any pending offers when cancelled
      if (targetStatus === 'CANCELLED') {
        await tx.riderOffer.updateMany({
          where: { orderId, status: 'PENDING' },
          data: { status: 'CANCELLED', respondedAt: now },
        });
      }

      const outboxEventId = targetStatus === 'READY' ? crypto.randomUUID() : null;
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          ...updateData,
          history: {
            create: {
              fromStatus: orderRow.status,
              toStatus: targetStatus,
              actorUserId: user.sub,
              actorRole: user.role,
              reason: parsed.reason || `Transitioned to ${targetStatus}`,
            },
          },
          ...(outboxEventId
            ? {
                outboxEvents: {
                  create: {
                    id: outboxEventId,
                    aggregate: 'ORDER',
                    eventType: 'ORDER_READY_FOR_DISPATCH',
                    payload: {
                      orderId,
                      restaurantId: orderRow.restaurantId,
                      readyAt: now.toISOString(),
                    },
                    status: 'PENDING',
                  },
                },
              }
            : {}),
        },
        include: {
          restaurant: { select: { name: true, lat: true, lng: true } },
          items: true,
          assignment: {
            include: {
              rider: { include: { user: { select: { name: true } } } },
            },
          },
        },
      });

      return { updatedOrder, releasedCapacity, outboxEventId };
    }, { maxWait: 15000, timeout: 30000 });

    // Trigger immediate non-blocking dispatch after committing READY + OutboxEvent
    if (txResult.outboxEventId) {
      const evtId = txResult.outboxEventId;
      setImmediate(() => {
        triggerImmediateDispatchFromOutbox(orderId, evtId).catch(() => {});
      });
    }

    const updated = txResult.updatedOrder;
    const assignedRiderId = updated.assignment?.riderId ?? null;
    const riderLocation = await getFreshRiderLocation(
      assignedRiderId,
      updated.assignment?.rider ?? null
    );
    const eta = calculateDeliveryEta({
      status: updated.status,
      riderLat: riderLocation.lat,
      riderLng: riderLocation.lng,
      restaurantLat: updated.restaurant?.lat ?? null,
      restaurantLng: updated.restaurant?.lng ?? null,
      deliveryLat: updated.deliveryLat,
      deliveryLng: updated.deliveryLng,
      averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
    });

    await publishTrackingEvent(orderId, 'status', {
      order_id: orderId,
      status: updated.status,
      rider_id: assignedRiderId,
      rider_name: updated.assignment?.rider?.user?.name ?? null,
      rider_online: assignedRiderId ? riderLocation.isOnline : null,
      last_seen_at: assignedRiderId ? riderLocation.lastSeenAt : null,
      lat: riderLocation.lat,
      lng: riderLocation.lng,
      eta_seconds: eta.etaSeconds,
      distance_remaining_km: eta.distanceRemainingKm,
      updated_at: new Date().toISOString(),
    });

    res.json(serializeOrder(txResult.updatedOrder));
  })
);
