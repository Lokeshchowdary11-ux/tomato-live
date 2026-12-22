# Tomato Live — Architecture & Technical Walkthrough

## 1. System Architecture

```mermaid
flowchart LR
  Web["React + Leaflet Frontend"] -->|HTTP / JWT| API["Express API (server.ts)"]
  Eval["Evaluator / Simulator"] -->|HTTP / HMAC| API
  API --> PG[("PostgreSQL 16 (Prisma)")]
  API -->|GEOADD / Pipeline| Redis[("Redis 7")]
  API -->|SSE Subscribe| Redis
  API -->|/api/support/ask| Gemini["Gemini API (gemini-helium)"]
  Worker["Dispatch Worker (worker.ts)"] -->|Poll Outbox| PG
  Worker -->|BullMQ Jobs| Redis
  Worker -->|GEOSEARCH| Redis
  Worker -->|Create Offers / Expiry| PG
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
  API-->>Rest: 200 OK (never dispatches synchronously)
  Worker->>PG: Poll OutboxEvent -> Enqueue BullMQ dispatch job
  Worker->>Redis: GEOSEARCH riders:geo FROMLONLAT BYRADIUS 5km ASC
  Worker->>PG: Verify online + activeOrdersCount < capacity + create RiderOffer (expiresAt = NOW + 30s)
  Worker->>Redis: Schedule durable delayed BullMQ offer-expiry job (30s)
  Rider->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: TX: SELECT Order FOR UPDATE -> SELECT Rider FOR UPDATE -> verify DB clock < expiresAt -> atomic increment -> create RiderAssignment
  API-->>Rider: 200 OK (or 409 CONFLICT if expired/assigned/full)
```

## 3. Core Invariants & Technical Walkthrough Answers

### How double assignment is prevented
1. `RiderAssignment.orderId` has a PostgreSQL `UNIQUE` constraint.
2. `POST /api/riders/:id/offers/:offerId/accept` locks rows inside a database transaction in consistent order (`Order` → `Rider` → `RiderOffer`) using `SELECT ... FOR UPDATE`.
3. It checks for any existing `RiderAssignment` for the order, creates the assignment, and invalidates all competing pending offers atomically.
4. Duplicate BullMQ dispatch jobs check both `order.assignment` and existing unexpired `PENDING` offers before creating anything.

### How rider capacity is enforced
1. PostgreSQL table `Rider` enforces `CONSTRAINT "rider_capacity_invariant" CHECK ("activeOrdersCount" <= "capacity")`.
2. Acceptance runs an atomic conditional SQL update: `UPDATE "Rider" SET "activeOrdersCount" = "activeOrdersCount" + 1 WHERE "id" = $1 AND "activeOrdersCount" < "capacity"`.
3. Capacity is decremented **exactly once** when an order transitions to `DELIVERED` or `CANCELLED`, guarded by `Order.capacityReleasedAt` and `RiderAssignment.releasedAt IS NULL` inside the same locked transaction.

### What happens when a rider accepts an expired offer
Even if the BullMQ delayed expiry worker is delayed or restarting, acceptance fetches PostgreSQL's authoritative `SELECT NOW()` inside the transaction and compares `expiresAt <= dbNow`. Expired offers are marked `EXPIRED` and rejected with HTTP `409 OFFER_EXPIRED`.

### How high-frequency location writes scale
Riders ping `POST /api/riders/:id/location` every 5 seconds. Coordinates, last-seen timestamps, and online flags are pipelined into Redis (`GEOADD`, `HSET`, `ZADD`). PostgreSQL is **not** written synchronously on every ping—a Redis `SET ... EX 20 NX` gate samples DB writes to at most once per 20 seconds per rider.

### How payment signatures are verified
`server/app.ts` captures the raw UTF-8 request body buffer **before** JSON parsing exclusively for `/api/payments/webhook`. `server/modules/payments/payments.routes.ts` computes `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")`, compares using `crypto.timingSafeEqual`, rejects timestamps outside 300 seconds skew, enforces unique `PaymentWebhookEvent.eventId` (identical replay = 200 no-op, conflicting payload = 409), and validates `amount` against `Order.total`.

### How Gemini avoids hallucinating order data
`POST /api/support/ask` uses `@google/genai` Interactions API (`gemini-helium`) with 8 real backend function-calling tools pinned to the authorized `order_id`. If `GEMINI_API_KEY` is unavailable or fails, a deterministic database-grounded fallback generates the answer and persists the measurable `DelayClassification` record for the Admin dashboard.

### How the worker recovers from failures
Marking an order `READY` persists an `OutboxEvent` row inside the **same PostgreSQL transaction**. If Redis or the worker restarts, `relayPendingOutboxEvents` polls pending outbox rows and enqueues idempotent BullMQ jobs (`jobId: dispatch-<orderId>-attempt-<n>`). Offer expirations use durable delayed BullMQ jobs (`jobId: expiry-<offerId>`), never in-memory `setTimeout`.
