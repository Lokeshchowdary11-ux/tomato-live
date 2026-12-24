import { UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { prisma } from '../server/lib/prisma.ts';
import { ensureRedisConnected, getRedis, REDIS_KEYS } from '../server/lib/redis.ts';
import { logger } from '../server/lib/logger.ts';
import { CATEGORY_IMAGE_MAP } from '../src/shared/marketplace.ts';
import {
  MARKETPLACE_RESTAURANTS,
  buildMarketplaceMenuItems,
} from './marketplace-data.ts';

export interface SeedSummary {
  restaurantsCreated: number;
  restaurantsExisting: number;
  menuItemsCreated: number;
  menuItemsExisting: number;
  usersCreated: number;
  redisSeeded: boolean;
}

const RESTAURANT_SEEDS = [
  {
    email: 'kitchen.forno@tomatolive.local',
    name: 'Forno San Marzano',
    cuisine: 'Wood-Fired Italian',
    address: 'Brodipet 4th Lane, Central District',
    lat: 16.3078,
    lng: 80.4321,
    avgPrepMins: 16,
    imageUrl: '/src/assets/images/dish_woodfired_pizza_1797928182211.jpg',
    items: [
      {
        name: 'Margherita DOC',
        description: 'San Marzano tomatoes, buffalo mozzarella, fresh basil',
        category: 'Wood-Fired Pizza',
        price: 380,
      },
      {
        name: 'Diavola Roast Pepper',
        description: 'Spiced tomato base, charred chili oil, oregano',
        category: 'Wood-Fired Pizza',
        price: 450,
      },
      {
        name: 'Truffle Garlic Flatbread',
        description: 'Crisp rosemary dough, roasted garlic confit',
        category: 'Sides',
        price: 240,
      },
    ],
  },
  {
    email: 'kitchen.kuro@tomatolive.local',
    name: 'Kuro Noodle Bar',
    cuisine: 'Japanese Ramen',
    address: 'Lakshmipuram Main Rd, North Block',
    lat: 16.3142,
    lng: 80.4388,
    avgPrepMins: 14,
    imageUrl: '/src/assets/images/dish_spicy_ramen_1797928182447.jpg',
    items: [
      {
        name: 'Spicy Red Miso Ramen',
        description: 'Rich miso broth, charred chashu, jammy egg, chili oil',
        category: 'Ramen',
        price: 420,
      },
      {
        name: 'Black Garlic Shoyu Bowl',
        description: 'Slow-simmered broth, scallions, toasted nori',
        category: 'Ramen',
        price: 390,
      },
      {
        name: 'Crispy Shiitake Gyoza',
        description: 'Six pan-seared dumplings with ponzu dip',
        category: 'Small Plates',
        price: 220,
      },
    ],
  },
  {
    email: 'kitchen.deccan@tomatolive.local',
    name: 'Deccan Handi House',
    cuisine: 'Hyderabadi Biryani',
    address: 'Arundelpet 7th Line, East Quarter',
    lat: 16.3019,
    lng: 80.4432,
    avgPrepMins: 22,
    imageUrl: '/src/assets/images/dish_hyderabadi_biryani_1797928183031.jpg',
    items: [
      {
        name: 'Saffron Dum Biryani',
        description: 'Sealed clay-pot basmati, caramelized onions, mint, raita',
        category: 'Handi',
        price: 360,
      },
      {
        name: 'Charcoal Paneer Handi',
        description: 'Smoked cottage cheese, roasted spice gravy',
        category: 'Handi',
        price: 340,
      },
      {
        name: 'Mirchi Ka Salan',
        description: 'Tangy peanut and sesame heirloom chili curry',
        category: 'Sides',
        price: 150,
      },
    ],
  },
] as const;

const RIDER_SEEDS = [
  { email: 'rider1@tomatolive.local', name: 'Arjun Nair', lat: 16.3082, lng: 80.4351, vehicle: 'EV Scooter' },
  { email: 'rider2@tomatolive.local', name: 'Vikram Reddy', lat: 16.3114, lng: 80.4375, vehicle: 'EV Scooter' },
  { email: 'rider3@tomatolive.local', name: 'Meera Krishnan', lat: 16.3025, lng: 80.4408, vehicle: 'Motorbike' },
] as const;

/**
 * Idempotent, non-destructive seed routine.
 * - Never deletes or modifies existing registered users, orders, payments, or custom edits.
 * - Inserts only missing seed accounts, restaurants, and menu items (deduplicated by email/userId/name).
 */
export async function seedDatabase(): Promise<SeedSummary> {
  const seedPassword = process.env.SEED_DEFAULT_PASSWORD || 'TomatoLive@2026';
  const summary: SeedSummary = {
    restaurantsCreated: 0,
    restaurantsExisting: 0,
    menuItemsCreated: 0,
    menuItemsExisting: 0,
    usersCreated: 0,
    redisSeeded: false,
  };

  let cachedHash: string | null = null;
  const getPasswordHash = async () => {
    if (!cachedHash) {
      cachedHash = await bcrypt.hash(seedPassword, 10);
    }
    return cachedHash;
  };

  const ensureUser = async (email: string, name: string, role: UserRole) => {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return existing;
    const created = await prisma.user.upsert({
      where: { email },
      update: {},
      create: {
        email,
        passwordHash: await getPasswordHash(),
        name,
        role,
      },
    });
    summary.usersCreated += 1;
    return created;
  };

  // Admin seed account (preserved if already present)
  await ensureUser('admin@tomatolive.local', 'Operations Lead', UserRole.ADMIN);

  // Sample restaurants + menus + prices + locations near Guntur center (16.3067, 80.4365)
  for (const r of RESTAURANT_SEEDS) {
    const user = await ensureUser(r.email, r.name, UserRole.RESTAURANT);

    let rest = await prisma.restaurant.findUnique({ where: { userId: user.id } });
    if (rest) {
      summary.restaurantsExisting += 1;
    } else {
      rest = await prisma.restaurant.upsert({
        where: { userId: user.id },
        update: {},
        create: {
          userId: user.id,
          name: r.name,
          cuisine: r.cuisine,
          address: r.address,
          lat: r.lat,
          lng: r.lng,
          avgPrepMins: r.avgPrepMins,
          imageUrl: r.imageUrl,
          isOpen: true,
        },
      });
      summary.restaurantsCreated += 1;
    }

    // Deduplicate menu items per restaurant by normalized item name without modifying existing items
    const existingItems = await prisma.menuItem.findMany({
      where: { restaurantId: rest.id },
      select: { name: true },
    });
    const existingNames = new Set(existingItems.map((item) => item.name.trim().toLowerCase()));
    const missingItems = r.items.filter(
      (item) => !existingNames.has(item.name.trim().toLowerCase())
    );

    summary.menuItemsExisting += existingItems.length;
    if (missingItems.length > 0) {
      await prisma.menuItem.createMany({
        data: missingItems.map((item) => ({
          restaurantId: rest.id,
          name: item.name,
          description: item.description,
          category: item.category,
          price: item.price,
          imageUrl: r.imageUrl,
        })),
      });
      summary.menuItemsCreated += missingItems.length;
    }
  }

  // Customer seed account (preserved if already present)
  const customerUser = await ensureUser('customer@tomatolive.local', 'Ananya Rao', UserRole.CUSTOMER);
  await prisma.customer.upsert({
    where: { userId: customerUser.id },
    update: {},
    create: {
      userId: customerUser.id,
      phone: '+91-90000-00101',
      address: 'Pattabhipuram Park View, Flat 4B',
      lat: 16.3055,
      lng: 80.4295,
    },
  });

  // Rider seed accounts near city center (preserved if already present)
  const redis = getRedis();
  const redisReady = await ensureRedisConnected(redis);

  for (const rs of RIDER_SEEDS) {
    const user = await ensureUser(rs.email, rs.name, UserRole.RIDER);
    const rider = await prisma.rider.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        vehicleType: rs.vehicle,
        capacity: Number(process.env.DEFAULT_RIDER_CAPACITY || 2),
        activeOrdersCount: 0,
        isOnline: true,
        lastLat: rs.lat,
        lastLng: rs.lng,
        lastSeenAt: new Date(),
      },
    });

    if (redisReady) {
      try {
        const nowMs = Date.now();
        const pipe = redis.pipeline();
        pipe.geoadd(REDIS_KEYS.ridersGeo, rs.lng, rs.lat, rider.id);
        pipe.hset(REDIS_KEYS.riderMeta(rider.id), {
          lat: String(rs.lat),
          lng: String(rs.lng),
          lastSeenMs: String(nowMs),
          online: '1',
          capacity: String(rider.capacity),
        });
        pipe.zadd(REDIS_KEYS.ridersLastSeen, nowMs, rider.id);
        await pipe.exec();
        summary.redisSeeded = true;
      } catch {
        // Non-fatal: PostgreSQL records remain intact when Redis is unavailable/quota-limited
      }
    }
  }

  // Non-destructive marketplace expansion (32 restaurants + 520 unique dishes)
  const mpSummary = await seedMarketplaceDatabase(getPasswordHash);
  summary.usersCreated += mpSummary.usersCreated;
  summary.restaurantsCreated += mpSummary.restaurantsCreated;
  summary.restaurantsExisting += mpSummary.restaurantsExisting;
  summary.menuItemsCreated += mpSummary.menuItemsCreated;
  summary.menuItemsExisting += mpSummary.menuItemsExisting;

  logger.info('database_seed_completed', { ...summary });
  return summary;
}

