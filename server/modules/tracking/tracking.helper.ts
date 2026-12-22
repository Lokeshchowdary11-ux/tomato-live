import { env } from '../../config/env.ts';
import { ensureRedisConnected, getRedis, REDIS_KEYS } from '../../lib/redis.ts';

export interface RiderLocationSnapshot {
  lat: number | null;
  lng: number | null;
  isOnline: boolean;
  lastSeenAt: string | null;
}

export interface RiderDbFallback {
  lastLat?: number | null;
  lastLng?: number | null;
  lastSeenAt?: Date | null;
  isOnline?: boolean | null;
}

/**
 * Resolves the authoritative live location for a rider strictly from real Redis meta or DB fallback.
 * Never returns stale/offline coordinates as a live location; marks riders offline when lastSeen exceeds
 * RIDER_OFFLINE_SECONDS.
 */
export async function getFreshRiderLocation(
  riderId: string | null | undefined,
  dbFallback?: RiderDbFallback | null
): Promise<RiderLocationSnapshot> {
  if (!riderId) {
    return { lat: null, lng: null, isOnline: false, lastSeenAt: null };
  }

  const nowMs = Date.now();
  const offlineThresholdMs = Math.max(10, env.RIDER_OFFLINE_SECONDS) * 1000;

  let lat: number | null = null;
  let lng: number | null = null;
  let lastSeenMs: number | null = null;
  let markedOnline = false;
  let usedRedis = false;

  const redis = getRedis();
  if (await ensureRedisConnected(redis)) {
    try {
      const meta = await redis.hgetall(REDIS_KEYS.riderMeta(riderId));
      if (meta && Object.keys(meta).length > 0) {
        usedRedis = true;
        const parsedLastSeen = meta.lastSeenMs ? Number(meta.lastSeenMs) : NaN;
        if (Number.isFinite(parsedLastSeen) && parsedLastSeen > 0) {
          lastSeenMs = parsedLastSeen;
        }
        markedOnline = meta.online === '1';

        const parsedLat = meta.lat != null ? Number(meta.lat) : NaN;
        const parsedLng = meta.lng != null ? Number(meta.lng) : NaN;
        if (Number.isFinite(parsedLat) && Number.isFinite(parsedLng)) {
          lat = parsedLat;
          lng = parsedLng;
        }
      }
    } catch {
      // Fall back to DB metadata if Redis read fails transiently
    }
  }

  if (!usedRedis && dbFallback) {
    if (dbFallback.lastSeenAt instanceof Date) {
      lastSeenMs = dbFallback.lastSeenAt.getTime();
    }
    markedOnline = Boolean(dbFallback.isOnline);
    if (
      dbFallback.lastLat != null &&
      dbFallback.lastLng != null &&
      Number.isFinite(dbFallback.lastLat) &&
      Number.isFinite(dbFallback.lastLng)
    ) {
      lat = dbFallback.lastLat;
      lng = dbFallback.lastLng;
    }
  }

  const isFresh = lastSeenMs != null && nowMs - lastSeenMs <= offlineThresholdMs;
  const isOnline = markedOnline && isFresh;
  const lastSeenAt = lastSeenMs != null ? new Date(lastSeenMs).toISOString() : null;

  if (!isOnline || lat == null || lng == null) {
    return {
      lat: null,
      lng: null,
      isOnline: false,
      lastSeenAt,
    };
  }

  return {
    lat,
    lng,
    isOnline: true,
    lastSeenAt,
  };
}
