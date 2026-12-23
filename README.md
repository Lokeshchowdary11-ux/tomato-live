# Tomato Live

**Intelligent Food Delivery and Real-Time Dispatch System** — built with React, TypeScript, Tailwind CSS, Express, Prisma ORM, PostgreSQL (Neon or self-hosted), Redis GEO & Pub/Sub (Redis Cloud, Upstash, or self-hosted), BullMQ 6.9.0 asynchronous workers, HMAC-SHA256 payment webhooks, Server-Sent Events (SSE), Leaflet maps, Swagger/OpenAPI 3.0.3, and Gemini AI grounded customer support.

## Architecture Overview

- **API Server (`server.ts`)**: Serves the compiled React SPA (`dist/`), REST APIs, Swagger UI (`/docs`), OpenAPI spec (`/openapi.json`), Prometheus metrics (`/metrics`), health/readiness probes (`/health`, `/ready`), and authenticated SSE tracking (`/api/orders/:id/track`). Runs an embedded BullMQ worker automatically unless `EMBEDDED_WORKER=false`.
- **Dispatch Worker (`worker.ts`)**: Dedicated persistent BullMQ worker process for multi-container deployments. Relays transactional PostgreSQL outbox events, queries Redis `GEOSEARCH` for nearby online riders, enforces capacity invariants in PostgreSQL (`FOR UPDATE` + `CHECK`), schedules durable 30s offer-expiry jobs, and re-dispatches expired/rejected offers.
- **Automatic Dependency & Prisma Setup**: `package.json` defines `"postinstall": "prisma generate"`, and `server/lib/bootstrapDb.ts` verifies migrations and dispatch indexes on boot.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architecture diagrams and all 9 technical walkthrough answers, and [docs/TEST_REPORT.md](docs/TEST_REPORT.md) for exact verified integration and stress-test results.

## Production Deployment

### Option 1: Docker Compose (Recommended — Co-Located PostgreSQL + Redis + API + Dedicated Worker)

Co-locating PostgreSQL 16 and Redis 7 on the same Docker network removes remote WAN RTT, enabling the system to reach the 300-orders-in-120s high-throughput target cleanly.

```bash
cp .env.example .env
# Required: set strong values for JWT_SECRET and PAYMENT_WEBHOOK_SECRET
# Optional: GEMINI_API_KEY, ADMIN_BOOTSTRAP_KEY, SMTP_* (or RESEND_API_KEY), ENABLE_EVAL_HOOKS=false
docker compose up --build -d

# Run idempotent seed data once (optional — preserves existing users, orders, payments)
docker compose exec api npm run db:seed
```

Services started by `docker-compose.yml`:
- **api**: runs `npx prisma migrate deploy && npx tsx server.ts` (`EMBEDDED_WORKER=false`, `SEED_ON_BOOT=false`, `ENABLE_EVAL_HOOKS=false` by default) with a `/health` healthcheck on port `3000`.
- **worker**: waits for `postgres`, `redis`, and `api` to be healthy, then runs `npx tsx worker.ts`.
- **postgres**: PostgreSQL 16 with persistent volume `tomato_pg_data`.
- **redis**: Redis 7 (`--appendonly yes`) with persistent volume `tomato_redis_data`.

### Option 2: Single-Container / Cloud Deployment (Neon PostgreSQL + Redis Cloud / Upstash)

1. Install dependencies (uses `bun.lock` or `npm install --legacy-peer-deps`; automatically runs `prisma generate` via `postinstall`):
   ```bash
   bun install --frozen-lockfile
   # or: npm install --legacy-peer-deps
   ```
2. Build the frontend bundle and apply migrations:
   ```bash
   npm run build
   npm run db:migrate
   npm run db:seed   # optional, idempotent
   ```
3. Run the production API server (embedded BullMQ worker starts automatically when `EMBEDDED_WORKER` is not `"false"`), or run API + dedicated worker separately:
   ```bash
   # Single-container production server (API + embedded BullMQ dispatch worker)
   NODE_ENV=production SEED_ON_BOOT=false npm start

   # Or two-process topology:
   NODE_ENV=production EMBEDDED_WORKER=false SEED_ON_BOOT=false npm start
   NODE_ENV=production npm run worker
   ```

> **Note on Remote Serverless PostgreSQL Latency:** Remote Neon PostgreSQL from external networks incurs ~1,000–1,200 ms RTT per SQL round trip. Single-RTT atomic PostgreSQL CTEs, pooled connections (`connection_limit=60`), shared `PSUBSCRIBE tracking:order:*` SSE fanout, Redis `rider:offers_empty` polling cache, `45s` sampled DB GPS persistence, and immediate outbox dispatch cut order pipeline time by ~3.3× (`20,937 ms` → `6,383 ms`). Physical WAN RTT and Redis provider quota still constrain 300-order end-to-end completion within 120 seconds unless PostgreSQL and Redis are co-located via `docker-compose.yml` (or paired with a non-quota-exhausted Redis Cloud `noeviction` instance).

### Vercel Frontend Proxy Configuration (`vercel.json`)