/**
 * Idempotent, batched marketplace seed for 32 Guntur & pan-India restaurants and 520 unique food items.
 * Never deletes or modifies existing users, restaurants, orders, payments, or menu items.
 */
export async function seedMarketplaceDatabase(
  getPasswordHash?: () => Promise<string>
): Promise<{
  usersCreated: number;
  restaurantsCreated: number;
  restaurantsExisting: number;
  menuItemsCreated: number;
  menuItemsExisting: number;
}> {
  const result = {
    usersCreated: 0,
    restaurantsCreated: 0,
    restaurantsExisting: 0,
    menuItemsCreated: 0,
    menuItemsExisting: 0,
  };

  let cachedHash: string | null = null;
  const resolveHash = async () => {
    if (getPasswordHash) return getPasswordHash();
    if (!cachedHash) {
      cachedHash = await bcrypt.hash(process.env.SEED_DEFAULT_PASSWORD || 'TomatoLive@2026', 10);
    }
    return cachedHash;
  };

  // Fetch all existing marketplace seed users & restaurants in 2 single queries (very fast on remote Neon)
  const emails = MARKETPLACE_RESTAURANTS.map((r) => `kitchen.mp.${r.slug}@tomatolive.local`);
  const existingUsers = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true, email: true },
  });
  const userByEmail = new Map(existingUsers.map((u) => [u.email, u.id]));

  const missingUserDefs = MARKETPLACE_RESTAURANTS.filter(
    (r) => !userByEmail.has(`kitchen.mp.${r.slug}@tomatolive.local`)
  );
  if (missingUserDefs.length > 0) {
    const hash = await resolveHash();
    await prisma.user.createMany({
      data: missingUserDefs.map((r) => ({
        email: `kitchen.mp.${r.slug}@tomatolive.local`,
        passwordHash: hash,
        name: r.name,
        role: UserRole.RESTAURANT,
      })),
      skipDuplicates: true,
    });
    result.usersCreated = missingUserDefs.length;

    const refreshedUsers = await prisma.user.findMany({
      where: { email: { in: emails } },
      select: { id: true, email: true },
    });
    for (const u of refreshedUsers) {
      userByEmail.set(u.email, u.id);
    }
  }

  const allUserIds = Array.from(userByEmail.values());
  const existingRests = await prisma.restaurant.findMany({
    where: { userId: { in: allUserIds } },
    select: { id: true, userId: true },
  });
  const restIdByUserId = new Map(existingRests.map((r) => [r.userId, r.id]));

  const missingRestDefs = MARKETPLACE_RESTAURANTS.filter((r) => {
    const uid = userByEmail.get(`kitchen.mp.${r.slug}@tomatolive.local`);
    return uid && !restIdByUserId.has(uid);
  });
  result.restaurantsExisting = MARKETPLACE_RESTAURANTS.length - missingRestDefs.length;

  if (missingRestDefs.length > 0) {
    await prisma.restaurant.createMany({
      data: missingRestDefs.map((r) => ({
        userId: userByEmail.get(`kitchen.mp.${r.slug}@tomatolive.local`)!,
        name: r.name,
        cuisine: r.cuisine,
        address: r.address,
        area: r.area,
        city: r.city,
        lat: r.lat,
        lng: r.lng,
        avgPrepMins: r.avgPrepMins,
        rating: r.rating,
        ratingCount: r.ratingCount,
        offerText: r.offerText,
        imageUrl: CATEGORY_IMAGE_MAP[r.imageCategory],
        isOpen: true,
      })),
      skipDuplicates: true,
    });
    result.restaurantsCreated = missingRestDefs.length;

    const refreshedRests = await prisma.restaurant.findMany({
      where: { userId: { in: allUserIds } },
      select: { id: true, userId: true },
    });
    for (const r of refreshedRests) {
      restIdByUserId.set(r.userId, r.id);
    }
  }

  const restIdBySlug = new Map<string, string>();
  for (const r of MARKETPLACE_RESTAURANTS) {
    const uid = userByEmail.get(`kitchen.mp.${r.slug}@tomatolive.local`);
    const rid = uid ? restIdByUserId.get(uid) : undefined;
    if (rid) restIdBySlug.set(r.slug, rid);
  }

  // Deduplicate all menu items across marketplace restaurants in 1 single SELECT + batched createMany
  const allRestIds = Array.from(restIdBySlug.values());
  const existingMenuItems = await prisma.menuItem.findMany({
    where: { restaurantId: { in: allRestIds } },
    select: { restaurantId: true, name: true },
  });
  result.menuItemsExisting = existingMenuItems.length;

  const existingKeySet = new Set(
    existingMenuItems.map((m) => `${m.restaurantId}::${m.name.trim().toLowerCase()}`)
  );

  const seedItems = buildMarketplaceMenuItems();
  const toInsert = seedItems
    .map((item) => {
      const restaurantId = restIdBySlug.get(item.restaurantSlug);
      if (!restaurantId) return null;
      const key = `${restaurantId}::${item.name.trim().toLowerCase()}`;
      if (existingKeySet.has(key)) return null;
      existingKeySet.add(key);
      return {
        restaurantId,
        name: item.name,
        description: item.description,
        category: item.category,
        price: item.price,
        originalPrice: item.originalPrice,
        offerDiscountPct: item.offerDiscountPct,
        imageUrl: item.imageUrl,
        isVeg: item.isVeg,
        rating: item.rating,
        ratingCount: item.ratingCount,
        prepTimeMins: item.prepTimeMins,
        isBestseller: item.isBestseller,
        isPopular: item.isPopular,
        isRecommended: item.isRecommended,
        tags: item.tags,
        isAvailable: true,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // Batch insert in chunks of 100 for reliable PostgreSQL packet sizes & fast remote Neon writes
  const CHUNK_SIZE = 100;
  for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
    const chunk = toInsert.slice(i, i + CHUNK_SIZE);
    await prisma.menuItem.createMany({ data: chunk });
    result.menuItemsCreated += chunk.length;
  }

  return result;
}
