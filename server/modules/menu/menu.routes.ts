import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { asyncHandler, AppError } from '../../lib/errors.ts';
import { authenticate, requireRoles, type AuthenticatedRequest } from '../../middleware/auth.ts';
import {
  menuItemUpdateSchema,
  menuItemsQuerySchema,
} from '../../../src/shared/validation.ts';
import { FOOD_CATEGORIES, getCategoryImage } from '../../../src/shared/marketplace.ts';
import { seedMarketplaceDatabase } from '../../../prisma/seed-lib.ts';

export const menuRouter = Router();

export function serializeMenuItem(
  m: {
    id: string;
    restaurantId: string;
    name: string;
    description: string;
    category: string;
    price: Prisma.Decimal | number;
    originalPrice: Prisma.Decimal | number | null;
    offerDiscountPct: number;
    imageUrl: string | null;
    isVeg: boolean;
    rating: number;
    ratingCount: number;
    prepTimeMins: number;
    isBestseller: boolean;
    isPopular: boolean;
    isRecommended: boolean;
    tags: string[];
    isAvailable: boolean;
    createdAt: Date;
    updatedAt: Date;
    restaurant?: {
      id: string;
      name: string;
      cuisine: string;
      area: string | null;
      city: string;
      rating: number;
      avgPrepMins: number;
      offerText: string | null;
      isOpen: boolean;
    };
  }
) {
  return {
    id: m.id,
    restaurantId: m.restaurantId,
    name: m.name,
    description: m.description,
    category: m.category,
    price: Number(m.price),
    originalPrice: m.originalPrice != null ? Number(m.originalPrice) : null,
    offerDiscountPct: m.offerDiscountPct,
    imageUrl: m.imageUrl || getCategoryImage(m.category),
    isVeg: m.isVeg,
    rating: m.rating,
    ratingCount: m.ratingCount,
    prepTimeMins: m.prepTimeMins,
    isBestseller: m.isBestseller,
    isPopular: m.isPopular,
    isRecommended: m.isRecommended,
    tags: m.tags,
    isAvailable: m.isAvailable,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
    ...(m.restaurant ? { restaurant: m.restaurant } : {}),
  };
}

const RESTAURANT_SUMMARY_SELECT = {
  id: true,
  name: true,
  cuisine: true,
  area: true,
  city: true,
  rating: true,
  avgPrepMins: true,
  offerText: true,
  isOpen: true,
} as const;

menuRouter.get(
  '/categories',
  asyncHandler(async (_req, res) => {
    const grouped = await prisma.menuItem.groupBy({
      by: ['category'],
      where: { isAvailable: true },
      _count: { _all: true },
    });
    const counts = new Map(grouped.map((g) => [g.category, g._count._all]));

    const ordered: Array<{ name: string; count: number; imageUrl: string }> = FOOD_CATEGORIES.map(
      (name) => ({
        name,
        count: counts.get(name) ?? 0,
        imageUrl: getCategoryImage(name),
      })
    );

    // Include any custom categories created dynamically by restaurants/admins
    for (const g of grouped) {
      if (!FOOD_CATEGORIES.includes(g.category as (typeof FOOD_CATEGORIES)[number])) {
        ordered.push({
          name: g.category,
          count: g._count._all,
          imageUrl: getCategoryImage(g.category),
        });
      }
    }

    const totalItems = grouped.reduce((sum, g) => sum + g._count._all, 0);
    res.json({ totalItems, categories: ordered });
  })
);

menuRouter.get(
  '/highlights',
  asyncHandler(async (_req, res) => {
    const [bestsellers, popular, offers, recommended] = await Promise.all([
      prisma.menuItem.findMany({
        where: { isAvailable: true, isBestseller: true },
        include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
        orderBy: [{ rating: 'desc' }, { ratingCount: 'desc' }],
        take: 12,
      }),
      prisma.menuItem.findMany({
        where: { isAvailable: true, isPopular: true },
        include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
        orderBy: [{ ratingCount: 'desc' }, { rating: 'desc' }],
        take: 12,
      }),
      prisma.menuItem.findMany({
        where: { isAvailable: true, offerDiscountPct: { gt: 0 } },
        include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
        orderBy: [{ offerDiscountPct: 'desc' }, { rating: 'desc' }],
        take: 12,
      }),
      prisma.menuItem.findMany({
        where: { isAvailable: true, isRecommended: true },
        include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
        orderBy: [{ rating: 'desc' }, { prepTimeMins: 'asc' }],
        take: 12,
      }),
    ]);

    res.json({
      bestsellers: bestsellers.map(serializeMenuItem),
      popular: popular.map(serializeMenuItem),
      offers: offers.map(serializeMenuItem),
      recommended: recommended.map(serializeMenuItem),
    });
  })
);

