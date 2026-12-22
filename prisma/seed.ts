import 'dotenv/config';
import { prisma } from '../server/lib/prisma.ts';
import { getRedis } from '../server/lib/redis.ts';
import { seedDatabase } from './seed-lib.ts';

async function main() {
  console.log('Seeding Tomato Live PostgreSQL database...');
  const summary = await seedDatabase();
  console.log('Seed complete:', JSON.stringify(summary));
}

main()
  .catch((err) => {
    console.error('Seed error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  })
  .finally(async () => {
    try {
      getRedis().disconnect();
    } catch {
      // Ignore if Redis was never initialized
    }
    await prisma.$disconnect();
  });
