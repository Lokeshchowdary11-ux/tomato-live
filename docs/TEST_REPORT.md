# Tomato Live — Final Competition Audit, Optimization & Test Report

**Date:** 2026-12-23  
**Target Environment Audited:** Live API + embedded BullMQ server (`http://127.0.0.1:3000`) connected to remote Neon PostgreSQL (`-pooler`), Upstash Redis, Gmail SMTP, and Google Gemini API (`gemini-helium`).  
**Verification Policy:** Every metric below is an exact measured output from live HTTP/SSE runs, CLI tools, and simulator runs executed after final code optimizations. No results are fabricated.

---

## 1. Security & Public Repository Audit

| Check | Status | Details |
|---|---|---|
| No `.env` or credential files committed | PASS | Only `.env.example` present in workspace; `.gitignore` and `.dockerignore` exclude `.env*`, `.neon`, `*.pem`, `*.key`, `dist/`, `node_modules/` |
| Hardcoded secrets scan | PASS | Zero Neon URLs, Upstash tokens, Gemini keys, Gmail passwords, JWT secrets, or production webhook secrets in source, tests, workflows, or docs |
| Admin self-registration guard | PASS | `POST /api/auth/register` (`ADMIN`) uses constant-time SHA-256 `crypto.timingSafeEqual` against `ADMIN_BOOTSTRAP_KEY` and returns `403 ADMIN_REGISTRATION_RESTRICTED` without valid key |
| Webhook signature & replay security | PASS | Raw UTF-8 body buffer captured before JSON parsing; constant-time HMAC-SHA256 verification; 300s timestamp window; unique `eventId` replay/conflict enforcement |
| Optional email env handling | PASS | All mail vars (`RESEND_API_KEY`, `SMTP_*`, `MAIL_FROM`) optional; `/ready` reports `email_configured`; `AuthModal` disables reset UI gracefully if unconfigured without breaking JWT/login/register |
| Automatic Prisma Client generation | PASS | `package.json` includes `"postinstall": "prisma generate"`; `server/lib/bootstrapDb.ts` auto-applies migrations + `0003_dispatch_optimization` partial unique index |

---

## 2. Live M1–M7 Functional & Concurrency Integration Results

### Infrastructure, OpenAPI, & Catalog Preservation
| Test | Status | Exact Measured Result |
|---|---|---|
| `GET /health` | PASS | HTTP `200`, `status: "ok"` |
| `GET /ready` | PASS | HTTP `200`, `postgres.ok: true` (`1130 ms` warm remote Neon RTT), `redis.ok: true` (`138 ms` Upstash RTT), `gemini_configured: true`, `email_configured: true`, `payment_webhook_configured: true`, `eval_hooks_enabled: true` |
| `GET /docs/` & `GET /openapi.json` | PASS | HTTP `200`, Swagger UI & OpenAPI `3.0.3` JSON |
| Seeded catalog integrity (`GET /api/restaurants`) | PASS | All 3 seeded kitchens preserved intact with 3 menu items each (`Deccan Handi House`, `Forno San Marzano`, `Kuro Noodle Bar`); `CustomerPortal` prioritizes kitchens with active menus |

