import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Power, Navigation, RefreshCw, Check, X } from 'lucide-react';
import {
  apiRequest,
  ApiClientError,
  type AuthUser,
  type RiderOfferDetail,
  type RiderProfileDTO,
} from '../lib/api.ts';
import { formatCurrency } from '../shared/types.ts';
import { LiveMap, type MapPin } from './LiveMap.tsx';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';

interface RiderPortalProps {
  token: string;
  user: AuthUser;
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function RiderPortal({ token, user, onToast }: RiderPortalProps) {
  const [profile, setProfile] = useState<RiderProfileDTO | null>(null);
  const [offers, setOffers] = useState<RiderOfferDetail[]>([]);
  const [lat, setLat] = useState(16.3067);
  const [lng, setLng] = useState(80.4365);
  const [isOnline, setIsOnline] = useState(true);
  const [autoPing, setAutoPing] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const pingInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const riderId = user.rider_id;

  const loadState = useCallback(async () => {
    if (!riderId) {
      setLoading(false);
      setError('No rider profile attached to this account.');
      return;
    }
    setError(null);
    try {
      const [meRes, offerRes] = await Promise.all([
        apiRequest<{ rider: RiderProfileDTO }>('/api/riders/me', { token }),
        apiRequest<{ offers: RiderOfferDetail[] }>(`/api/riders/${riderId}/offers/details`, { token }),
      ]);
      if (!mountedRef.current) return;
      setProfile(meRes.rider);
      setIsOnline(meRes.rider.isOnline);
      if (meRes.rider.lastLat != null && Number.isFinite(meRes.rider.lastLat)) setLat(meRes.rider.lastLat);
      if (meRes.rider.lastLng != null && Number.isFinite(meRes.rider.lastLng)) setLng(meRes.rider.lastLng);
      setOffers(offerRes.offers);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof ApiClientError ? err.message : 'Unable to load rider workspace');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [riderId, token]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  // 1-second tick for 30s offer countdown timers
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const sendLocationPing = useCallback(
    async (onlineOverride?: boolean) => {
      if (!riderId || pingInFlightRef.current) return;
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        onToast('error', 'Enter valid latitude (-90 to 90) and longitude (-180 to 180).');
        return;
      }
      const targetOnline = onlineOverride ?? isOnline;
      pingInFlightRef.current = true;
      try {
        await apiRequest(`/api/riders/${riderId}/location`, {
          method: 'POST',
          token,
          body: { lat, lng, is_online: targetOnline },
        });
        if (!mountedRef.current) return;
        setIsOnline(targetOnline);
        if (onlineOverride !== undefined) {
          onToast('info', targetOnline ? 'You are online and eligible for dispatch.' : 'You are now offline.');
        }
      } catch (err) {
        if (!mountedRef.current) return;
        onToast('error', err instanceof ApiClientError ? err.message : 'Location update failed');
      } finally {
        pingInFlightRef.current = false;
      }
    },
    [riderId, isOnline, lat, lng, token, onToast]
  );

  // Optional 5-second GPS location ping loop
  useEffect(() => {
    if (!autoPing || !isOnline || !riderId) return;
    const interval = setInterval(() => {
      void sendLocationPing();
    }, 5000);
    return () => clearInterval(interval);
  }, [autoPing, isOnline, riderId, sendLocationPing]);

  const handleOfferAction = async (offerId: string, action: 'accept' | 'reject') => {
    if (!riderId) return;
    try {
      await apiRequest(`/api/riders/${riderId}/offers/${offerId}/${action}`, {
        method: 'POST',
        token,
      });
      onToast(
        action === 'accept' ? 'success' : 'info',
        action === 'accept' ? 'Delivery offer accepted!' : 'Offer declined; next rider queued.'
      );
      await loadState();
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : `Failed to ${action} offer`);
      await loadState();
    }
  };

  const handleOrderTransition = async (orderId: string, status: 'PICKED_UP' | 'DELIVERED') => {
    try {
      await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: { status },
      });
      onToast(
        'success',
        status === 'DELIVERED'
          ? 'Delivery completed and rider capacity slot released.'
          : 'Order marked PICKED_UP. Customer ETA switched to direct route.'
      );
      await loadState();
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Transition failed');
    }
  };

  const mapPins: MapPin[] = useMemo(() => {
    const pins: MapPin[] = [
      { id: 'me', lat, lng, kind: 'rider', label: 'My Location', detail: isOnline ? 'Online' : 'Offline' },
    ];
    for (const a of profile?.activeAssignments ?? []) {
      pins.push({
        id: `rest-${a.orderId}`,
        lat: a.restaurantLat,
        lng: a.restaurantLng,
        kind: 'restaurant',
        label: a.restaurantName,
        detail: a.restaurantAddress,
      });
      pins.push({
        id: `drop-${a.orderId}`,
        lat: a.deliveryLat,
        lng: a.deliveryLng,
        kind: 'customer',
        label: `Drop-off ${a.orderId.slice(0, 6)}`,
        detail: a.deliveryAddress,
      });
    }
    return pins;
  }, [lat, lng, isOnline, profile]);

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-6 py-10">
        <SkeletonRows count={4} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-neutral-200 dark:border-neutral-800">
        <div>
          <h1 className="font-display text-2xl font-bold text-neutral-900 dark:text-white">
            Rider Portal
          </h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            Broadcast GPS pings to Redis GEO, accept offers within 30 seconds, and confirm pickups and deliveries.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void sendLocationPing(!isOnline)}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap ${
              isOnline
                ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                : 'border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300'
            }`}
          >
            <Power className="h-3.5 w-3.5" />
            {isOnline ? 'Online' : 'Offline'}
          </button>
          <button
            type="button"
            onClick={() => void loadState()}
            aria-label="Refresh rider workspace"
            className="rounded-lg border border-neutral-300 dark:border-neutral-700 p-2"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-6 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
          {error}
        </div>
      )}

      <div className="mt-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
        <div className="lg:col-span-5 space-y-6">
          {/* Capacity Indicator */}
          <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-neutral-900 dark:text-white">Active Capacity</span>
              <span className="font-mono tabular-nums text-neutral-600 dark:text-neutral-300">
                {profile?.activeOrdersCount ?? 0} / {profile?.capacity ?? 2} slots
              </span>
            </div>
            <div className="mt-3 h-2 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
              <div
                className="h-full bg-tomato-500 transition-all"
                style={{
                  width: `${Math.min(
                    100,
                    ((profile?.activeOrdersCount ?? 0) / Math.max(1, profile?.capacity ?? 2)) * 100
                  )}%`,
                }}
              />
            </div>

            <div className="mt-5 pt-4 border-t border-neutral-200 dark:border-neutral-800 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">Latitude</label>
                  <input
                    type="number"
                    step="0.0001"
                    value={lat}
                    onChange={(e) => setLat(Number(e.target.value))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2 py-1.5 text-xs font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">Longitude</label>
                  <input
                    type="number"
                    step="0.0001"
                    value={lng}
                    onChange={(e) => setLng(Number(e.target.value))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2 py-1.5 text-xs font-mono tabular-nums"
                  />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void sendLocationPing()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-white dark:text-neutral-900 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  <Navigation className="h-3.5 w-3.5" />
                  Send GPS Ping
                </button>
                <label className="inline-flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoPing}
                    onChange={(e) => setAutoPing(e.target.checked)}
                    className="accent-tomato-500"
                  />
                  Auto-ping every 5s
                </label>
              </div>
            </div>
          </div>

          {/* Incoming Offers */}
          <div className="space-y-3">
            <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
              Incoming Offers ({offers.length})
            </h2>
            {offers.length === 0 ? (
              <EmptyNotice
                title="No pending offers"
                description="Stay online and send GPS pings. When a nearby restaurant marks an order READY, offers appear with a 30-second countdown."
              />
            ) : (
              offers.map((offer) => {
                const secsLeft = Math.max(
                  0,
                  Math.ceil((new Date(offer.expires_at).getTime() - nowTick) / 1000)
                );
                return (
                  <div
                    key={offer.offer_id}
                    className="rounded-xl border border-tomato-500/50 bg-white dark:bg-neutral-900 p-4 space-y-3"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-mono text-neutral-500">Order {offer.order_id.slice(0, 8)}</span>
                      <span className="font-mono font-semibold text-tomato-500 tabular-nums">
                        {secsLeft}s left
                      </span>
                    </div>
                    <div>
                      <p className="font-semibold text-sm text-neutral-900 dark:text-white">
                        {offer.restaurant_name}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {offer.distance_km != null ? `${offer.distance_km} km away` : 'Nearby'} · {formatCurrency(offer.order_total)}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={secsLeft === 0}
                        onClick={() => void handleOfferAction(offer.offer_id, 'accept')}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-tomato-500 px-3 py-2 text-xs font-semibold text-white hover:bg-tomato-600 disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Accept
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOfferAction(offer.offer_id, 'reject')}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-2 text-xs font-semibold"
                      >
                        <X className="h-3.5 w-3.5" />
                        Decline
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="lg:col-span-7 space-y-6">
          <LiveMap
            center={[lat, lng]}
            pins={mapPins}
            className="h-80 w-full"
            onMapClick={(nextLat, nextLng) => {
              setLat(nextLat);
              setLng(nextLng);
            }}
          />

          <div className="space-y-3">
            <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
              Active Deliveries ({profile?.activeAssignments.length ?? 0})
            </h2>
            {(profile?.activeAssignments.length ?? 0) === 0 ? (
              <p className="text-sm text-neutral-500 dark:text-neutral-400">
                No active delivery assignments right now.
              </p>
            ) : (
              profile?.activeAssignments.map((a) => (
                <div
                  key={a.id}
                  className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4 flex flex-wrap items-center justify-between gap-4"
                >
                  <div>
                    <p className="text-xs font-mono text-neutral-500">
                      {a.orderId.slice(0, 8)} · {a.status}
                    </p>
                    <p className="mt-1 text-sm font-semibold text-neutral-900 dark:text-white">
                      {a.restaurantName} → {a.deliveryAddress}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {a.status === 'READY' && (
                      <button
                        type="button"
                        onClick={() => void handleOrderTransition(a.orderId, 'PICKED_UP')}
                        className="rounded-lg bg-neutral-900 dark:bg-white dark:text-neutral-900 px-3.5 py-2 text-xs font-semibold text-white"
                      >
                        Confirm Pickup
                      </button>
                    )}
                    {a.status === 'PICKED_UP' && (
                      <button
                        type="button"
                        onClick={() => void handleOrderTransition(a.orderId, 'DELIVERED')}
                        className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                      >
                        Confirm Delivery
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