menuRouter.get(
  '/items',
  asyncHandler(async (req, res) => {
    const q = menuItemsQuerySchema.parse(req.query);
    const where: Prisma.MenuItemWhereInput = {};

    if (q.availableOnly !== 'false') {
      where.isAvailable = true;
    }
    if (q.category && q.category !== 'All') {
      where.category = { equals: q.category, mode: 'insensitive' };
    }
    if (q.restaurantId) {
      where.restaurantId = q.restaurantId;
    }
    if (q.veg === 'veg') {
      where.isVeg = true;
    } else if (q.veg === 'nonveg') {
      where.isVeg = false;
    }
    if (q.minPrice !== undefined || q.maxPrice !== undefined) {
      where.price = {
        ...(q.minPrice !== undefined ? { gte: q.minPrice } : {}),
        ...(q.maxPrice !== undefined ? { lte: q.maxPrice } : {}),
      };
    }
    if (q.section === 'bestseller') {
      where.isBestseller = true;
    } else if (q.section === 'popular') {
      where.isPopular = true;
    } else if (q.section === 'offers') {
      where.offerDiscountPct = { gt: 0 };
    } else if (q.section === 'recommended') {
      where.isRecommended = true;
    }
    if (q.q && q.q.length > 0) {
      where.OR = [
        { name: { contains: q.q, mode: 'insensitive' } },
        { description: { contains: q.q, mode: 'insensitive' } },
        { category: { contains: q.q, mode: 'insensitive' } },
        { restaurant: { name: { contains: q.q, mode: 'insensitive' } } },
        { restaurant: { area: { contains: q.q, mode: 'insensitive' } } },
      ];
    }

    let orderBy: Prisma.MenuItemOrderByWithRelationInput[];
    switch (q.sort) {
      case 'rating':
        orderBy = [{ rating: 'desc' }, { ratingCount: 'desc' }, { id: 'asc' }];
        break;
      case 'price_asc':
        orderBy = [{ price: 'asc' }, { rating: 'desc' }, { id: 'asc' }];
        break;
      case 'price_desc':
        orderBy = [{ price: 'desc' }, { rating: 'desc' }, { id: 'asc' }];
        break;
      case 'prep_time':
        orderBy = [{ prepTimeMins: 'asc' }, { rating: 'desc' }, { id: 'asc' }];
        break;
      case 'newest':
        orderBy = [{ createdAt: 'desc' }, { id: 'asc' }];
        break;
      case 'recommended':
      default:
        orderBy = [{ isBestseller: 'desc' }, { isRecommended: 'desc' }, { rating: 'desc' }, { id: 'asc' }];
        break;
    }

    const skip = (q.page - 1) * q.limit;
    const [items, total] = await Promise.all([
      prisma.menuItem.findMany({
        where,
        include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
        orderBy,
        skip,
        take: q.limit,
      }),
      prisma.menuItem.count({ where }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / q.limit));
    res.json({
      items: items.map(serializeMenuItem),
      pagination: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages,
        hasMore: skip + items.length < total,
      },
    });
  })
);

menuRouter.patch(
  '/items/:itemId',
  authenticate,
  requireRoles('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const itemId = req.params.itemId;
    const existing = await prisma.menuItem.findUnique({ where: { id: itemId } });
    if (!existing) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found');
    }
    if (req.user!.role === 'RESTAURANT' && req.user!.restaurantId !== existing.restaurantId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only edit menu items for your own restaurant');
    }

    const parsed = menuItemUpdateSchema.parse(req.body);
    const data: Prisma.MenuItemUpdateInput = {};
    if (parsed.name !== undefined) data.name = parsed.name;
    if (parsed.description !== undefined) data.description = parsed.description;
    if (parsed.category !== undefined) data.category = parsed.category;
    if (parsed.price !== undefined) data.price = parsed.price;
    if (parsed.originalPrice !== undefined) data.originalPrice = parsed.originalPrice;
    if (parsed.offerDiscountPct !== undefined) data.offerDiscountPct = parsed.offerDiscountPct;
    if (parsed.imageUrl !== undefined) {
      data.imageUrl = parsed.imageUrl === '' ? null : parsed.imageUrl;
    }
    if (parsed.isVeg !== undefined) data.isVeg = parsed.isVeg;
    if (parsed.prepTimeMins !== undefined) data.prepTimeMins = parsed.prepTimeMins;
    if (parsed.rating !== undefined) data.rating = parsed.rating;
    if (parsed.isBestseller !== undefined) data.isBestseller = parsed.isBestseller;
    if (parsed.isPopular !== undefined) data.isPopular = parsed.isPopular;
    if (parsed.isRecommended !== undefined) data.isRecommended = parsed.isRecommended;
    if (parsed.isAvailable !== undefined) data.isAvailable = parsed.isAvailable;
    if (parsed.tags !== undefined) data.tags = parsed.tags;

    const updated = await prisma.menuItem.update({
      where: { id: itemId },
      data,
      include: { restaurant: { select: RESTAURANT_SUMMARY_SELECT } },
    });

    res.json({ item: serializeMenuItem(updated) });
  })
);

menuRouter.delete(
  '/items/:itemId',
  authenticate,
  requireRoles('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const itemId = req.params.itemId;
    const existing = await prisma.menuItem.findUnique({ where: { id: itemId } });
    if (!existing) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found');
    }
    if (req.user!.role === 'RESTAURANT' && req.user!.restaurantId !== existing.restaurantId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only delete menu items for your own restaurant');
    }

    await prisma.menuItem.delete({ where: { id: itemId } });
    res.json({ deleted: true, id: itemId });
  })
);

menuRouter.post(
  '/admin/seed',
  authenticate,
  requireRoles('ADMIN'),
  asyncHandler(async (_req: AuthenticatedRequest, res) => {
    const summary = await seedMarketplaceDatabase();
    res.json({ ok: true, summary });
  })
);
