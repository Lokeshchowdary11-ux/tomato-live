# Tomato Live

**Intelligent Food Delivery and Real-Time Dispatch System** — built with React, TypeScript, Tailwind CSS, Express, Prisma ORM, PostgreSQL (Neon or self-hosted), Redis GEO & Pub/Sub (Upstash or self-hosted), BullMQ 6.9.0 asynchronous workers, HMAC-SHA256 payment webhooks, Server-Sent Events (SSE), Leaflet maps, Swagger/OpenAPI 3.0.3, and Gemini AI grounded customer support.

## Architecture Overview

- **API Server (`server.ts`)**: Serves the compiled React SPA (`dist/`), REST APIs, Swagger UI (`/docs`), OpenAPI spec (`/openapi.json`), Prometheus metrics (`/metrics`), health/readiness probes (`/health`, `/ready`), and authenticated SSE tracking (`/api/orders/:id/track`).
- **Dispatch Worker (`worker.ts`)**: Persistent BullMQ worker process that relays transactional PostgreSQL outbox events, queries Redis `GEOSEARCH` for nearby online riders, enforces capacity invariants in PostgreSQL, schedules durable delayed 30s offer-expiry jobs, and re-dispatches expired/rejected offers.
- **Automatic Dependency & Prisma Setup**: `package.json` defines `"postinstall": "prisma generate"`, so every `npm install` or cloud deployment automatically generates Prisma Client.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for diagrams and invariant proofs, and [docs/TEST_REPORT.md](docs/TEST_REPORT.md) for the verified post-reset M1–M7 integration test report.

## Production Deployment

### Option 1: Docker Compose (Recommended — API + Dedicated BullMQ Worker)

```bash
cp .env.example .env
# Required: generate strong values for JWT_SECRET and PAYMENT_WEBHOOK_SECRET
# Optional: set GEMINI_API_KEY, ENABLE_EVAL_HOOKS=true (only for eval), SEED_DEFAULT_PASSWORD
docker compose up --build -d

# Run idempotent seed data once (optional — preserves existing users, orders, payments)
docker compose exec api npm run db:seed
```

Services started by `docker-compose.yml`:
- **api**: runs `npx prisma migrate deploy && npx tsx server.ts` (`EMBEDDED_WORKER=false`, `SEED_ON_BOOT=false`, `ENABLE_EVAL_HOOKS=false` by default) with a `/health` healthcheck on port `3000`.
- **worker**: waits for `postgres`, `redis`, and `api` to be healthy, then runs `npx tsx worker.ts`.
- **postgres**: PostgreSQL 16 with persistent volume `tomato_pg_data`.
- **redis**: Redis 7 (`--appendonly yes`) with persistent volume `tomato_redis_data`.

### Option 2: Managed Cloud (Neon PostgreSQL + Upstash Redis)

1. Install dependencies (automatically runs `prisma generate` via `postinstall`):
   ```bash
   npm install
   ```
2. Build the frontend bundle and apply migrations:
   ```bash
   npm run build
   npm run db:migrate
   npm run db:seed   # optional, idempotent
   ```
3. Run the production API server and persistent BullMQ worker as separate processes:
   ```bash
   # Process 1: API + static frontend (port 3000)
   NODE_ENV=production EMBEDDED_WORKER=false SEED_ON_BOOT=false npm start

   # Process 2: Persistent BullMQ dispatch & expiry worker
   NODE_ENV=production npm run worker
   ```

> **Note on Serverless Database Latency:** Remote cross-region serverless PostgreSQL adds network RTT per query (~350–1000 ms), which slows full order-lifecycle stress tests compared to co-located PostgreSQL/Redis (`docker-compose.yml`). For the 300-orders-in-120s high-throughput target, run PostgreSQL and Redis co-located with the API and worker.

### Endpoints & Observability

