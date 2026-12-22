-- Tomato Live Initial PostgreSQL Migration
-- Includes database-level CHECK constraints and unique indexes guaranteeing zero double assignments and zero rider capacity violations.

CREATE TYPE "UserRole" AS ENUM ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN');
CREATE TYPE "OrderStatus" AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED');
CREATE TYPE "OfferStatus" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED');
CREATE TYPE "DispatchAttemptStatus" AS ENUM ('INITIATED', 'OFFER_CREATED', 'NO_RIDER_FOUND', 'ACCEPTED', 'EXPIRED', 'FAILED');
CREATE TYPE "DelayReasonCode" AS ENUM ('RESTAURANT_PREPARATION_DELAY', 'NO_RIDER_AVAILABLE', 'RIDER_OFFLINE', 'DISPATCH_TIMEOUT', 'DELIVERY_IN_PROGRESS_DELAY', 'PAYMENT_PENDING', 'NO_DELAY', 'UNKNOWN');
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');

CREATE TABLE "User" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "role" "UserRole" NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "User_role_idx" ON "User"("role");

CREATE TABLE "Customer" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
  "phone" TEXT,
  "address" TEXT,
  "lat" DOUBLE PRECISION NOT NULL DEFAULT 16.3067,
  "lng" DOUBLE PRECISION NOT NULL DEFAULT 80.4365,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "Restaurant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  "cuisine" TEXT NOT NULL DEFAULT 'Contemporary',
  "address" TEXT NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL,
  "lng" DOUBLE PRECISION NOT NULL,
  "imageUrl" TEXT,
  "isOpen" BOOLEAN NOT NULL DEFAULT true,
  "avgPrepMins" INTEGER NOT NULL DEFAULT 18,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Restaurant_isOpen_idx" ON "Restaurant"("isOpen");
CREATE INDEX "Restaurant_lat_lng_idx" ON "Restaurant"("lat", "lng");

CREATE TABLE "MenuItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "restaurantId" TEXT NOT NULL REFERENCES "Restaurant"("id") ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "category" TEXT NOT NULL DEFAULT 'Signature',
  "price" DECIMAL(10,2) NOT NULL CHECK ("price" >= 0),
  "imageUrl" TEXT,
  "isAvailable" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "MenuItem_restaurantId_isAvailable_idx" ON "MenuItem"("restaurantId", "isAvailable");

CREATE TABLE "Rider" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
  "vehicleType" TEXT NOT NULL DEFAULT 'EV Scooter',
  "capacity" INTEGER NOT NULL DEFAULT 2 CHECK ("capacity" > 0),
  "activeOrdersCount" INTEGER NOT NULL DEFAULT 0 CHECK ("activeOrdersCount" >= 0),
  "isOnline" BOOLEAN NOT NULL DEFAULT false,
  "lastLat" DOUBLE PRECISION,
  "lastLng" DOUBLE PRECISION,
  "lastSeenAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "rider_capacity_invariant" CHECK ("activeOrdersCount" <= "capacity")
);
CREATE INDEX "Rider_isOnline_activeOrdersCount_idx" ON "Rider"("isOnline", "activeOrdersCount");
CREATE INDEX "Rider_lastSeenAt_idx" ON "Rider"("lastSeenAt");

CREATE TABLE "Order" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL REFERENCES "Customer"("id") ON DELETE RESTRICT,
  "restaurantId" TEXT NOT NULL REFERENCES "Restaurant"("id") ON DELETE RESTRICT,
  "status" "OrderStatus" NOT NULL DEFAULT 'PLACED',
  "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "total" DECIMAL(10,2) NOT NULL CHECK ("total" >= 0),
  "deliveryLat" DOUBLE PRECISION NOT NULL,
  "deliveryLng" DOUBLE PRECISION NOT NULL,
  "deliveryAddress" TEXT NOT NULL DEFAULT 'Customer Pin',
  "notes" TEXT,
  "cancellationReason" TEXT,
  "capacityReleasedAt" TIMESTAMP(3),
  "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acceptedAt" TIMESTAMP(3),
  "readyAt" TIMESTAMP(3),
  "pickedUpAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Order_status_createdAt_idx" ON "Order"("status", "createdAt");
CREATE INDEX "Order_customerId_createdAt_idx" ON "Order"("customerId", "createdAt");
CREATE INDEX "Order_restaurantId_status_idx" ON "Order"("restaurantId", "status");
CREATE INDEX "Order_paymentStatus_idx" ON "Order"("paymentStatus");

CREATE TABLE "OrderItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE,
  "menuItemId" TEXT REFERENCES "MenuItem"("id") ON DELETE SET NULL,
  "name" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL CHECK ("quantity" > 0),
  "unitPrice" DECIMAL(10,2) NOT NULL CHECK ("unitPrice" >= 0)
);
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

