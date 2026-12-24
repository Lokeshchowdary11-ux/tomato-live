import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { FOOD_CATEGORIES, CATEGORY_IMAGE_MAP } from '../src/shared/marketplace.ts';
import {
  MARKETPLACE_RESTAURANTS,
  buildMarketplaceMenuItems,
} from '../prisma/marketplace-data.ts';
import {
  menuItemCreateSchema,
  menuItemUpdateSchema,
  menuItemsQuerySchema,
} from '../src/shared/validation.ts';
import { createApp } from '../server/app.ts';

const REQUIRED_CATEGORIES = [
  'Biryani',
  'Breakfast and Tiffins',
  'South Indian',
  'North Indian',
  'Chinese',
  'Pizza',
  'Burgers',
  'Shawarma',
  'Rolls and Wraps',
  'Fried Chicken',
  'Seafood',
  'Andhra Meals',
  'Vegetarian',
  'Street Food',
  'Snacks',
  'Desserts',
  'Ice Cream',
  'Cakes and Bakery',
  'Juices and Milkshakes',
  'Beverages',
];

describe('Marketplace catalog integrity (30+ restaurants, 500+ items, 20 categories)', () => {
  it('defines all 20 required food categories with valid local food photography', () => {
    for (const cat of REQUIRED_CATEGORIES) {
      expect(FOOD_CATEGORIES).toContain(cat);
      const imgUrl = CATEGORY_IMAGE_MAP[cat];
      expect(imgUrl).toBeTruthy();
      const diskPath = path.resolve(process.cwd(), 'public', imgUrl.replace(/^\/+/, ''));
      expect(fs.existsSync(diskPath), `Missing image asset for ${cat}: ${diskPath}`).toBe(true);
    }
  });

  it('includes at least 30 distinct restaurants with valid coordinates', () => {
    expect(MARKETPLACE_RESTAURANTS.length).toBeGreaterThanOrEqual(30);
    const slugs = new Set(MARKETPLACE_RESTAURANTS.map((r) => r.slug));
    expect(slugs.size).toBe(MARKETPLACE_RESTAURANTS.length);
    for (const r of MARKETPLACE_RESTAURANTS) {
      expect(r.lat).toBeGreaterThan(-90);
      expect(r.lat).toBeLessThan(90);
      expect(r.lng).toBeGreaterThan(-180);
      expect(r.lng).toBeLessThan(180);
      expect(r.rating).toBeGreaterThanOrEqual(1);
      expect(r.rating).toBeLessThanOrEqual(5);
    }
  });

  it('includes at least 500 unique food items with realistic INR prices and zero duplicates', () => {
    const items = buildMarketplaceMenuItems();
    expect(items.length).toBeGreaterThanOrEqual(500);

    const restSlugs = new Set(MARKETPLACE_RESTAURANTS.map((r) => r.slug));
    const uniqueNames = new Set<string>();
    const uniqueRestaurantItemKeys = new Set<string>();
    const coveredCategories = new Set<string>();

    for (const item of items) {
      expect(restSlugs.has(item.restaurantSlug)).toBe(true);
      expect(item.price).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(5);
      expect(item.prepTimeMins).toBeGreaterThan(0);
      expect(item.rating).toBeGreaterThanOrEqual(1);
      expect(item.rating).toBeLessThanOrEqual(5);
      if (item.offerDiscountPct > 0) {
        expect(item.originalPrice).toBeGreaterThan(item.price);
      }
      uniqueNames.add(item.name.trim().toLowerCase());
      uniqueRestaurantItemKeys.add(`${item.restaurantSlug}::${item.name.trim().toLowerCase()}`);
      coveredCategories.add(item.category);
    }

    expect(uniqueNames.size).toBeGreaterThanOrEqual(500);
    expect(uniqueRestaurantItemKeys.size).toBe(items.length);
    for (const cat of REQUIRED_CATEGORIES) {
      expect(coveredCategories.has(cat)).toBe(true);
    }
  });
});

describe('Marketplace validation & RBAC contracts', () => {
  it('validates create/update/query schemas and rejects unsafe values', () => {
    const valid = menuItemCreateSchema.parse({
      name: 'Guntur Mirchi Biryani',
      description: 'Spicy rice bowl',
      category: 'Biryani',
      price: 299,
      isVeg: false,
      offerDiscountPct: 15,
    });
    expect(valid.price).toBe(299);
    expect(valid.isAvailable).toBe(true);

    expect(() =>
      menuItemCreateSchema.parse({ name: 'Bad', category: 'Biryani', price: -10 })
    ).toThrow();
    expect(() =>
      menuItemCreateSchema.parse({
        name: 'XSS Image',
        category: 'Biryani',
        price: 100,
        imageUrl: 'javascript:alert(1)',
      })
    ).toThrow();
    expect(() => menuItemUpdateSchema.parse({ offerDiscountPct: 99 })).toThrow();

    const q = menuItemsQuerySchema.parse({
      q: 'biryani',
      veg: 'nonveg',
      minPrice: '150',
      maxPrice: '450',
      sort: 'price_asc',
      page: '2',
      limit: '24',
    });
    expect(q.minPrice).toBe(150);
    expect(q.maxPrice).toBe(450);
    expect(q.page).toBe(2);
  });

  it('rejects unauthenticated menu mutation endpoints with 401', async () => {
    const app = createApp();
    const createRes = await request(app)
      .post('/api/restaurants/test-rest-id/menu')
      .send({ name: 'Unauthorized Dish', category: 'Biryani', price: 199 });
    expect(createRes.status).toBe(401);

    const patchRes = await request(app)
      .patch('/api/menu/items/test-item-id')
      .send({ price: 250 });
    expect(patchRes.status).toBe(401);

    const delRes = await request(app).delete('/api/menu/items/test-item-id');
    expect(delRes.status).toBe(401);
  });
});
