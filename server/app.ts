import crypto from 'crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.ts';
import { errorHandler } from './lib/errors.ts';
import { logger } from './lib/logger.ts';
import { metrics } from './lib/metrics.ts';
import { checkPostgresHealth } from './lib/prisma.ts';
import { checkRedisHealth, verifyRedisCapabilities } from './lib/redis.ts';
import { getDispatchWorkerStatus } from './modules/dispatch/dispatch.worker.ts';
import { isEmailDeliveryConfigured } from './lib/mailer.ts';
import { openApiSpec } from './openapi.ts';
import { authRouter } from './modules/auth/auth.routes.ts';
import { restaurantsRouter } from './modules/restaurants/restaurants.routes.ts';
import { menuRouter } from './modules/menu/menu.routes.ts';
import { ordersRouter } from './modules/orders/orders.routes.ts';
import { ridersRouter } from './modules/riders/riders.routes.ts';
import { paymentsRouter } from './modules/payments/payments.routes.ts';
import { trackingRouter } from './modules/tracking/tracking.routes.ts';
import { supportRouter } from './modules/support/support.routes.ts';
import { analyticsRouter } from './modules/analytics/analytics.routes.ts';
import { evalRouter } from './modules/eval/eval.routes.ts';

export function createApp() {
  const app = express();
  app.set('trust proxy', true);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    })
  );

  // Scoped CORS policy when CORS_ORIGIN is configured
  const allowedOrigins = env.CORS_ORIGIN
    ? env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
    : [];
  if (allowedOrigins.length > 0) {
    app.use(
      cors({
        origin: allowedOrigins,
        credentials: false,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
          'Authorization',
          'Content-Type',
          'Idempotency-Key',
          'X-Request-Id',
          'X-Signature',
          'X-Admin-Bootstrap-Key',
        ],
      })
    );
  }

  // Capture raw request body exclusively for webhook HMAC verification before JSON parsing
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        if ((req as Request).originalUrl?.startsWith('/api/payments/webhook')) {
          (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    })
  );

  // Request ID & structured request telemetry
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = req.header('X-Request-Id') || crypto.randomUUID();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const start = Date.now();
    metrics.inc('http_requests_total');

    res.on('finish', () => {
      if (req.path.startsWith('/api/')) {
        logger.info('http_request', {
          requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Date.now() - start,
        });
      }
    });
    next();
  });

  // Liveness, readiness, and Prometheus metrics
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live-api',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', async (req, res) => {
    const includeDetails = req.query.details === '1';
    const [postgres, rawRedis, redisCapabilities] = await Promise.all([
      checkPostgresHealth(),
      checkRedisHealth(),
      includeDetails ? verifyRedisCapabilities() : Promise.resolve(undefined),
    ]);
    const capabilitiesFailed = Boolean(
      redisCapabilities && (!redisCapabilities.luaOk || !redisCapabilities.geoOk)
    );
    const redis =
      capabilitiesFailed && rawRedis.ok
        ? {
            ...rawRedis,
            ok: false,
            error:
              redisCapabilities?.errors?.[0] ||
              'Redis failed required Lua/GEO capability checks',
          }
        : rawRedis;
    const ready = postgres.ok && redis.ok;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'degraded',
      dependencies: {
        postgres,
        redis,
        ...(redisCapabilities ? { redis_capabilities: redisCapabilities } : {}),
        ...(includeDetails ? { worker: getDispatchWorkerStatus() } : {}),
        gemini_configured: Boolean(env.GEMINI_API_KEY),
        email_configured: isEmailDeliveryConfigured(),
        payment_webhook_configured: Boolean(env.PAYMENT_WEBHOOK_SECRET),
        eval_hooks_enabled: env.ENABLE_EVAL_HOOKS,
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(metrics.toPrometheus());
  });

  // OpenAPI JSON & Swagger UI at /docs
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, { customSiteTitle: 'Tomato Live API Docs' }));

  // Mandatory API routes
  app.use('/api/auth', authRouter);
  app.use('/api/restaurants', restaurantsRouter);
  app.use('/api/menu', menuRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/analytics', analyticsRouter);
  app.use('/api/eval', evalRouter);

  // Unknown API route JSON 404
  app.use('/api/*', (_req, res) => {
    res.status(404).json({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: 'Requested API endpoint does not exist',
      },
    });
  });

  app.use(errorHandler);
  return app;
}
