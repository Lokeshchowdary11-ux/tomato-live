import fs from 'fs';
import path from 'path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { createApp } from './server/app.ts';
import { env } from './server/config/env.ts';
import { logger } from './server/lib/logger.ts';
import { ensureDatabaseSchema } from './server/lib/bootstrapDb.ts';
import { checkRedisHealth } from './server/lib/redis.ts';
import { startDispatchWorkers, type StartedWorkers } from './server/modules/dispatch/dispatch.worker.ts';
import { seedDatabase, seedMarketplaceDatabase } from './prisma/seed-lib.ts';
import { prisma } from './server/lib/prisma.ts';

async function bootstrap() {
  const app = createApp();
  const isProd = env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (
          req.path.startsWith('/api') ||
          req.path.startsWith('/docs') ||
          req.path === '/openapi.json' ||
          req.path === '/health' ||
          req.path === '/ready' ||
          req.path === '/metrics'
        ) {
          next();
          return;
        }
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  let embeddedWorkers: StartedWorkers | null = null;
  let workerRetryTimer: NodeJS.Timeout | null = null;
  const runEmbeddedWorker = process.env.EMBEDDED_WORKER !== 'false';

  const maybeStartWorkers = async () => {
    if (!runEmbeddedWorker || embeddedWorkers) return;
    const redisHealth = await checkRedisHealth();
    if (!redisHealth.ok) {
      logger.warn('embedded_dispatch_worker_deferred', { reason: redisHealth.error });
      if (!workerRetryTimer) {
        workerRetryTimer = setInterval(() => {
          void maybeStartWorkers();
        }, 60000);
      }
      return;
    }
    if (workerRetryTimer) {
      clearInterval(workerRetryTimer);
      workerRetryTimer = null;
    }
    try {
      embeddedWorkers = startDispatchWorkers();
      logger.info('embedded_dispatch_worker_started', { mode: env.NODE_ENV });
    } catch (err) {
      logger.warn('embedded_dispatch_worker_skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info('tomato_live_api_started', {
      port: env.PORT,
      mode: env.NODE_ENV,
      evalHooksEnabled: env.ENABLE_EVAL_HOOKS,
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
    });

    void ensureDatabaseSchema().then(async (schema) => {
      if (schema.ready && process.env.SEED_ON_BOOT !== 'false' && !isProd) {
        try {
          await seedDatabase();
        } catch (err) {
          logger.warn('database_seed_boot_failed', {
            error: err instanceof Error ? err.message.split('\n')[0] : String(err),
          });
        }
      }
      if (schema.ready) {
        try {
          const itemCount = await prisma.menuItem.count();
          if (itemCount < 500) {
            const mp = await seedMarketplaceDatabase();
            logger.info('marketplace_seed_boot_completed', { ...mp, previousCount: itemCount });
          }
        } catch (err) {
          logger.warn('marketplace_seed_boot_failed', {
            error: err instanceof Error ? err.message.split('\n')[0] : String(err),
          });
        }
      }
      if (runEmbeddedWorker && schema.ready) {
        await maybeStartWorkers();
      }
    });
  });

  const shutdown = async () => {
    if (workerRetryTimer) clearInterval(workerRetryTimer);
    if (embeddedWorkers) {
      await embeddedWorkers.stop().catch(() => {});
    }
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_rejection', {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});

bootstrap().catch((err) => {
  logger.error('server_boot_failed', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