CREATE TABLE "OrderStatusHistory" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE,
  "fromStatus" "OrderStatus",
  "toStatus" "OrderStatus" NOT NULL,
  "actorUserId" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
  "actorRole" "UserRole",
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "OrderStatusHistory_orderId_createdAt_idx" ON "OrderStatusHistory"("orderId", "createdAt");

CREATE TABLE "OrderIdempotencyKey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "customerId" TEXT NOT NULL REFERENCES "Customer"("id") ON DELETE CASCADE,
  "key" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES "Order"("id") ON DELETE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderIdempotencyKey_customerId_key_key" UNIQUE ("customerId", "key")
);
CREATE INDEX "OrderIdempotencyKey_customerId_createdAt_idx" ON "OrderIdempotencyKey"("customerId", "createdAt");

CREATE TABLE "RiderOffer" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE,
  "riderId" TEXT NOT NULL REFERENCES "Rider"("id") ON DELETE CASCADE,
  "status" "OfferStatus" NOT NULL DEFAULT 'PENDING',
  "distanceKm" DOUBLE PRECISION,
  "surgeFactor" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  "attemptNumber" INTEGER NOT NULL DEFAULT 1,
  "batchOrderId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "respondedAt" TIMESTAMP(3),
  "jobId" TEXT
);
CREATE INDEX "RiderOffer_riderId_status_expiresAt_idx" ON "RiderOffer"("riderId", "status", "expiresAt");
CREATE INDEX "RiderOffer_orderId_status_idx" ON "RiderOffer"("orderId", "status");
CREATE INDEX "RiderOffer_status_expiresAt_idx" ON "RiderOffer"("status", "expiresAt");
CREATE INDEX "RiderOffer_jobId_idx" ON "RiderOffer"("jobId");

CREATE TABLE "RiderAssignment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES "Order"("id") ON DELETE CASCADE,
  "riderId" TEXT NOT NULL REFERENCES "Rider"("id") ON DELETE RESTRICT,
  "offerId" TEXT NOT NULL UNIQUE,
  "distanceToPickupKm" DOUBLE PRECISION,
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "releasedAt" TIMESTAMP(3),
  "batchedWithOrderId" TEXT
);
CREATE INDEX "RiderAssignment_riderId_releasedAt_idx" ON "RiderAssignment"("riderId", "releasedAt");
CREATE INDEX "RiderAssignment_assignedAt_idx" ON "RiderAssignment"("assignedAt");

CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES "Order"("id") ON DELETE CASCADE,
  "amount" DECIMAL(10,2) NOT NULL CHECK ("amount" >= 0),
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "providerRef" TEXT,
  "webhookEventId" TEXT UNIQUE,
  "paidAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Payment_status_idx" ON "Payment"("status");

CREATE TABLE "PaymentWebhookEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "eventId" TEXT NOT NULL UNIQUE,
  "eventType" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "rawPayload" TEXT NOT NULL,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PaymentWebhookEvent_orderId_idx" ON "PaymentWebhookEvent"("orderId");
CREATE INDEX "PaymentWebhookEvent_eventType_processedAt_idx" ON "PaymentWebhookEvent"("eventType", "processedAt");

CREATE TABLE "DispatchAttempt" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE,
  "attemptNumber" INTEGER NOT NULL,
  "radiusKm" DOUBLE PRECISION NOT NULL,
  "candidatesSeen" INTEGER NOT NULL DEFAULT 0,
  "selectedRiderId" TEXT REFERENCES "Rider"("id") ON DELETE SET NULL,
  "offerId" TEXT,
  "status" "DispatchAttemptStatus" NOT NULL,
  "latencyMs" INTEGER,
  "reason" TEXT,
  "jobId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "DispatchAttempt_orderId_attemptNumber_idx" ON "DispatchAttempt"("orderId", "attemptNumber");
CREATE INDEX "DispatchAttempt_status_createdAt_idx" ON "DispatchAttempt"("status", "createdAt");
CREATE INDEX "DispatchAttempt_jobId_idx" ON "DispatchAttempt"("jobId");

CREATE TABLE "OutboxEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT REFERENCES "Order"("id") ON DELETE SET NULL,
  "aggregate" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedAt" TIMESTAMP(3)
);
CREATE INDEX "OutboxEvent_status_createdAt_idx" ON "OutboxEvent"("status", "createdAt");
CREATE INDEX "OutboxEvent_eventType_status_idx" ON "OutboxEvent"("eventType", "status");

CREATE TABLE "DelayClassification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE,
  "reasonCode" "DelayReasonCode" NOT NULL,
  "explanation" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "question" TEXT,
  "source" TEXT NOT NULL DEFAULT 'GEMINI',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "DelayClassification_orderId_createdAt_idx" ON "DelayClassification"("orderId", "createdAt");
CREATE INDEX "DelayClassification_reasonCode_createdAt_idx" ON "DelayClassification"("reasonCode", "createdAt");