The live Vercel frontend (`https://tomato-live-mu.vercel.app/`) includes `vercel.json` rewrites forwarding `/api/:path*`, `/health`, `/ready`, `/metrics`, `/openapi.json`, and `/docs` to the persistent backend (`https://tomato-live.ai.studio`), where Express and the embedded BullMQ worker run continuously. To point a custom frontend deployment at a different backend origin, set `VITE_API_BASE_URL` at build time (consumed via `src/lib/api.ts`).

### Optional Email Configuration (Gmail SMTP or Resend)

All email variables are **optional**. If neither `RESEND_API_KEY` nor `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` is configured, core authentication (JWT, bcrypt, registration, login) and all M1–M7 features remain fully operational while password-reset email UI/endpoints gracefully report unavailable.

To enable 6-digit password reset emails via **Gmail SMTP** (without Resend):
```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=your-address@gmail.com
SMTP_PASS=your-16-char-gmail-app-password
MAIL_FROM="Tomato Live <your-address@gmail.com>"
RESET_CODE_TTL_MINUTES=10
```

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
| `DATABASE_URL` | PostgreSQL connection string (`connection_limit=60`, `pool_timeout=60`, Neon `sslmode=require` & `pgbouncer=true` auto-normalized) | required |
| `REDIS_URL` | Redis connection string supporting `redis://` and `rediss://` (Redis Cloud, self-hosted, or Upstash; TLS auto-enabled for `rediss://` or `REDIS_TLS=true`) | `redis://localhost:6379` |
| `VITE_API_BASE_URL` | Optional frontend API origin override when not using `vercel.json` rewrites | empty (same-origin) |
| `JWT_SECRET` | HS256 signing secret (required in production & Docker Compose) | required in prod |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook verification secret (eval test value: `whsec_aiopen_r2_test`) | required in prod |
| `GEMINI_API_KEY` | Server-side Gemini API key (`gemini-helium`; deterministic DB fallback available) | optional |
| `ENABLE_EVAL_HOOKS` | Enables `POST /api/eval/actors` | `false` |
| `EMBEDDED_WORKER` | Set `"false"` to disable embedded BullMQ worker when running dedicated `worker.ts` | enabled unless `"false"` |
| `SEED_ON_BOOT` | Auto-seed sample kitchens in dev boot (`false` in prod) | `false` in prod |
| `SEED_DEFAULT_PASSWORD` | Password used by `npm run db:seed` for seeded accounts | optional |
| `ADMIN_BOOTSTRAP_KEY` | Secret required in `X-Admin-Bootstrap-Key` header for `ADMIN` self-registration | optional |
| `DISPATCH_RADIUS_KM` | Initial Redis `GEOSEARCH` radius | `5` |
| `MAX_DISPATCH_RADIUS_KM` | Expanded Redis `GEOSEARCH` radius cap | `15` |
| `OFFER_TIMEOUT_SECONDS` | Rider offer expiry timeout | `30` |
| `RIDER_OFFLINE_SECONDS` | Inactivity threshold to exclude offline riders | `60` |
| `DEFAULT_RIDER_CAPACITY` | Default max concurrent orders per rider | `2` |
| `AVERAGE_RIDER_SPEED_KMH` | Haversine ETA riding speed | `25` |
| `WEBHOOK_TOLERANCE_SECONDS` | Max HMAC webhook timestamp skew | `300` |
| `CORS_ORIGIN` | Allowed CORS origin | `http://localhost:3000` |
| `RESEND_API_KEY` | Resend API key for password reset verification emails | optional |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | Optional SMTP credentials (supports Gmail SMTP `465`/`true`) | optional |
| `MAIL_FROM` | Sender address for password reset emails | `Tomato Live <no-reply@tomatolive.local>` |
| `RESET_CODE_TTL_MINUTES` | Expiry window for 6-digit password reset codes | `10` |

## Testing & Simulation

```bash
# Type check, build, and automated integration suite
npm run lint
npm run build
DATABASE_URL=... REDIS_URL=... PAYMENT_WEBHOOK_SECRET=<your_secret> ENABLE_EVAL_HOOKS=true npm test

# Simulator (100 riders, 200 orders via real HTTP APIs)
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run simulate

# Stress test (100 riders, 300 orders over 2 minutes)
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run simulate:stress

# Send a single correctly signed HMAC-SHA256 payment webhook
PAYMENT_WEBHOOK_SECRET=<your_secret> npm run mock:payment -- <order_id> <amount>
```

## Public GitHub & CI Hygiene

- `.env*` (except `.env.example`), `.neon`, `*.pem`, `*.key`, `node_modules/`, and `dist/` are excluded via `.gitignore` and `.dockerignore`.
- No real credentials, Redis tokens, API keys, or webhook secrets are committed anywhere.
- GitHub Actions CI (`.github/workflows/ci.yml`) uses `actions/checkout@v7`, `actions/setup-node@v7` (Node 22), and `oven-sh/setup-bun@v2`, provisions PostgreSQL 16 & Redis 7 services, installs via `bun install --frozen-lockfile`, generates Prisma Client, deploys migrations, and runs `lint`, `build`, and `test` (including `tests/integration.test.ts` and `tests/regression.test.ts`).