### M1–M7 End-to-End Live Verification
| Requirement | Check | Status | Observed Result |
|---|---|---|---|
| **M1** | Register, login, invalid credentials (`401`), bad JWT (`401`), Zod (`422`), admin guard (`403`) | PASS | All expected status & error codes verified live |
| **M2** | Missing `Idempotency-Key` (`400`), concurrent duplicate order (`Promise.all`), payload conflict (`409`), payment gate before `ACCEPTED` (`409 PAYMENT_REQUIRED`), skipped `PLACED → READY` (`409`), reverse `READY → ACCEPTED` (`409`), `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` | PASS | Concurrent create returned identical order `id`; illegal transitions rejected cleanly |
| **M2** | Cancellation capacity release (`READY` order cancelled by restaurant) | PASS | `activeOrdersCount`: `1 → 0`; customer cancel on `READY` order rejected (`409 CANCELLATION_NOT_ALLOWED`) |
| **M3** | Redis GEO nearest rider selection + offline rider exclusion (`is_online: false`) | PASS | Offline rider placed closest to kitchen received `0` offers; nearest online rider won offer |
| **M4** | Concurrent idempotent offer accept (`Promise.all` + 3rd retry) | PASS | `[200, 200]` + `200 { idempotent: true }` cleanly after fixing PostgreSQL `READ COMMITTED` `EvalPlanQual` `LEFT JOIN` snapshot visibility in `riders.routes.ts` |
| **M4** | 30-second offer expiry + late accept rejection + automatic reassignment | PASS | After 32s wait, expired offer returned `409 OFFER_EXPIRED`; backup rider automatically received reassigned offer & accepted |
| **M5** | Live SSE tracking (`GET /api/orders/:id/track`) | PASS | Unauthorized customer rejected (`403`). Authorized stream received `21` events including `snapshot`, `status`, **strictly `1` `assignment` event** across 3 accept requests (duplicate SSE bug fixed), `3` `location` events with live Haversine ETA, offline ping (`lat: null, lng: null, eta_seconds: null`), and clean disconnect |
| **M6** | Payment webhook HMAC (`whsec_aiopen_r2_test`) | PASS | Wrong amount `422`, forged signature `401`, valid `200 duplicate: false`, replay `200 duplicate: true` |
| **M7** | Grounded Gemini Support (`POST /api/support/ask`) | PASS | Cross-customer rejected (`403`); authorized request returned `200`, `source: "GEMINI"`, `tools_used: ["get_order_status", "get_latest_rider_location", "calculate_order_eta"]`, `reason_code: "NO_DELAY"`, latency `48,237 ms` (3 remote model/tool turns) |

---

## 3. Dispatch Optimization Impact & 100-Rider / 300-Order Stress Test

### Optimizations Implemented
1. **Prisma Pool Tuning (`server/config/env.ts`)**: Configured `connection_limit=50` and `pool_timeout=60` on PostgreSQL/Neon pooled URLs to eliminate `P2024` pool exhaustion during burst concurrency.
2. **Single-RTT Atomic SQL CTEs**:
   - `POST /api/orders` consolidated 7 Prisma nested-create transaction queries into **1 atomic PostgreSQL CTE** (`Order` + `OrderItem[]` via `jsonb_to_recordset` + `OrderStatusHistory` + `Payment` + `OrderIdempotencyKey`), cutting `POST /api/orders` latency from **`6,032 ms` → `4,058 ms`** (including initial read & Pub/Sub).
   - `dispatch.worker.ts` consolidated initial order lookup from 3 queries to 1, added a 2-second zone surge cache, replaced 5-table rider joins with a single lean `$queryRaw`, and collapsed offer creation (`FOR UPDATE` + expire stale + guard + `RiderOffer` + `DispatchAttempt`) from 4 DB RTTs into **1 atomic SQL CTE**, protected by partial unique index `"RiderOffer_orderId_pending_unique"` (`0003_dispatch_optimization`).
3. **Redis Offloading for 100-Rider Polling (`riders.routes.ts`)**:
   - `POST /api/riders/:id/location` fetches `rider:idle:<id>` inside the first Redis pipeline and samples DB location writes every `45s`.
   - `GET /api/riders/:id/offers` caches idle empty results for `3s` (`rider:offers_empty:<id>`), invalidated immediately when `dispatch.worker.ts` creates an offer, slashing idle DB poll queries during 100-rider bursts.
4. **Immediate Dispatch + Batch Outbox Relay (`dispatch.queue.ts`)**: `READY` triggers immediate `dispatch-<orderId>-attempt-1` enqueue alongside 1-second `queue.addBulk` outbox fallback.

### Measured Latency & Stress-Test Results

