import fs from 'fs';
import path from 'path';
import { prisma } from './prisma.ts';
import { env } from '../config/env.ts';
import { logger } from './logger.ts';

function splitSqlStatements(sql: string): string[] {
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  return withoutComments
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

async function applyMigrationFile(fileName: string): Promise<number> {
  const migrationPath = path.resolve(process.cwd(), 'prisma', 'migrations', fileName, 'migration.sql');
  if (!fs.existsSync(migrationPath)) {
    logger.warn('bootstrap_migration_file_missing', { migrationPath });
    return 0;
  }

  const sql = fs.readFileSync(migrationPath, 'utf8');
  const statements = splitSqlStatements(sql);
  let executed = 0;

  for (const stmt of statements) {
    try {
      await prisma.$executeRawUnsafe(stmt);
      executed += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Ignore already-exists errors on enums/tables/indexes/constraints during concurrent boots
      if (
        msg.includes('42710') ||
        msg.includes('42P07') ||
        msg.toLowerCase().includes('already exists')
      ) {
        continue;
      }
      throw err;
    }
  }
  return executed;
}

/**
 * Ensures the Prisma schema tables exist on the configured PostgreSQL database.
 * Uses only static local migration files and is a fast no-op once tables are present.
 */
export async function ensureDatabaseSchema(): Promise<{ ready: boolean; migrated: boolean }> {
  if (!env.DATABASE_URL) {
    return { ready: false, migrated: false };
  }

  try {
    let migrated = false;
    let totalExecuted = 0;

    const initCheck = await prisma.$queryRaw<Array<{ tbl: string | null }>>`
      SELECT to_regclass('public."DelayClassification"')::text AS "tbl"
    `;
    if (!initCheck[0]?.tbl) {
      totalExecuted += await applyMigrationFile('0001_init');
      migrated = true;
    }

    const resetCheck = await prisma.$queryRaw<Array<{ tbl: string | null }>>`
      SELECT to_regclass('public."PasswordResetCode"')::text AS "tbl"
    `;
    if (!resetCheck[0]?.tbl) {
      totalExecuted += await applyMigrationFile('0002_password_reset');
      migrated = true;
    }

    const dispatchIdxCheck = await prisma.$queryRaw<Array<{ idx: string | null }>>`
      SELECT to_regclass('public."RiderOffer_orderId_pending_unique"')::text AS "idx"
    `;
    if (!dispatchIdxCheck[0]?.idx) {
      totalExecuted += await applyMigrationFile('0003_dispatch_optimization');
      migrated = true;
    }

    const marketplaceColCheck = await prisma.$queryRaw<Array<{ present: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'MenuItem'
          AND column_name = 'isVeg'
      ) AS "present"
    `;
    if (!marketplaceColCheck[0]?.present) {
      totalExecuted += await applyMigrationFile('0004_marketplace_expansion');
      migrated = true;
    }

    if (migrated) {
      logger.info('database_schema_bootstrapped', { statementsExecuted: totalExecuted });
    }
    return { ready: true, migrated };
  } catch (err) {
    logger.warn('database_schema_bootstrap_failed', {
      error: err instanceof Error ? err.message.split('\n')[0] : String(err),
    });
    return { ready: false, migrated: false };
  }
}
