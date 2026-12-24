import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { asyncHandler, AppError } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import {
  menuItemCreateSchema,
  menuItemsQuerySchema,
} from '../../../src/shared/validation.ts';
import { getCategoryImage } from '../../../src/shared/marketplace.ts';
import { serializeMenuItem } from '../menu/menu.routes.ts';

export const restaurantsRouter = Router();

restaurantsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const restaurants = await prisma.restaurant.findMany({
      include: {
        menuItems: {
          where: { isAvailable: true },
          orderBy: [{ isBestseller: 'desc' }, { category: 'asc' }, { name: 'asc' }],
        },
      },
      orderBy: [{ rating: 'desc' }, { name: 'asc' }],
    });

    res.json({
      restaurants: restaurants.map((r) => ({
        id: r.id,
        name: r.name,
        cuisine: r.cuisine,
        address: r.address,
        area: r.area,
        city: r.city,
        lat: r.lat,
        lng: r.lng,
        imageUrl: r.imageUrl,
        rating: r.rating,
        ratingCount: r.ratingCount,
        offerText: r.offerText,
        isOpen: r.isOpen,
        avgPrepMins: r.avgPrepMins,
        menuItemCount: r.menuItems.length,
        menuItems: r.menuItems.map((m) => serializeMenuItem(m)),
      })),
    });
  })
);

restaurantsRouter.get(
  '/:id/menu',
  asyncHandler(async (req, res) => {
    const restaurantId = req.params.id;
    const rest = await prisma.restaurant.findUnique({ where: { id: restaurantId } });
    if (!rest) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const q = menuItemsQuerySchema.parse(req.query);
    const where: Prisma.MenuItemWhereInput = { restaurantId };
    if (q.availableOnly === 'true') {
      where.isAvailable = true;
    }
    if (q.category && q.category !== 'All') {
      where.category = { equals: q.category, mode: 'insensitive' };
    }
    if (q.veg === 'veg') where.isVeg = true;
    if (q.veg === 'nonveg') where.isVeg = false;
    if (q.q) {
      where.OR = [
        { name: { contains: q.q, mode: 'insensitive' } },
        { description: { contains: q.q, mode: 'insensitive' } },
        { category: { contains: q.q, mode: 'insensitive' } },
      ];
    }

    const skip = (q.page - 1) * q.limit;
    const [items, total] = await Promise.all([
      prisma.menuItem.findMany({
        where,
        orderBy: [{ isAvailable: 'desc' }, { createdAt: 'desc' }, { name: 'asc' }],
        skip,
        take: q.limit,
      }),
      prisma.menuItem.count({ where }),
    ]);

    res.json({
      restaurant: {
        id: rest.id,
        name: rest.name,
        cuisine: rest.cuisine,
        area: rest.area,
        city: rest.city,
        rating: rest.rating,
        isOpen: rest.isOpen,
      },
      items: items.map((m) => serializeMenuItem(m)),
      pagination: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / q.limit)),
        hasMore: skip + items.length < total,
      },
    });
  })
);

restaurantsRouter.post(
  '/:id/menu',
  authenticate,
  requireRoles('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const restaurantId = req.params.id;
    if (req.user!.role === 'RESTAURANT' && req.user!.restaurantId !== restaurantId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only add menu items to your own restaurant');
    }

    const rest = await prisma.restaurant.findUnique({ where: { id: restaurantId } });
    if (!rest) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const parsed = menuItemCreateSchema.parse(req.body);
    const created = await prisma.menuItem.create({
      data: {
        restaurantId,
        name: parsed.name,
        description: parsed.description,
        category: parsed.category,
        price: parsed.price,
        originalPrice:
          parsed.originalPrice !== undefined
            ? parsed.originalPrice
            : parsed.offerDiscountPct > 0
            ? Math.round((parsed.price / (1 - parsed.offerDiscountPct / 100)) / 5) * 5
            : null,
        offerDiscountPct: parsed.offerDiscountPct,
        imageUrl: parsed.imageUrl && parsed.imageUrl.length > 0 ? parsed.imageUrl : getCategoryImage(parsed.category),
        isVeg: parsed.isVeg,
        prepTimeMins: parsed.prepTimeMins,
        rating: parsed.rating,
        isBestseller: parsed.isBestseller,
        isPopular: parsed.isPopular,
        isRecommended: parsed.isRecommended,
        isAvailable: parsed.isAvailable,
        tags: parsed.tags,
      },
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            cuisine: true,
            area: true,
            city: true,
            rating: true,
            avgPrepMins: true,
            offerText: true,
            isOpen: true,
          },
        },
      },
    });

    res.status(201).json({ item: serializeMenuItem(created) });
  })
);

restaurantsRouter.get(
  '/:id/orders',
  authenticate,
  requireRoles('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const restaurantId = req.params.id;
    if (req.user!.role === 'RESTAURANT' && req.user!.restaurantId !== restaurantId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view orders for your own restaurant');
    }

    const orders = await prisma.order.findMany({
      where: { restaurantId },
      include: {
        items: true,
        payment: true,
        assignment: {
          include: {
            rider: {
              include: { user: { select: { name: true } } },
            },
          },
        },
        history: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    res.json({
      orders: orders.map((o) => ({
        id: o.id,
        status: o.status,
        total: Number(o.total),
        paymentStatus: o.paymentStatus,
        customerId: o.customerId,
        restaurantId: o.restaurantId,
        deliveryLat: o.deliveryLat,
        deliveryLng: o.deliveryLng,
        deliveryAddress: o.deliveryAddress,
        placedAt: o.placedAt.toISOString(),
        acceptedAt: o.acceptedAt?.toISOString() ?? null,
        readyAt: o.readyAt?.toISOString() ?? null,
        pickedUpAt: o.pickedUpAt?.toISOString() ?? null,
        deliveredAt: o.deliveredAt?.toISOString() ?? null,
        cancelledAt: o.cancelledAt?.toISOString() ?? null,
        items: o.items.map((i) => ({
          id: i.id,
          menuItemId: i.menuItemId,
          name: i.name,
          quantity: i.quantity,
          unitPrice: Number(i.unitPrice),
        })),
        payment: o.payment
          ? {
              status: o.payment.status,
              amount: Number(o.payment.amount),
              paidAt: o.payment.paidAt?.toISOString() ?? null,
              webhookEventId: o.payment.webhookEventId,
            }
          : null,
        assignment: o.assignment
          ? {
              id: o.assignment.id,
              riderId: o.assignment.riderId,
              riderName: o.assignment.rider.user.name,
              assignedAt: o.assignment.assignedAt.toISOString(),
              releasedAt: o.assignment.releasedAt?.toISOString() ?? null,
              distanceToPickupKm: o.assignment.distanceToPickupKm,
            }
          : null,
      })),
    });
  })
);