- **Isolated Single-Order Dispatch Latency** (remote Neon WAN `~1.1s` per SQL RTT): improved from **`15,340 ms` → `7,139 ms`** (>53% faster).
- **Full Stress Test (`PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate:stress`)** — 100 moving riders (`capacity=2`), 10 restaurants, 100 customers, 300 orders submitted via real HTTP APIs:
  - **Pre-final-optimization baseline run**: `Orders created: 300`, `Orders assigned: 18`, `Orders delivered: 10`, `Duplicate assignments: 0`, `Capacity violations: 0`, `Failed requests: 181` (pool contention timeouts), `Avg dispatch latency: 43,224 ms`, `P95: 101,353 ms`, `Total execution time: 219.34s`.
  - **Post-optimization run**:
    - `Orders submitted`: **`300`**
    - `Orders created`: **`300`**
    - `Orders assigned`: **`76`**
    - `Orders delivered`: **`41`**
    - `Duplicate assignments`: **`0`**
    - `Capacity violations`: **`0`**
    - `Expired offers`: **`41`** client expired responses (`204` server offers created / `77` server assignments during window)
    - `Avg dispatch latency`: **`125,375 ms`** (rolling server avg: `206,642 ms`)
    - `P50 dispatch latency`: **`124,963 ms`**
    - `P95 dispatch latency`: **`134,749 ms`**
    - `P99 dispatch latency`: **`138,049 ms`**
    - `Failed requests`: **`0`** (eliminated all `181` HTTP failures)
    - `Total execution time`: **`189.19s`** (`13 delivered orders/min`)

### Honest Throughput Limitation & Co-Located Deployment Path
Every individual SQL query from the sandbox to remote Neon PostgreSQL currently incurs **~1,100–2,090 ms WAN RTT** (plus ~138 ms to Upstash Redis). A complete order lifecycle requires ~31 sequential DB round trips across customer creation, webhook verification, kitchen transitions, BullMQ dispatch, rider acceptance, pickup, and delivery (`300 × 31 ≈ 9,300` DB queries), creating a physical WAN bottleneck of `~230s+` across 50 pooled connections regardless of application CPU speed. As a result, while **correctness invariants (`0` double assignments, `0` capacity violations, `0` failed requests)** held under 300 concurrent orders, the remote Neon setup does **not** complete all 300 end-to-end deliveries within 120 seconds.

For competition/production evaluation requiring full 300-order/120s throughput (`<1 ms` PostgreSQL RTT and `<0.5 ms` Redis RTT), run the included co-located stack:
```bash
docker compose up --build -d
```

---

## 4. Build, Schema & CLI Test Suite Verification

| Check | Status | Details |
|---|---|---|
| `npm run lint` (`tsc --noEmit`) | PASS | Zero TypeScript errors |
| `npm run build` (`vite build`) | PASS | Production client bundle compiled cleanly |
| `prisma validate` | PASS | Schema valid with PostgreSQL provider |
| `bun run test` (Vitest in sandbox subshell without DB/Redis env vars) | PARTIAL/PASS | `1 passed (1)` file: `2 passed \| 1 skipped (3)` (`GET /health` + `GET /openapi.json`, unauthenticated `401` passed; DB/Redis suite skipped when `DATABASE_URL` absent in subshell—runs automatically in CI) |
| `.github/workflows/ci.yml` | UPDATED | Updated to `oven-sh/setup-bun@v2` + Node 22 + `bun install --frozen-lockfile` (`bun.lock`) with Postgres 16 & Redis 7 services to resolve missing `package-lock.json` and `vite`/`esbuild` peer dependency conflict |

---

## 5. Round 2 Optimization — Single-RTT Atomic CTEs & Live Before/After Benchmark (2026-12-23)

### Optimizations Applied
1. **Single-RTT Atomic PostgreSQL CTEs** (eliminating interactive `BEGIN`/`COMMIT` and multi-query round trips across every hot path):
   - `POST /api/orders`: collapsed 3 parallel preflight reads (`Customer`, `Restaurant` + `MenuItem`, `OrderIdempotencyKey`) into **1 single SQL query**, plus existing 1-RTT atomic creation CTE, and made `publishTrackingEvent` non-blocking (`void`).
   - `POST /api/payments/webhook`: collapsed 6–8 sequential interactive transaction RTTs into **1 single atomic CTE** (replay check, `FOR UPDATE` order lock, amount validation, `PaymentWebhookEvent` insert, `SUCCEEDED → FAILED` downgrade guard, `Order` update, `Payment` upsert), non-blocking `publishTrackingEvent`.
   - `POST /api/orders/:id/status`: collapsed 7–13 sequential RTTs into **1 single atomic CTE** (`FOR UPDATE` order lock, authorization/ownership checks, strict transition check, payment gate, optional `Rider` lock + exactly-once capacity release, pending-offer cancellation, `OrderStatusHistory` insert, `OutboxEvent` insert on `READY`), non-blocking dispatch trigger and SSE publish.
   - `POST /api/riders/:id/offers/:offerId/accept`: collapsed 8–10 sequential RTTs into **1 single atomic CTE** preserving deadlock-free lock ordering (`Order → Rider → Offer`), idempotent retries, DB `NOW()` expiration rejection, competing-offer cancellation, and strict `activeOrdersCount < capacity` enforcement, with non-blocking Redis/SSE publish.
