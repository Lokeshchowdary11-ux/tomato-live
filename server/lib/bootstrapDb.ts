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

/**
 * Ensures the initial Prisma schema exists on the configured PostgreSQL database.
 * Uses only the static local migration file and is a fast no-op once tables are present.
 */
export async function ensureDatabaseSchema(): Promise<{ ready: boolean; migrated: boolean }> {
  if (!env.DATABASE_URL) {
    return { ready: false, migrated: false };
  }

  try {
    const check = await prisma.$queryRaw<Array<{ tbl: string | null }>>`
      SELECT to_regclass('public."DelayClassification"')::text AS "tbl"
    `;
    if (check[0]?.tbl) {
      return { ready: true, migrated: false };
    }

    const migrationPath = path.resolve(
      process.cwd(),
      'prisma',
      'migrations',
      '0001_init',
      'migration.sql'
    );
    if (!fs.existsSync(migrationPath)) {
      logger.warn('bootstrap_migration_file_missing', { migrationPath });
      return { ready: false, migrated: false };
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
        // Ignore already-exists errors on enums/tables/indexes during concurrent boots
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

    logger.info('database_schema_bootstrapped', { statementsExecuted: executed });
    return { ready: true, migrated: true };
  } catch (err) {
    logger.warn('database_schema_bootstrap_failed', {
      error: err instanceof Error ? err.message.split('\n')[0] : String(err),
    });
    return { ready: false, migrated: false };
  }
}