- **Web App**: `http://localhost:3000`
- **Swagger UI**: `http://localhost:3000/docs`
- **OpenAPI 3.0.3 Spec**: `http://localhost:3000/openapi.json`
- **Health / Readiness / Metrics**: `/health`, `/ready`, `/metrics`

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `3000` |
| `NODE_ENV` | Runtime mode (`development` or `production`) | `development` |
| `APP_URL` | Public base URL of the deployment | `http://localhost:3000` |
| `DATABASE_URL` | PostgreSQL connection string (Neon `sslmode=require` & `pgbouncer=true` auto-normalized) | required |
| `REDIS_URL` | Redis connection string (`rediss://` auto-normalized for `.upstash.io`) | `redis://localhost:6379` |
| `JWT_SECRET` | HS256 signing secret (required in production & Docker Compose) | required in prod |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook verification secret (required in production & Docker Compose) | required in prod |
| `GEMINI_API_KEY` | Server-side Gemini API key (optional; deterministic DB fallback available) | optional |
| `ENABLE_EVAL_HOOKS` | Enables `POST /api/eval/actors` | `false` |
| `EMBEDDED_WORKER` | Run BullMQ worker inside `server.ts` (`false` in prod when running `worker.ts`) | `false` in prod |
| `SEED_ON_BOOT` | Auto-seed sample kitchens in dev boot (`false` in prod) | `false` in prod |
| `SEED_DEFAULT_PASSWORD` | Password used by `npm run db:seed` for seeded accounts | optional |
| `ADMIN_BOOTSTRAP_KEY` | Header secret enabling admin self-registration when an admin already exists | optional |
| `DISPATCH_RADIUS_KM` | Initial Redis `GEOSEARCH` radius | `5` |
| `MAX_DISPATCH_RADIUS_KM` | Expanded Redis `GEOSEARCH` radius cap | `15` |
| `OFFER_TIMEOUT_SECONDS` | Rider offer expiry timeout | `30` |
| `RIDER_OFFLINE_SECONDS` | Inactivity threshold to exclude offline riders | `60` |
| `DEFAULT_RIDER_CAPACITY` | Default max concurrent orders per rider | `2` |
| `AVERAGE_RIDER_SPEED_KMH` | Haversine ETA riding speed fallback | `25` |
| `WEBHOOK_TOLERANCE_SECONDS` | Max HMAC webhook timestamp skew | `300` |
| `CORS_ORIGIN` | Allowed CORS origin | `http://localhost:3000` |
| `RESEND_API_KEY` | Resend API key for password reset verification emails | optional |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | SMTP server credentials for password reset emails (alternative to Resend) | optional |
| `MAIL_FROM` | Sender address for password reset emails | `Tomato Live <no-reply@tomatolive.local>` |
| `RESET_CODE_TTL_MINUTES` | Expiry window for 6-digit password reset codes | `10` |

## Monetary Units

All monetary values (`MenuItem.price`, `Order.total`, `Payment.amount`, webhook `data.amount`) are stored as PostgreSQL `NUMERIC(10,2)` and exposed as major currency units (INR) in JSON API payloads.

## Mandatory API Endpoints

- `POST /api/orders` (requires `Idempotency-Key` header)
- `POST /api/orders/:id/status`
- `POST /api/riders/:id/location`
- `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id`
- `GET /api/orders/:id/track` (authenticated SSE)
- `GET /api/riders/:id/offers` (returns `{ offers: [{ offer_id, order_id }] }`)
- `POST /api/payments/webhook` (requires `X-Signature: t=<unix>,v1=<hex>`)
- `POST /api/support/ask`
- `POST /api/eval/actors` (enabled only when `ENABLE_EVAL_HOOKS=true`)
- `GET /docs`

## Testing & Simulation

```bash
# Run type check, build, and automated suite
npm run lint
npm run build
DATABASE_URL=... REDIS_URL=... PAYMENT_WEBHOOK_SECRET=<your_secret> ENABLE_EVAL_HOOKS=true npm test

# Simulator (default: 100 riders, 200 orders via real HTTP APIs)
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run simulate

# Stress test (100 riders, 300 orders over 2 minutes)
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run simulate:stress

# Send a single correctly signed HMAC-SHA256 payment webhook
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run mock:payment -- <order_id> <amount>
```

## Public GitHub Submission Checklist

- `.env*` (except `.env.example`), `.neon`, `*.pem`, `*.key`, `node_modules/`, and `dist/` are excluded via `.gitignore` and `.dockerignore`.
- No real database credentials, Redis tokens, API keys, or webhook secrets are committed in source files, docs, or compose defaults.
- `docker-compose.yml` enforces explicit `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` via `.env` and defaults `ENABLE_EVAL_HOOKS=false`.
- GitHub Actions CI (`.github/workflows/ci.yml`) provisions ephemeral Postgres 16 & Redis 7 services and runs `npm install`, `prisma generate`, `prisma migrate deploy`, `npm run lint`, `npm run build`, and `npm test`.
