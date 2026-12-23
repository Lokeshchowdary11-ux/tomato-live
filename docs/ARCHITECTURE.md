# Tomato Live — Architecture & Technical Walkthrough

## 1. System Architecture

```mermaid
flowchart LR
  Web["React + Leaflet Frontend"] -->|HTTP / JWT / SSE| API["Express API (server.ts)"]
  Eval["Evaluator / Simulator"] -->|HTTP / HMAC| API
  API --> PG[("PostgreSQL 16 (Prisma Pooled)")]
  API -->|GEOADD / Pipeline / Cache| Redis[("Redis 7")]
  API -->|SSE Pub/Sub Subscribe| Redis
  API -->|/api/support/ask| Gemini["Gemini API (gemini-helium)"]
  Worker["BullMQ Dispatch Worker"] -->|Outbox Relay + Offer CTE| PG
  Worker -->|BullMQ Queues + Delays| Redis
  Worker -->|GEOSEARCH| Redis
```

## 2. Dispatch Sequence

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API as Express API
  participant PG as PostgreSQL
  participant Worker as BullMQ Worker
  participant Redis as Redis GEO
  participant Rider as Rider

  Rest->>API: POST /api/orders/:id/status { status: "READY" }
  API->>PG: TX: Update status=READY + Insert OutboxEvent(PENDING)
  API-->>Rest: 200 OK + immediate BullMQ enqueue trigger
  Worker->>Redis: GEOSEARCH riders:geo FROMLONLAT BYRADIUS 5km ASC
  Worker->>PG: Lean candidate query + 1-RTT atomic CTE (FOR UPDATE + partial unique PENDING index)
  Worker->>Redis: Schedule durable delayed 30s expiry job + clear empty-offer cache + Pub/Sub SSE
  Rider->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: TX: Lock Order -> Rider -> Offer + verify DB NOW() < expiresAt -> atomic capacity increment
  API-->>Rider: 200 OK (or 409 CONFLICT if expired/assigned/full)
```

## 3. Technical Walkthrough Answers (All 9 Core Mechanisms)

### 1. How double assignment is prevented
1. `RiderAssignment.orderId` enforces a PostgreSQL `UNIQUE` constraint, and `0003_dispatch_optimization` adds a partial unique index `"RiderOffer_orderId_pending_unique"` so at most one `PENDING` offer exists per order.
2. `POST /api/riders/:id/offers/:offerId/accept` locks rows inside a database transaction in deterministic order (`Order` → `Rider` → `RiderOffer`) using `SELECT ... FOR UPDATE`, checking `RiderAssignment` **after** acquiring the `Order` lock so PostgreSQL `READ COMMITTED` always sees concurrent commits cleanly.
3. Accepting creates `RiderAssignment`, updates `RiderOffer` to `ACCEPTED`, and cancels competing `PENDING` offers atomically in one statement.
4. Duplicate BullMQ dispatch jobs (`jobId: dispatch-<orderId>-attempt-<n>`) check `order.assignment` and unexpired `PENDING` offers before creating an offer.

### 2. How rider capacity is enforced
1. PostgreSQL table `Rider` enforces `CONSTRAINT "rider_capacity_invariant" CHECK ("activeOrdersCount" <= "capacity")`.
2. Acceptance runs an atomic conditional SQL update: `UPDATE "Rider" SET "activeOrdersCount" = "activeOrdersCount" + 1 WHERE "id" = $1 AND "activeOrdersCount" < "capacity"`. If `rowCount === 0`, the transaction fails with `409 RIDER_CAPACITY_EXCEEDED`.
3. Capacity is decremented **exactly once** when an order transitions to `DELIVERED` or `CANCELLED`, guarded by `Order.capacityReleasedAt` and `RiderAssignment.releasedAt IS NULL` inside the locked status transition transaction.

### 3. What happens when a rider accepts an expired offer
Even if the 30-second BullMQ delayed expiry job has not yet executed or a worker restarted, acceptance reads PostgreSQL's authoritative `NOW()` inside the locked transaction and compares `expiresAt <= dbNow`. Expired offers are transitioned to `EXPIRED` and rejected with HTTP `409 OFFER_EXPIRED`, preventing race conditions caused by clock skew or queue lag.

### 4. How high-frequency location writes scale
Riders ping `POST /api/riders/:id/location` every 5 seconds. Each ping executes a single Redis pipeline (`GEOADD` or `ZREM`, `HSET` rider metadata, `ZADD` last-seen index, `SET ... EX 45 NX` sampling gate, and `GET rider:idle:<id>`). PostgreSQL is **not** written on every 5-second ping—DB updates are sampled at most once per 45 seconds per rider (inside the 60s offline threshold), and idle riders skip the active-assignments DB query completely. Similarly, `GET /api/riders/:id/offers` uses a short 3-second Redis negative cache (`rider:offers_empty:<id>`) invalidated immediately on new offer creation.

### 5. How payment signatures are verified
`server/app.ts` captures the raw UTF-8 request body buffer **before** JSON parsing exclusively on `/api/payments/webhook`. `payments.routes.ts` computes `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")`, verifies using constant-time `crypto.timingSafeEqual`, rejects timestamps outside 300s (`STALE_SIGNATURE`), enforces unique `PaymentWebhookEvent.eventId` (identical replay = `200 duplicate: true`, differing payload = `409 WEBHOOK_EVENT_CONFLICT`), and validates `amount` against `Order.total` (`422 PAYMENT_AMOUNT_MISMATCH`) inside a locked `Order` row transaction.

