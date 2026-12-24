-- Non-destructive marketplace expansion migration
ALTER TABLE "Restaurant" ADD COLUMN IF NOT EXISTS "area" TEXT;
ALTER TABLE "Restaurant" ADD COLUMN IF NOT EXISTS "city" TEXT NOT NULL DEFAULT 'Guntur';
ALTER TABLE "Restaurant" ADD COLUMN IF NOT EXISTS "rating" DOUBLE PRECISION NOT NULL DEFAULT 4.3;
ALTER TABLE "Restaurant" ADD COLUMN IF NOT EXISTS "ratingCount" INTEGER NOT NULL DEFAULT 120;
ALTER TABLE "Restaurant" ADD COLUMN IF NOT EXISTS "offerText" TEXT;

CREATE INDEX IF NOT EXISTS "Restaurant_rating_idx" ON "Restaurant"("rating");
CREATE INDEX IF NOT EXISTS "Restaurant_city_isOpen_idx" ON "Restaurant"("city", "isOpen");

ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "originalPrice" DECIMAL(10,2);
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "offerDiscountPct" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "isVeg" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "rating" DOUBLE PRECISION NOT NULL DEFAULT 4.2;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "ratingCount" INTEGER NOT NULL DEFAULT 45;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "prepTimeMins" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "isBestseller" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "isPopular" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "isRecommended" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "MenuItem" ADD COLUMN IF NOT EXISTS "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE INDEX IF NOT EXISTS "MenuItem_category_idx" ON "MenuItem"("category");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_category_idx" ON "MenuItem"("isAvailable", "category");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_isVeg_idx" ON "MenuItem"("isAvailable", "isVeg");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_price_idx" ON "MenuItem"("isAvailable", "price");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_rating_idx" ON "MenuItem"("isAvailable", "rating");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_isBestseller_idx" ON "MenuItem"("isAvailable", "isBestseller");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_isPopular_idx" ON "MenuItem"("isAvailable", "isPopular");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_isRecommended_idx" ON "MenuItem"("isAvailable", "isRecommended");
CREATE INDEX IF NOT EXISTS "MenuItem_isAvailable_offerDiscountPct_idx" ON "MenuItem"("isAvailable", "offerDiscountPct");
CREATE INDEX IF NOT EXISTS "MenuItem_name_idx" ON "MenuItem"("name");
