import { PrismaClient } from '@prisma/client';
import { env } from '../config/env.ts';
import { logger } from './logger.ts';

const globalForPrisma = globalThis as unknown as {
  tomatoPrisma?: PrismaClient;
};

function createPrismaClient(): PrismaClient {
  const client = new PrismaClient({
    ...(env.DATABASE_URL ? { datasources: { db: { url: env.DATABASE_URL } } } : {}),
    log: [
      { level: 'error', emit: 'event' },
      ...(process.env.NODE_ENV === 'development'
        ? [{ level: 'warn' as const, emit: 'event' as const }]
        : []),
    ],
  });

  const firstMeaningfulLine = (raw: string): string =>
    raw
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) || 'Unknown Prisma error';

  client.$on('error' as never, (evt: { message?: string }) => {
    const msg = evt?.message || 'Unknown Prisma error';
    // Neon serverless Postgres closes idle TCP sockets; Prisma reconnects automatically on the next query.
    if (msg.includes('kind: Closed') || msg.includes('Server has closed the connection')) {
      logger.debug('prisma_idle_connection_closed', {
        message: 'PostgreSQL idle connection closed; Prisma pool will reconnect on next query.',
      });
      return;
    }
    // Expected concurrent unique-constraint races handled cleanly by callers (idempotency keys & pending offers)
    if (
      /Code:\s*`?23505`?|duplicate key value violates unique constraint/i.test(msg) &&
      (msg.includes('OrderIdempotencyKey') ||
        msg.includes('"customerId", key') ||
        msg.includes('RiderOffer_orderId_pending_unique'))
    ) {
      logger.debug('prisma_unique_race_handled', {
        message: firstMeaningfulLine(msg),
      });
      return;
    }
    logger.error('prisma_error', {
      message: msg
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(' — '),
    });
  });

  if (process.env.NODE_ENV === 'development') {
    client.$on('warn' as never, (evt: { message?: string }) => {
      logger.warn('prisma_warn', { message: firstMeaningfulLine(evt?.message || '') });
    });
  }

  return client;
}

export const prisma = globalForPrisma.tomatoPrisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.tomatoPrisma = prisma;
}

function isClosedConnectionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'P1017' ||
    msg.includes('kind: Closed') ||
    msg.includes('Server has closed the connection')
  );
}

export async function checkPostgresHealth(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  if (!env.DATABASE_URL) {
    return { ok: false, error: 'DATABASE_URL is not configured' };
  }
  const start = Date.now();
  try {
    const rows = await prisma.$queryRaw<Array<{ tbl: string | null }>>`
      SELECT to_regclass('public."Order"')::text AS "tbl"
    `;
    if (!rows[0]?.tbl) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: 'Database schema is not migrated (missing "Order" table)',
      };
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    // Retry once when Neon/PgBouncer drops an idle pooled socket
    if (isClosedConnectionError(err)) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        return { ok: true, latencyMs: Date.now() - start };
      } catch (retryErr) {
        return {
          ok: false,
          error:
            retryErr instanceof Error
              ? retryErr.message.split('\n')[0]
              : 'Database unreachable after reconnect',
        };
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message.split('\n')[0] : 'Database unreachable',
    };
  }
}
