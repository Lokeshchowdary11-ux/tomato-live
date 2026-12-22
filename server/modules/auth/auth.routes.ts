import { Router } from 'express';
import { prisma } from '../../lib/prisma.ts';
import { asyncHandler, AppError } from '../../lib/errors.ts';
import {
  authenticate,
  hashPassword,
  signAuthToken,
  verifyPassword,
  type AuthenticatedRequest,
} from '../../middleware/auth.ts';
import { loginSchema, registerSchema } from '../../../src/shared/validation.ts';
import { env } from '../../config/env.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';

export const authRouter = Router();

const authRateLimit = createRateLimiter({
  bucket: 'auth',
  windowSeconds: 60,
  maxRequests: 60,
  bypassWhenEvalEnabled: true,
});

authRouter.post(
  '/register',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = registerSchema.parse(req.body);
    const existing = await prisma.user.findUnique({ where: { email: parsed.email.toLowerCase() } });
    if (existing) {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }

    // Disallow unauthenticated ADMIN self-registration unless ADMIN_BOOTSTRAP_KEY header matches or no admin exists yet
    if (parsed.role === 'ADMIN') {
      const adminCount = await prisma.user.count({ where: { role: 'ADMIN' } });
      const suppliedKey = req.headers['x-admin-bootstrap-key'];
      const keyValid =
        env.ADMIN_BOOTSTRAP_KEY.length > 0 && suppliedKey === env.ADMIN_BOOTSTRAP_KEY;
      if (adminCount > 0 && !keyValid) {
        throw new AppError(
          403,
          'ADMIN_REGISTRATION_RESTRICTED',
          'Admin accounts require authorization to register'
        );
      }
    }

    const passwordHash = await hashPassword(parsed.password);
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: parsed.email.toLowerCase(),
          passwordHash,
          name: parsed.name,
          role: parsed.role,
        },
      });

      let customerId: string | null = null;
      let restaurantId: string | null = null;
      let riderId: string | null = null;

      if (parsed.role === 'CUSTOMER') {
        const customer = await tx.customer.create({
          data: {
            userId: user.id,
            phone: parsed.phone,
            address: parsed.address,
            lat: parsed.lat ?? 16.3067,
            lng: parsed.lng ?? 80.4365,
          },
        });
        customerId = customer.id;
      } else if (parsed.role === 'RESTAURANT') {
        const restaurant = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: parsed.restaurantName || parsed.name,
            cuisine: parsed.cuisine || 'Contemporary',
            address: parsed.address || 'Central District',
            lat: parsed.lat ?? 16.3067,
            lng: parsed.lng ?? 80.4365,
          },
        });
        restaurantId = restaurant.id;
      } else if (parsed.role === 'RIDER') {
        const rider = await tx.rider.create({
          data: {
            userId: user.id,
            vehicleType: parsed.vehicleType || 'EV Scooter',
            capacity: env.DEFAULT_RIDER_CAPACITY,
            isOnline: false,
            lastLat: parsed.lat ?? null,
            lastLng: parsed.lng ?? null,
          },
        });
        riderId = rider.id;
      }

      return { user, customerId, restaurantId, riderId };
    });

    const token = signAuthToken({
      sub: result.user.id,
      email: result.user.email,
      name: result.user.name,
      role: result.user.role,
      customerId: result.customerId,
      restaurantId: result.restaurantId,
      riderId: result.riderId,
    });

    res.status(201).json({
      token,
      user: {
        id: result.user.id,
        email: result.user.email,
        name: result.user.name,
        role: result.user.role,
        customer_id: result.customerId,
        restaurant_id: result.restaurantId,
        rider_id: result.riderId,
      },
    });
  })
);

authRouter.post(
  '/login',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = loginSchema.parse(req.body);
    const user = await prisma.user.findUnique({
      where: { email: parsed.email.toLowerCase() },
      include: {
        customer: { select: { id: true } },
        restaurant: { select: { id: true } },
        rider: { select: { id: true } },
      },
    });

    if (!user) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const ok = await verifyPassword(parsed.password, user.passwordHash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = signAuthToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      customerId: user.customer?.id ?? null,
      restaurantId: user.restaurant?.id ?? null,
      riderId: user.rider?.id ?? null,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        customer_id: user.customer?.id ?? null,
        restaurant_id: user.restaurant?.id ?? null,
        rider_id: user.rider?.id ?? null,
      },
    });
  })
);

authRouter.get(
  '/me',
  authenticate,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.sub },
      include: {
        customer: true,
        restaurant: true,
        rider: true,
      },
    });
    if (!user) {
      throw new AppError(404, 'USER_NOT_FOUND', 'User account no longer exists');
    }
    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        customer_id: user.customer?.id ?? null,
        restaurant_id: user.restaurant?.id ?? null,
        rider_id: user.rider?.id ?? null,
        rider: user.rider
          ? {
              id: user.rider.id,
              capacity: user.rider.capacity,
              activeOrdersCount: user.rider.activeOrdersCount,
              isOnline: user.rider.isOnline,
              lastLat: user.rider.lastLat,
              lastLng: user.rider.lastLng,
              lastSeenAt: user.rider.lastSeenAt,
              vehicleType: user.rider.vehicleType,
            }
          : null,
        restaurant: user.restaurant
          ? {
              id: user.restaurant.id,
              name: user.restaurant.name,
              cuisine: user.restaurant.cuisine,
              address: user.restaurant.address,
              lat: user.restaurant.lat,
              lng: user.restaurant.lng,
              isOpen: user.restaurant.isOpen,
              avgPrepMins: user.restaurant.avgPrepMins,
            }
          : null,
      },
    });
  })
);