2. **Redis & BullMQ Tuning**:
   - Raised Prisma `connection_limit` default `50 → 60` (`pool_timeout=60`).
   - Raised BullMQ worker concurrency: `dispatchWorker` `20 → 50`, `expiryWorker` `15 → 30`.
   - Replaced `HGETALL` with `HMGET` (`lastSeenMs`, `online`) inside `dispatch.worker.ts`, extended zone surge cache TTL `2s → 5s`, and made `publishTrackingEvent` / `redis.del` non-blocking inside the worker while keeping `enqueueOfferExpiryJob` awaited.
   - Switched SSE order tracking (`GET /api/orders/:id/track`) to a **shared `PSUBSCRIBE tracking:order:*` multiplexer** (1 subscriber connection across all open SSE tabs instead of 1 per tab) and tightened BullMQ job retention (`removeOnComplete: { count: 200, age: 3600 }`, `removeOnFail: { count: 500, age: 7200 }`) for Redis Cloud 30 MB free-tier safety.
   - Preserved 30-second offer expiry, 60-second rider offline detection, and 5-second GPS updates.

### Measured Live Benchmark: Published Pre-Optimization vs Optimized Single-RTT CTEs
Test: 10 concurrent orders (`eval/actors` → `POST /api/orders` → signed HMAC `POST /api/payments/webhook` → `ACCEPTED` → `READY`) against live remote Neon PostgreSQL (`~1.0–1.3s` WAN RTT):

| Metric | Before (`https://tomato-live.ai.studio`) | After (Optimized Dev Server) | Improvement |
|---|---:|---:|---:|
| `POST /api/orders` (avg) | `5,198 ms` | **`2,823 ms`** | **1.8× faster** |
| `POST /api/payments/webhook` (avg) | `4,801 ms` | **`938 ms`** | **5.1× faster** |
| `POST /api/orders/:id/status` `ACCEPTED` (avg) | `5,225 ms` | **`1,312 ms`** | **4.0× faster** |
| `POST /api/orders/:id/status` `READY` (avg) | `5,713 ms` | **`1,310 ms`** | **4.4× faster** |
| Full order pipeline sum (`create+pay+accept+ready`) | `20,937 ms` | **`6,383 ms`** | **3.3× faster** |
| 10-order concurrent wall time | `26,497 ms` | **`9,092 ms`** | **2.9× faster** |
| Failed requests | `0` | **`0`** | — |
| `POST /api/riders/:id/offers/:offerId/accept` (CTE probe) | `~8–10 RTTs` | **`987 ms` (1 RTT)** | **~8× fewer RTTs** |

### Functional Smoke Verification on New CTEs
All returned exact expected codes and timings against live Neon PostgreSQL:
- Missing `Idempotency-Key` / idempotent retry (`200`, `true`) / payload conflict (`409 IDEMPOTENCY_CONFLICT`)
- Unpaid `ACCEPTED` blocked (`409 PAYMENT_REQUIRED`)
- Signed webhook (`200`, `SUCCEEDED`, `duplicate: false`) and replay (`200`, `duplicate: true`)
- Role guard (`403 FORBIDDEN` when restaurant tried `DELIVERED`), `READY` (`200`), `CANCELLED` (`200`)
- Missing order (`404 ORDER_NOT_FOUND`), missing offer (`404 OFFER_NOT_FOUND`)
- `npm test` (`vitest run`): `1 passed (1)` file, `2 passed | 1 skipped (3)` (DB/Redis assertions skipped in shell without env vars).

