import crypto from 'crypto';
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
import {
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  verifyResetCodeSchema,
} from '../../../src/shared/validation.ts';
import { env } from '../../config/env.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { isEmailDeliveryConfigured, sendPasswordResetCodeEmail } from '../../lib/mailer.ts';

export const authRouter = Router();

const authRateLimit = createRateLimiter({
  bucket: 'auth',
  windowSeconds: 60,
  maxRequests: 60,
  bypassWhenEvalEnabled: true,
});

const resetRequestRateLimit = createRateLimiter({
  bucket: 'password_reset_request',
  windowSeconds: 900,
  maxRequests: 10,
  bypassWhenEvalEnabled: false,
});

const resetVerifyRateLimit = createRateLimiter({
  bucket: 'password_reset_verify',
  windowSeconds: 900,
  maxRequests: 20,
  bypassWhenEvalEnabled: false,
});

const MAX_RESET_ATTEMPTS = 5;
const RESET_RESEND_COOLDOWN_MS = 30_000;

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
        env.ADMIN_BOOTSTRAP_KEY.length > 0 &&
        typeof suppliedKey === 'string' &&
        crypto.timingSafeEqual(
          crypto.createHash('sha256').update(suppliedKey, 'utf8').digest(),
          crypto.createHash('sha256').update(env.ADMIN_BOOTSTRAP_KEY, 'utf8').digest()
        );
      if ((adminCount > 0 || (env.NODE_ENV === 'production' && env.ADMIN_BOOTSTRAP_KEY.length > 0)) && !keyValid) {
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

authRouter.post(
  '/forgot-password',
  resetRequestRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = forgotPasswordSchema.parse(req.body);
    const email = parsed.email.toLowerCase();

    // Check mail delivery configuration before user lookup to avoid account enumeration
    if (!isEmailDeliveryConfigured()) {
      throw new AppError(
        503,
        'EMAIL_NOT_CONFIGURED',
        'Email delivery is not configured yet. Set RESEND_API_KEY or SMTP_HOST, SMTP_USER, and SMTP_PASS on the server.'
      );
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, name: true },
    });

    const genericResponse = {
      message: 'If an account exists for that email, a 6-digit verification code has been sent.',
      expires_in_minutes: env.RESET_CODE_TTL_MINUTES,
    };

    if (!user) {
      res.json(genericResponse);
      return;
    }

    const latest = await prisma.passwordResetCode.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (latest && Date.now() - latest.createdAt.getTime() < RESET_RESEND_COOLDOWN_MS) {
      throw new AppError(
        429,
        'RESET_COOLDOWN',
        'Please wait 30 seconds before requesting another verification code.'
      );
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = await hashPassword(code);
    const expiresAt = new Date(Date.now() + env.RESET_CODE_TTL_MINUTES * 60 * 1000);

    const createdRecord = await prisma.$transaction(async (tx) => {
      await tx.passwordResetCode.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      return tx.passwordResetCode.create({
        data: {
          userId: user.id,
          codeHash,
          expiresAt,
        },
        select: { id: true },
      });
    }, { maxWait: 15000, timeout: 30000 });

    try {
      await sendPasswordResetCodeEmail({
        to: user.email,
        name: user.name,
        code,
        expiresInMinutes: env.RESET_CODE_TTL_MINUTES,
      });
    } catch {
      // Invalidate the code record if outbound email delivery failed
      await prisma.passwordResetCode.update({
        where: { id: createdRecord.id },
        data: { usedAt: new Date() },
      }).catch(() => {});
      throw new AppError(
        502,
        'EMAIL_DELIVERY_FAILED',
        'Unable to send the verification email right now. Please check server email configuration and try again.'
      );
    }

    res.json(genericResponse);
  })
);

authRouter.post(
  '/verify-reset-code',
  resetVerifyRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = verifyResetCodeSchema.parse(req.body);
    const email = parsed.email.toLowerCase();

    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) {
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }

    const record = await prisma.passwordResetCode.findFirst({
      where: {
        userId: user.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }
    if (record.attempts >= MAX_RESET_ATTEMPTS) {
      throw new AppError(
        429,
        'TOO_MANY_ATTEMPTS',
        'Too many incorrect attempts. Please request a new verification code.'
      );
    }

    const matches = await verifyPassword(parsed.code, record.codeHash);
    if (!matches) {
      const updated = await prisma.passwordResetCode.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      if (updated.attempts >= MAX_RESET_ATTEMPTS) {
        await prisma.passwordResetCode.update({
          where: { id: record.id },
          data: { usedAt: new Date() },
        });
        throw new AppError(
          429,
          'TOO_MANY_ATTEMPTS',
          'Too many incorrect attempts. Please request a new verification code.'
        );
      }
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }

    res.json({ valid: true });
  })
);

authRouter.post(
  '/reset-password',
  resetVerifyRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = resetPasswordSchema.parse(req.body);
    const email = parsed.email.toLowerCase();

    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) {
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }

    const record = await prisma.passwordResetCode.findFirst({
      where: {
        userId: user.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }
    if (record.attempts >= MAX_RESET_ATTEMPTS) {
      throw new AppError(
        429,
        'TOO_MANY_ATTEMPTS',
        'Too many incorrect attempts. Please request a new verification code.'
      );
    }

    const matches = await verifyPassword(parsed.code, record.codeHash);
    if (!matches) {
      const updated = await prisma.passwordResetCode.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      if (updated.attempts >= MAX_RESET_ATTEMPTS) {
        await prisma.passwordResetCode.update({
          where: { id: record.id },
          data: { usedAt: new Date() },
        });
        throw new AppError(
          429,
          'TOO_MANY_ATTEMPTS',
          'Too many incorrect attempts. Please request a new verification code.'
        );
      }
      throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
    }

    const newPasswordHash = await hashPassword(parsed.newPassword);
    await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Atomic single-use check prevents concurrent replay of the same reset code
      const claimed = await tx.passwordResetCode.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: now },
      });
      if (claimed.count === 0) {
        throw new AppError(400, 'INVALID_RESET_CODE', 'Invalid or expired verification code');
      }
      await tx.passwordResetCode.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: newPasswordHash },
      });
    }, { maxWait: 15000, timeout: 30000 });

    res.json({ reset: true, message: 'Password updated successfully. You can now sign in.' });
  })
);