### 6. How Gemini avoids hallucinating order data
`POST /api/support/ask` uses the `@google/genai` Interactions API (`gemini-helium`) with `thinking_level: 'low'` and 8 backend function-calling tools pinned exclusively to the authorized `order_id` (`get_order_status`, `get_order_timeline`, `get_payment_status`, `get_dispatch_attempts`, `get_latest_rider_location`, `calculate_order_eta`, `classify_order_delay`, `get_restaurant_prep_status`). A single pre-loaded `AuthorizedOrderSnapshot` is passed across tool calls without extra DB round trips, and if `GEMINI_API_KEY` is absent or fails, a deterministic DB-grounded fallback classifies the delay and responds strictly from verified database records.

### 7. How the worker recovers from failures
Marking an order `READY` persists an `OutboxEvent` row inside the **same PostgreSQL transaction**. Both the immediate `setImmediate` trigger and the 1-second `relayPendingOutboxEvents` poller use idempotent BullMQ `jobId` deduplication (`dispatch-<orderId>-attempt-<n>`) with `queue.addBulk` + batch status updates. Offer expirations run as durable delayed BullMQ jobs (`jobId: expiry-<offerId>`) backed by Redis AOF rather than in-memory `setTimeout`.

### 8. How real-time SSE tracking avoids duplicate events and simulated state
`GET /api/orders/:id/track` authenticates JWT ownership (header or query token for `EventSource`), immediately emits a DB-backed `snapshot` event, subscribes cleanly to Redis Pub/Sub channel `tracking:order:<id>`, computes live Haversine ETAs (rider → restaurant → customer before `PICKED_UP`, rider → customer after `PICKED_UP`), emits `null` coordinates/ETA when a rider is offline (`is_online: false` or silent >60s), sends 15s heartbeats, and unsubscribes on disconnect. Idempotent retries on `/accept` return `200 { idempotent: true }` **without** re-publishing an `assignment` Pub/Sub event (`if (!result.idempotent)`), guaranteeing exactly one `assignment` SSE event per order.

### 9. How email delivery remains optional while supporting Gmail SMTP
`server/lib/mailer.ts` treats all email variables (`RESEND_API_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) as optional. When `SMTP_HOST`, `SMTP_USER`, and `SMTP_PASS` are set (e.g. `smtp.gmail.com` on port `465` with `SMTP_SECURE=true`), `nodemailer` sends 6-digit hashed `PasswordResetCode` emails without requiring Resend. When no email provider is configured, `GET /ready` exposes `email_configured: false`, `AuthModal` gracefully disables password-reset submission, and `POST /api/auth/forgot-password` returns `503 EMAIL_NOT_CONFIGURED` while keeping registration, login, and M1–M7 unaffected.