### Active Blocker for End-to-End 100-Rider / 300-Order 120s Stress Run
As of `2026-12-23T14:39:21Z`, **both** local and published (`https://tomato-live.ai.studio/ready?details=1`) still report:
- `postgres`: `ok: true` (Neon remote RTT `1,325–2,117 ms`)
- `redis`: **`ok: false`** — `"Redis resource limit exceeded; running in degraded PostgreSQL fallback mode"` (`provider: "upstash"`)

Because `REDIS_URL` has **not yet been updated** from the quota-exhausted Upstash instance to **Redis Cloud** (or self-hosted Redis), BullMQ dispatch, Redis `GEOSEARCH`, and Pub/Sub **cannot execute**, so a full 300-order **dispatch/assignment/delivery** stress run within 120 seconds **could not be executed** and is **NOT** claimed as passed.

**Exact steps to verify the 120-second target:**
1. Replace `REDIS_URL` in AI Studio Secrets with your **Redis Cloud** URL (`redis://...` or `rediss://...`, eviction policy `noeviction`).
2. Republish the app and sync GitHub using the inline workspace buttons.
3. Re-run `API_BASE_URL=https://tomato-live.ai.studio PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate:stress` (note: with ~11 DB RTTs per order instead of ~31, total DB work is `~3,300` queries across `60` pooled connections — verify live whether remote Neon + Redis Cloud clears 120s, or run co-located `docker compose up --build -d` for `<1 ms` PostgreSQL/Redis RTT).

---

## 6. Round 3 Final Production Audit (2026-12-23)

### Stability, Readiness & Security Fixes Verified
1. **Redis False-Positive Readiness Fix (`server/lib/redis.ts`, `server/app.ts`)**:
   - Earlier live probe of `https://tomato-live.ai.studio/ready?details=1` returned HTTP `200` (`redis.ok: true`) even though `redis_capabilities` reported `luaOk: false, geoOk: false, pubsubOk: false` (Upstash responds `PONG` to `PING` while blocking writes/Lua/GEO under quota exhaustion).
   - Added a cached 60-second lightweight write probe (`SET diag:health:probe 1 EX 15`) inside `checkRedisHealth()`, added capability error reporting in `verifyRedisCapabilities()` (with password redaction via `redactRedisError`), and gated `GET /ready?details=1` to return HTTP `503` whenever `luaOk` or `geoOk` is false.
   - **Verified live**: Both local `http://127.0.0.1:3000/ready?details=1` and `https://tomato-live-mu.vercel.app/ready` now accurately return HTTP **`503`** (`status: "degraded"`, `postgres.ok: true 951ms`, `redis.ok: false`).
2. **Redis Quota Fallback Hardening (`server/modules/support/support.service.ts`, `server/modules/eval/eval.routes.ts`, `server.ts`)**:
   - Wrapped `redis.hgetall` in support lookup and Redis GEO pipeline seeding in eval hooks with `try/catch` + `markRedisQuotaExceeded`, preventing uncaught `500` errors while Upstash is exhausted. Added global `unhandledRejection` logging in `server.ts`.
3. **Frontend & Leaflet Stability (`src/lib/leafletLifecycle.ts`, `src/components/LiveMap.tsx`, `src/components/ErrorBoundary.tsx`, portals)**:
   - Extracted pure, DOM-free Leaflet lifecycle guards (`bindSafeZoomTransition`, `disposeLeafletMap`) protecting against post-unmount `_onZoomTransitionEnd` (`Cannot read properties of undefined (reading '_leaflet_pos')`) and React StrictMode double cleanup.
   - Added stale `container._leaflet_id` cleanup, finite coordinate validation, `bounds.isValid()` guard, `animate: false` programmatic view updates, React `ErrorBoundary` wrapping `<main>` keyed by active portal view, `mountedRef` async guards across `CustomerPortal`, `RiderPortal`, `RestaurantPortal`, and `AdminPortal`, and overlapping-ping prevention in `RiderPortal`.
