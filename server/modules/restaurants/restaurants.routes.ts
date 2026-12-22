import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { asyncHandler, AppError } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';

export const restaurantsRouter = Router();

restaurantsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const restaurants = await prisma.restaurant.findMany({
      include: {
        menuItems: {
          where: { isAvailable: true },
          orderBy: { category: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });

    res.json({
      restaurants: restaurants.map((r) => ({
        id: r.id,
        name: r.name,
        cuisine: r.cuisine,
        address: r.address,
        lat: r.lat,
        lng: r.lng,
        imageUrl: r.imageUrl,
        isOpen: r.isOpen,
        avgPrepMins: r.avgPrepMins,
        menuItems: r.menuItems.map((m) => ({
          id: m.id,
          restaurantId: m.restaurantId,
          name: m.name,
          description: m.description,
          category: m.category,
          price: Number(m.price),
          imageUrl: m.imageUrl,
          isAvailable: m.isAvailable,
        })),
      })),
    });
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
