import crypto from 'crypto';
import { Router } from 'express';
import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { AppError, asyncHandler, isUniqueConstraintError } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { createOrderSchema, updateOrderStatusSchema } from '../../../src/shared/validation.ts';
import { calculateDeliveryEta } from '../../../src/shared/types.ts';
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
  restaurant?: { name: string; lat?: number | null; lng?: number | null; address?: string | null } | null;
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
    ...(order.restaurant?.address !== undefined ? { restaurantAddress: order.restaurant.address } : {}),
    ...(order.restaurant?.lat !== undefined ? { restaurantLat: order.restaurant.lat } : {}),
    ...(order.restaurant?.lng !== undefined ? { restaurantLng: order.restaurant.lng } : {}),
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
        restaurant: { select: { name: true, lat: true, lng: true, address: true } },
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

    // Single-RTT preflight lookup (customer + restaurant + existing idempotency key + menu items)
    const preflightRows = await prisma.$queryRaw<
      Array<{
        customer_exists: boolean;
        cust_lat: number | null;
        cust_lng: number | null;
        cust_address: string | null;
        rest_exists: boolean;
        rest_name: string | null;
        rest_address: string | null;
        rest_lat: number | null;
        rest_lng: number | null;
        menu_items: Array<{ id: string; name: string; price: string }> | null;
        existing_order_id: string | null;
        existing_payload_hash: string | null;
      }>
    >`
      SELECT
        (c."id" IS NOT NULL) AS "customer_exists",
        c."lat" AS "cust_lat",
        c."lng" AS "cust_lng",
        c."address" AS "cust_address",
        (r."id" IS NOT NULL) AS "rest_exists",
        r."name" AS "rest_name",
        r."address" AS "rest_address",
        r."lat" AS "rest_lat",
        r."lng" AS "rest_lng",
        COALESCE(
          (
            SELECT jsonb_agg(jsonb_build_object('id', m."id", 'name', m."name", 'price', m."price"::text))
            FROM "MenuItem" m
            WHERE m."restaurantId" = ${restaurantId}
          ),
          '[]'::jsonb
        ) AS "menu_items",
        ik."orderId" AS "existing_order_id",
        ik."payloadHash" AS "existing_payload_hash"
      FROM (SELECT 1) AS _one
      LEFT JOIN "Customer" c ON c."id" = ${customerId}
      LEFT JOIN "Restaurant" r ON r."id" = ${restaurantId}
      LEFT JOIN "OrderIdempotencyKey" ik
        ON ik."customerId" = ${customerId} AND ik."key" = ${idempotencyKey}
    `;
    const preflight = preflightRows[0];
    if (!preflight?.customer_exists) {
      throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer profile not found');
    }
    if (!preflight.rest_exists || !preflight.rest_name) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found`);
    }
    const customer = {
      lat: preflight.cust_lat ?? 16.3067,
      lng: preflight.cust_lng ?? 80.4365,
      address: preflight.cust_address,
    };
    const restaurant = {
      name: preflight.rest_name,
      address: preflight.rest_address,
      lat: preflight.rest_lat,
      lng: preflight.rest_lng,
      menuItems: preflight.menu_items ?? [],
    };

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

    if (preflight.existing_order_id) {
      if (preflight.existing_payload_hash !== payloadHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      const existingOrder = await prisma.order.findUnique({
        where: { id: preflight.existing_order_id },
        include: {
          restaurant: { select: { name: true, lat: true, lng: true, address: true } },
          items: true,
          assignment: true,
        },
      });
      if (existingOrder) {
        res.status(200).json(serializeOrder(existingOrder));
        return;
      }
    }

    const fetchExistingOnRace = async () => {
      const winner = await prisma.orderIdempotencyKey.findUnique({
        where: { customerId_key: { customerId, key: idempotencyKey } },
        include: {
          order: {
            include: {
              restaurant: { select: { name: true, lat: true, lng: true, address: true } },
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
      // Concurrent race on unique (customerId, key) — Prisma $executeRaw wraps PG 23505 in P2010
      if (isUniqueConstraintError(err)) {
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
      restaurant: {
        name: restaurant.name,
        address: restaurant.address,
        lat: restaurant.lat,
        lng: restaurant.lng,
      },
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
    void publishTrackingEvent(createdOrder.id, 'status', {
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
 * POST /api/orders/:id/status - Single-RTT atomic state machine + transactional outbox + exactly-once capacity release
 */
ordersRouter.post(
  '/:id/status',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const parsed = updateOrderStatusSchema.parse(req.body);
    const targetStatus = parsed.status as OrderStatus;
    const orderId = req.params.id;
    const user = req.user!;
    const now = new Date();
    const historyId = crypto.randomUUID();
    const outboxEventId = targetStatus === 'READY' ? crypto.randomUUID() : null;
    const reasonText =
      parsed.reason ||
      (targetStatus === 'CANCELLED' ? `Cancelled by ${user.role}` : `Transitioned to ${targetStatus}`);

    // Allowed predecessor statuses strictly mirroring canTransitionOrder()
    const allowedFromStatuses: OrderStatus[] =
      targetStatus === 'ACCEPTED'
        ? ['PLACED']
        : targetStatus === 'READY'
          ? ['ACCEPTED']
          : targetStatus === 'PICKED_UP'
            ? ['READY']
            : targetStatus === 'DELIVERED'
              ? ['PICKED_UP']
              : targetStatus === 'CANCELLED'
                ? ['PLACED', 'ACCEPTED', 'READY']
                : [];

    const roleIsAdmin = user.role === 'ADMIN';
    const roleIsRestaurant = user.role === 'RESTAURANT';
    const roleIsCustomer = user.role === 'CUSTOMER';
    const roleIsRider = user.role === 'RIDER';
    const userRestId = user.restaurantId ?? '';
    const userCustId = user.customerId ?? '';
    const userRiderId = user.riderId ?? '';

    const needsRelease = targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED';

    // Single-RTT atomic PostgreSQL CTE (no BEGIN/COMMIT RTTs on the happy path):
    // Locks Order FOR UPDATE -> checks RiderAssignment -> validates role/ownership/transition/payment/assignment ->
    // optionally locks Rider & releases capacity exactly once -> cancels pending offers on CANCELLED ->
    // updates Order -> inserts OrderStatusHistory -> inserts OutboxEvent on READY.
    const rows = await prisma.$queryRaw<
      Array<{
        outcome: string;
        order_id: string | null;
        order_status: OrderStatus | null;
        order_total: string | null;
        order_payment_status: string | null;
        customer_id: string | null;
        restaurant_id: string | null;
        restaurant_name: string | null;
        restaurant_address: string | null;
        restaurant_lat: number | null;
        restaurant_lng: number | null;
        delivery_lat: number | null;
        delivery_lng: number | null;
        delivery_address: string | null;
        notes: string | null;
        cancellation_reason: string | null;
        placed_at: Date | null;
        accepted_at: Date | null;
        ready_at: Date | null;
        picked_up_at: Date | null;
        delivered_at: Date | null;
        cancelled_at: Date | null;
        assign_id: string | null;
        assign_rider_id: string | null;
        assign_assigned_at: Date | null;
        assign_released_at: Date | null;
        assign_dist_km: number | null;
        rider_name: string | null;
        rider_lat: number | null;
        rider_lng: number | null;
        rider_last_seen: Date | null;
        rider_online: boolean | null;
        outbox_id: string | null;
      }>
    >`
      WITH locked_order AS (
        SELECT
          o."id",
          o."status",
          o."paymentStatus",
          o."customerId",
          o."restaurantId",
          o."capacityReleasedAt",
          o."total",
          o."deliveryLat",
          o."deliveryLng",
          o."deliveryAddress",
          o."notes",
          o."cancellationReason",
          o."placedAt",
          o."acceptedAt",
          o."readyAt",
          o."pickedUpAt",
          o."deliveredAt",
          o."cancelledAt"
        FROM "Order" o
        WHERE o."id" = ${orderId}
        FOR UPDATE OF o
      ),
      assign_info AS (
        SELECT
          ra."id",
          ra."riderId",
          ra."assignedAt",
          ra."releasedAt",
          ra."distanceToPickupKm"
        FROM "RiderAssignment" ra
        JOIN locked_order lo ON lo."id" = ra."orderId"
        LIMIT 1
      ),
      checks AS (
        SELECT
          lo."id",
          lo."status" AS "from_status",
          lo."paymentStatus",
          lo."capacityReleasedAt",
          lo."customerId",
          lo."restaurantId",
          (
            (${targetStatus}::text IN ('ACCEPTED', 'READY') AND (${roleIsAdmin} OR (${roleIsRestaurant} AND lo."restaurantId" = ${userRestId}))) OR
            (${targetStatus}::text IN ('PICKED_UP', 'DELIVERED') AND (${roleIsAdmin} OR (${roleIsRider} AND EXISTS (SELECT 1 FROM assign_info ai WHERE ai."riderId" = ${userRiderId})))) OR
            (${targetStatus}::text = 'CANCELLED' AND (${roleIsAdmin} OR (${roleIsRestaurant} AND lo."restaurantId" = ${userRestId}) OR (${roleIsCustomer} AND lo."customerId" = ${userCustId})))
          ) AS "auth_ok",
          (NOT (${targetStatus}::text = 'CANCELLED' AND ${roleIsCustomer} AND lo."status" <> 'PLACED'::"OrderStatus")) AS "cancel_ok",
          (lo."status" = ANY(${allowedFromStatuses}::"OrderStatus"[])) AS "transition_ok",
          (NOT (${targetStatus}::text = 'ACCEPTED' AND lo."paymentStatus" <> 'SUCCEEDED'::"PaymentStatus")) AS "payment_ok",
          (NOT (${targetStatus}::text = 'PICKED_UP' AND NOT EXISTS (SELECT 1 FROM assign_info))) AS "assignment_ok"
        FROM locked_order lo
      ),
      locked_rider AS (
        SELECT r."id"
        FROM "Rider" r
        JOIN assign_info ai ON ai."riderId" = r."id"
        JOIN checks c ON c."id" = ${orderId}
        WHERE ${needsRelease}
          AND c."capacityReleasedAt" IS NULL
          AND c."auth_ok" AND c."cancel_ok" AND c."transition_ok" AND c."payment_ok" AND c."assignment_ok"
        FOR UPDATE OF r
      ),
      released_assign AS (
        UPDATE "RiderAssignment" ra
        SET "releasedAt" = ${now}
        FROM locked_rider lr
        WHERE ra."orderId" = ${orderId}
          AND ra."riderId" = lr."id"
          AND ra."releasedAt" IS NULL
        RETURNING ra."id", ra."riderId"
      ),
      dec_rider AS (
        UPDATE "Rider" r
        SET "activeOrdersCount" = GREATEST(0, r."activeOrdersCount" - 1),
            "updatedAt" = ${now}
        FROM released_assign rel
        WHERE r."id" = rel."riderId"
        RETURNING r."id"
      ),
      cancel_offers AS (
        UPDATE "RiderOffer" ro
        SET "status" = 'CANCELLED'::"OfferStatus",
            "respondedAt" = ${now}
        FROM checks c
        WHERE ${targetStatus}::text = 'CANCELLED'
          AND ro."orderId" = c."id"
          AND ro."status" = 'PENDING'::"OfferStatus"
          AND c."auth_ok" AND c."cancel_ok" AND c."transition_ok" AND c."payment_ok" AND c."assignment_ok"
        RETURNING ro."id"
      ),
      upd_order AS (
        UPDATE "Order" o
        SET
          "status" = ${targetStatus}::"OrderStatus",
          "acceptedAt" = CASE WHEN ${targetStatus}::text = 'ACCEPTED' THEN ${now} ELSE o."acceptedAt" END,
          "readyAt" = CASE WHEN ${targetStatus}::text = 'READY' THEN ${now} ELSE o."readyAt" END,
          "pickedUpAt" = CASE WHEN ${targetStatus}::text = 'PICKED_UP' THEN ${now} ELSE o."pickedUpAt" END,
          "deliveredAt" = CASE WHEN ${targetStatus}::text = 'DELIVERED' THEN ${now} ELSE o."deliveredAt" END,
          "cancelledAt" = CASE WHEN ${targetStatus}::text = 'CANCELLED' THEN ${now} ELSE o."cancelledAt" END,
          "cancellationReason" = CASE WHEN ${targetStatus}::text = 'CANCELLED' THEN ${reasonText} ELSE o."cancellationReason" END,
          "capacityReleasedAt" = CASE WHEN EXISTS (SELECT 1 FROM released_assign) THEN ${now} ELSE o."capacityReleasedAt" END,
          "updatedAt" = ${now}
        FROM checks c
        WHERE o."id" = c."id"
          AND c."auth_ok" AND c."cancel_ok" AND c."transition_ok" AND c."payment_ok" AND c."assignment_ok"
          AND (SELECT COUNT(*) FROM dec_rider) >= 0
          AND (SELECT COUNT(*) FROM cancel_offers) >= 0
        RETURNING o.*
      ),
      ins_history AS (
        INSERT INTO "OrderStatusHistory" (
          "id", "orderId", "fromStatus", "toStatus", "actorUserId", "actorRole", "reason", "createdAt"
        )
        SELECT
          ${historyId}, u."id", c."from_status", ${targetStatus}::"OrderStatus",
          ${user.sub}, ${user.role}::"UserRole", ${reasonText}, ${now}
        FROM upd_order u
        JOIN checks c ON c."id" = u."id"
        RETURNING "id"
      ),
      ins_outbox AS (
        INSERT INTO "OutboxEvent" (
          "id", "orderId", "aggregate", "eventType", "payload", "status", "attempts", "createdAt"
        )
        SELECT
          ${outboxEventId}, u."id", 'ORDER', 'ORDER_READY_FOR_DISPATCH',
          jsonb_build_object('orderId', u."id", 'restaurantId', u."restaurantId", 'readyAt', ${now.toISOString()}),
          'PENDING'::"OutboxStatus", 0, ${now}
        FROM upd_order u
        WHERE ${outboxEventId !== null}
        RETURNING "id"
      )
      SELECT
        CASE
          WHEN NOT EXISTS (SELECT 1 FROM locked_order) THEN 'ORDER_NOT_FOUND'
          WHEN EXISTS (SELECT 1 FROM checks WHERE NOT "auth_ok") THEN 'FORBIDDEN'
          WHEN EXISTS (SELECT 1 FROM checks WHERE NOT "cancel_ok") THEN 'CANCELLATION_NOT_ALLOWED'
          WHEN EXISTS (SELECT 1 FROM checks WHERE NOT "transition_ok") THEN 'INVALID_TRANSITION'
          WHEN EXISTS (SELECT 1 FROM checks WHERE NOT "payment_ok") THEN 'PAYMENT_REQUIRED'
          WHEN EXISTS (SELECT 1 FROM checks WHERE NOT "assignment_ok") THEN 'RIDER_NOT_ASSIGNED'
          ELSE 'UPDATED'
        END AS "outcome",
        u."id" AS "order_id",
        u."status" AS "order_status",
        u."total"::text AS "order_total",
        u."paymentStatus"::text AS "order_payment_status",
        u."customerId" AS "customer_id",
        u."restaurantId" AS "restaurant_id",
        rest."name" AS "restaurant_name",
        rest."address" AS "restaurant_address",
        rest."lat" AS "restaurant_lat",
        rest."lng" AS "restaurant_lng",
        u."deliveryLat" AS "delivery_lat",
        u."deliveryLng" AS "delivery_lng",
        u."deliveryAddress" AS "delivery_address",
        u."notes" AS "notes",
        u."cancellationReason" AS "cancellation_reason",
        u."placedAt" AS "placed_at",
        u."acceptedAt" AS "accepted_at",
        u."readyAt" AS "ready_at",
        u."pickedUpAt" AS "picked_up_at",
        u."deliveredAt" AS "delivered_at",
        u."cancelledAt" AS "cancelled_at",
        ai."id" AS "assign_id",
        ai."riderId" AS "assign_rider_id",
        ai."assignedAt" AS "assign_assigned_at",
        CASE WHEN EXISTS (SELECT 1 FROM released_assign) THEN ${now} ELSE ai."releasedAt" END AS "assign_released_at",
        ai."distanceToPickupKm" AS "assign_dist_km",
        ru."name" AS "rider_name",
        rr."lastLat" AS "rider_lat",
        rr."lastLng" AS "rider_lng",
        rr."lastSeenAt" AS "rider_last_seen",
        rr."isOnline" AS "rider_online",
        (SELECT "id" FROM ins_outbox) AS "outbox_id"
      FROM (SELECT 1) AS _one
      LEFT JOIN upd_order u ON true
      LEFT JOIN "Restaurant" rest ON rest."id" = u."restaurantId"
      LEFT JOIN assign_info ai ON u."id" IS NOT NULL
      LEFT JOIN "Rider" rr ON rr."id" = ai."riderId"
      LEFT JOIN "User" ru ON ru."id" = rr."userId"
    `;

    const row = rows[0];
    if (row.outcome === 'ORDER_NOT_FOUND') {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    if (row.outcome === 'FORBIDDEN') {
      const msg =
        targetStatus === 'ACCEPTED' || targetStatus === 'READY'
          ? `Only the associated restaurant can mark an order ${targetStatus}`
          : targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED'
            ? `Only the assigned rider can mark an order ${targetStatus}`
            : 'You are not authorized to cancel this order';
      throw new AppError(403, 'FORBIDDEN', msg);
    }
    if (row.outcome === 'CANCELLATION_NOT_ALLOWED') {
      throw new AppError(
        409,
        'CANCELLATION_NOT_ALLOWED',
        'Customers can only cancel orders before restaurant acceptance'
      );
    }
    if (row.outcome === 'INVALID_TRANSITION') {
      throw new AppError(
        409,
        'INVALID_TRANSITION',
        `Cannot transition order to ${targetStatus}`
      );
    }
    if (row.outcome === 'PAYMENT_REQUIRED') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment succeeds'
      );
    }
    if (row.outcome === 'RIDER_NOT_ASSIGNED') {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        'Order cannot be marked PICKED_UP before a rider is assigned'
      );
    }

    // Trigger immediate non-blocking dispatch after committing READY + OutboxEvent
    if (row.outbox_id) {
      const evtId = row.outbox_id;
      setImmediate(() => {
        triggerImmediateDispatchFromOutbox(orderId, evtId).catch(() => {});
      });
    }

    const assignedRiderId = row.assign_rider_id ?? null;

    // Publish SSE tracking event asynchronously so the HTTP response returns immediately after DB commit
    setImmediate(() => {
      void (async () => {
        const riderLocation = await getFreshRiderLocation(
          assignedRiderId,
          assignedRiderId
            ? {
                lastLat: row.rider_lat,
                lastLng: row.rider_lng,
                lastSeenAt: row.rider_last_seen,
                isOnline: row.rider_online ?? false,
              }
            : null
        );
        const eta = calculateDeliveryEta({
          status: row.order_status!,
          riderLat: riderLocation.lat,
          riderLng: riderLocation.lng,
          restaurantLat: row.restaurant_lat ?? null,
          restaurantLng: row.restaurant_lng ?? null,
          deliveryLat: row.delivery_lat!,
          deliveryLng: row.delivery_lng!,
          averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
        });

        await publishTrackingEvent(orderId, 'status', {
          order_id: orderId,
          status: row.order_status!,
          rider_id: assignedRiderId,
          rider_name: row.rider_name ?? null,
          rider_online: assignedRiderId ? riderLocation.isOnline : null,
          last_seen_at: assignedRiderId ? riderLocation.lastSeenAt : null,
          lat: riderLocation.lat,
          lng: riderLocation.lng,
          eta_seconds: eta.etaSeconds,
          distance_remaining_km: eta.distanceRemainingKm,
          updated_at: new Date().toISOString(),
        });
      })();
    });

    res.json(
      serializeOrder({
        id: row.order_id!,
        status: row.order_status!,
        total: row.order_total!,
        paymentStatus: row.order_payment_status!,
        customerId: row.customer_id!,
        restaurantId: row.restaurant_id!,
        restaurant: row.restaurant_name
          ? {
              name: row.restaurant_name,
              address: row.restaurant_address,
              lat: row.restaurant_lat ?? undefined,
              lng: row.restaurant_lng ?? undefined,
            }
          : null,
        deliveryLat: row.delivery_lat!,
        deliveryLng: row.delivery_lng!,
        deliveryAddress: row.delivery_address!,
        notes: row.notes,
        cancellationReason: row.cancellation_reason,
        placedAt: row.placed_at!,
        acceptedAt: row.accepted_at,
        readyAt: row.ready_at,
        pickedUpAt: row.picked_up_at,
        deliveredAt: row.delivered_at,
        cancelledAt: row.cancelled_at,
        assignment: row.assign_id
          ? {
              id: row.assign_id,
              riderId: row.assign_rider_id!,
              assignedAt: row.assign_assigned_at!,
              releasedAt: row.assign_released_at,
              distanceToPickupKm: row.assign_dist_km,
              rider: {
                user: row.rider_name ? { name: row.rider_name } : null,
                lastLat: row.rider_lat,
                lastLng: row.rider_lng,
              },
            }
          : null,
      })
    );
  })
);