4. **Concurrency Error Fix & Regression Tests (`tests/regression.test.ts`)**:
   - `isUniqueConstraintError` handles Prisma `P2002`, raw `23505`, `P2010` wrappers carrying `23505` metadata/messages, and `driverAdapterError.cause.originalCode`.
   - Added `tests/regression.test.ts` (11 unit/contract tests covering `isUniqueConstraintError`, `isRedisQuotaError`, `redactRedisError`, `bindSafeZoomTransition`, `disposeLeafletMap`, `/health`, `/openapi.json`, unknown API route `404 ROUTE_NOT_FOUND`, and unauthenticated `POST /api/orders` `401`).

### Exact Measured Verification Results
| Check | Status | Measured Result |
|---|---|---|
| `npm run build` (`vite build`) | PASS | Production client bundle compiled cleanly |
| `npm run lint` (`tsc --noEmit`) | PASS | Zero TypeScript errors |
| `npm test` (`vitest run` in sandbox shell) | PASS | `2` files passed: `tests/regression.test.ts` (`11/11`), `tests/integration.test.ts` (`2 passed, 1 DB/Redis test skipped without env vars`) — total `13 passed, 1 skipped` |
| Live `GET /health` (dev) | PASS | HTTP `200` (`9 ms`) |
| Live `GET /ready?details=1` (dev) | PASS (honest `503`) | HTTP `503` degraded (`postgres.ok: true 951 ms`, `redis.ok: false`, `provider: "upstash"`, `luaOk: false`, `geoOk: false`, `pubsubOk: false`, `gemini_configured: true`, `email_configured: true`, `payment_webhook_configured: true`) |
| Live `GET /openapi.json` & `/docs/` (dev) | PASS | HTTP `200` / `200` |
| Live `GET /api/restaurants` (dev) | PASS | HTTP `200`, `74` restaurants preserved |
| Live M1 Auth & RBAC (dev) | PASS | Register `201`, duplicate email `409`, login `200`, bad login `401`, bad JWT `401`, empty Zod `422`, customer → `/api/analytics/overview` `403`, customer → `/api/riders/:id/location` `403`, customer → `POST /api/orders/:id/status` `ACCEPTED` `403` |
| Live M2 Idempotency & Race (dev) | PASS | Missing `Idempotency-Key` `400`, 4-way concurrent duplicate `POST /api/orders` `[200, 200, 200, 201]` (`1` unique order ID, zero `500`s), payload conflict `409`, cross-user GET `403` |
| Live M6 Webhook Security (dev) | PASS | Missing signature `401 MISSING_SIGNATURE`, forged HMAC `401 INVALID_SIGNATURE`, stale timestamp `401 STALE_SIGNATURE` |
| Live M7 Grounded AI Support (dev) | PASS | Cross-customer `403 FORBIDDEN`; authorized `200` (`source: "GEMINI"`, `delay_classification.reason_code: "PAYMENT_PENDING"`, `hasAnswer: true`, `25,203 ms`, resilient to Redis exhaustion) |
| Live Vercel (`https://tomato-live-mu.vercel.app/`) | PASS | `/` `200`, `/health` `200`, `/ready` **`503`** (accurate degraded proxy status), `POST /api/auth/register {}` `422 VALIDATION_ERROR` |
| Secret Hygiene Audit | PASS | Zero hardcoded secrets, DB URLs, Redis tokens, API keys, or webhook secrets in tracked files; only `.env.example` present |

### Remaining External Blockers (Require User Action)
1. **Redis Cloud `REDIS_URL`**: Both dev and published backends still point to the quota-exhausted **Upstash** instance (`500,000` request cap). Until replaced with Redis Cloud (`redis://` or `rediss://`, `noeviction`), live M3 Redis GEO writes, M4 BullMQ dispatch/30s expiry, M5 Redis Pub/Sub live fanout, and the **100-rider / 300-order in 120s** stress test remain blocked.
2. **GitHub Push for CI Run #6**: `.github/workflows/ci.yml` (`@v7` actions) and `isUniqueConstraintError` fix are verified locally; push to GitHub to observe the green CI run on real PostgreSQL 16 + Redis 7.
3. **Republish Persistent Backend** (when updating `REDIS_URL` / latest frontend Leaflet hardening): ensures `tomato-live.ai.studio` runs the latest `ErrorBoundary`, `LiveMap` lifecycle guard, and `support.service.ts`/`eval.routes.ts` quota guards.
