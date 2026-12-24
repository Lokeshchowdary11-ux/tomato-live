import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ShoppingBag,
  Send,
  RefreshCw,
  Plus,
  Minus,
  Trash2,
  XCircle,
  MessageSquare,
} from 'lucide-react';
import {
  apiRequest,
  apiUrl,
  createOrder,
  ApiClientError,
  type AuthUser,
  type RestaurantDTO,
  type MenuItemDTO,
  type SupportResponseDTO,
} from '../lib/api.ts';
import {
  formatCurrency,
  formatDuration,
  type OrderSummary,
  type TrackingEventPayload,
} from '../shared/types.ts';
import { LiveMap, type MapPin } from './LiveMap.tsx';
import { MarketplaceBrowser } from './MarketplaceBrowser.tsx';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';

interface CustomerPortalProps {
  token: string;
  user: AuthUser;
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void;
}

const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'] as const;

export function CustomerPortal({ token, onToast }: CustomerPortalProps) {
  const [tab, setTab] = useState<'discover' | 'orders'>('discover');
  const [restaurants, setRestaurants] = useState<RestaurantDTO[]>([]);
  const [cart, setCart] = useState<Array<{ item: MenuItemDTO; quantity: number }>>([]);
  const [deliveryAddress, setDeliveryAddress] = useState('Pattabhipuram Park View, Flat 4B');
  const [deliveryLat, setDeliveryLat] = useState(16.3055);
  const [deliveryLng, setDeliveryLng] = useState(80.4295);
  const [placingOrder, setPlacingOrder] = useState(false);

  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [liveTrack, setLiveTrack] = useState<TrackingEventPayload | null>(null);
  const [trackState, setTrackState] = useState<'idle' | 'connecting' | 'live' | 'reconnecting'>('idle');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Gemini AI Support state
  const [supportQuestion, setSupportQuestion] = useState('');
  const [supportLoading, setSupportLoading] = useState(false);
  const [supportMessages, setSupportMessages] = useState<
    Array<{ role: 'user' | 'assistant'; text: string; meta?: string }>
  >([]);
  const mountedRef = useRef(true);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async () => {
    if (!hasLoadedRef.current) setLoading(true);
    setLoadError(null);
    try {
      const [restRes, ordersRes] = await Promise.all([
        apiRequest<{ restaurants: RestaurantDTO[] }>('/api/restaurants'),
        apiRequest<{ orders: OrderSummary[] }>('/api/orders', { token }),
      ]);
      if (!mountedRef.current) return;
      const withMenus = restRes.restaurants.filter((r) => r.menuItems.length > 0);
      const visibleRestaurants = withMenus.length > 0 ? withMenus : restRes.restaurants;
      setRestaurants(visibleRestaurants);
      setOrders(ordersRes.orders);
      setActiveOrderId((prev) => prev || ordersRes.orders[0]?.id || null);
      hasLoadedRef.current = true;
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(err instanceof ApiClientError ? err.message : 'Unable to load customer data');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Real SSE live tracking subscription for the selected order
  useEffect(() => {
    setLiveTrack(null);
    if (!activeOrderId) {
      setTrackState('idle');
      return;
    }

    let active = true;
    setTrackState('connecting');
    const source = new EventSource(
      apiUrl(`/api/orders/${encodeURIComponent(activeOrderId)}/track?token=${encodeURIComponent(token)}`)
    );

    const handlePayload = (event: MessageEvent) => {
      if (!active) return;
      try {
        const parsed = JSON.parse(event.data) as TrackingEventPayload & { payment_status?: string };
        if (parsed.order_id && parsed.order_id !== activeOrderId) return;
        setTrackState('live');
        setLiveTrack((prev) => ({
          order_id: parsed.order_id ?? activeOrderId,
          status: parsed.status ?? prev?.status ?? 'PLACED',
          payment_status:
            parsed.payment_status !== undefined ? parsed.payment_status : prev?.payment_status ?? null,
          restaurant_name:
            parsed.restaurant_name !== undefined ? parsed.restaurant_name : prev?.restaurant_name ?? null,
          restaurant_address:
            parsed.restaurant_address !== undefined
              ? parsed.restaurant_address
              : prev?.restaurant_address ?? null,
          restaurant_lat:
            parsed.restaurant_lat !== undefined ? parsed.restaurant_lat : prev?.restaurant_lat ?? null,
          restaurant_lng:
            parsed.restaurant_lng !== undefined ? parsed.restaurant_lng : prev?.restaurant_lng ?? null,
          delivery_address:
            parsed.delivery_address !== undefined ? parsed.delivery_address : prev?.delivery_address ?? null,
          delivery_lat:
            parsed.delivery_lat !== undefined ? parsed.delivery_lat : prev?.delivery_lat ?? null,
          delivery_lng:
            parsed.delivery_lng !== undefined ? parsed.delivery_lng : prev?.delivery_lng ?? null,
          rider_id: parsed.rider_id !== undefined ? parsed.rider_id : prev?.rider_id ?? null,
          rider_name: parsed.rider_name !== undefined ? parsed.rider_name : prev?.rider_name ?? null,
          rider_online:
            parsed.rider_online !== undefined ? parsed.rider_online : prev?.rider_online ?? null,
          last_seen_at:
            parsed.last_seen_at !== undefined ? parsed.last_seen_at : prev?.last_seen_at ?? null,
          lat: parsed.lat !== undefined ? parsed.lat : prev?.lat ?? null,
          lng: parsed.lng !== undefined ? parsed.lng : prev?.lng ?? null,
          eta_seconds:
            parsed.eta_seconds !== undefined ? parsed.eta_seconds : prev?.eta_seconds ?? null,
          distance_remaining_km:
            parsed.distance_remaining_km !== undefined
              ? parsed.distance_remaining_km
              : prev?.distance_remaining_km ?? null,
          updated_at: parsed.updated_at ?? new Date().toISOString(),
        }));
        if (parsed.status || parsed.payment_status) {
          setOrders((prevOrders) =>
            prevOrders.map((o) =>
              o.id === activeOrderId
                ? {
                    ...o,
                    ...(parsed.status ? { status: parsed.status } : {}),
                    ...(parsed.payment_status
                      ? { paymentStatus: parsed.payment_status as OrderSummary['paymentStatus'] }
                      : {}),
                  }
                : o
            )
          );
        }
      } catch {
        // Ignore malformed event
      }
    };

    const handleHeartbeat = () => {
      if (active) setTrackState('live');
    };

    source.onopen = () => {
      if (active) setTrackState('live');
    };
    source.onerror = () => {
      if (active) setTrackState('reconnecting');
    };

    source.addEventListener('snapshot', handlePayload);
    source.addEventListener('location', handlePayload);
    source.addEventListener('status', handlePayload);
    source.addEventListener('assignment', handlePayload);
    source.addEventListener('eta', handlePayload);
    source.addEventListener('heartbeat', handleHeartbeat);

    return () => {
      active = false;
      source.close();
      if (mountedRef.current) setTrackState('idle');
    };
  }, [activeOrderId, token]);

  // Fallback HTTP sync when SSE is reconnecting (e.g. proxy drop or expired session detection)
  useEffect(() => {
    if (!activeOrderId || trackState !== 'reconnecting') return;
    let active = true;
    const poll = async () => {
      try {
        const detail = await apiRequest<
          OrderSummary & {
            rider_online?: boolean | null;
            last_seen_at?: string | null;
            eta_seconds?: number | null;
            distance_remaining_km?: number | null;
            assignment?: (NonNullable<OrderSummary['assignment']> & { lastLat?: number | null; lastLng?: number | null }) | null;
          }
        >(`/api/orders/${encodeURIComponent(activeOrderId)}`, { token });
        if (!active || !mountedRef.current) return;
        setOrders((prev) =>
          prev.map((o) => (o.id === detail.id ? { ...o, ...detail, items: detail.items ?? o.items } : o))
        );
        setLiveTrack((prev) => ({
          order_id: detail.id,
          status: detail.status,
          payment_status: detail.paymentStatus,
          restaurant_name: detail.restaurantName ?? prev?.restaurant_name ?? null,
          restaurant_address: detail.restaurantAddress ?? prev?.restaurant_address ?? null,
          restaurant_lat: detail.restaurantLat ?? prev?.restaurant_lat ?? null,
          restaurant_lng: detail.restaurantLng ?? prev?.restaurant_lng ?? null,
          delivery_address: detail.deliveryAddress,
          delivery_lat: detail.deliveryLat,
          delivery_lng: detail.deliveryLng,
          rider_id: detail.assignment?.riderId ?? null,
          rider_name: detail.assignment?.riderName ?? null,
          rider_online: detail.rider_online ?? null,
          last_seen_at: detail.last_seen_at ?? null,
          lat: detail.rider_online === false ? null : detail.assignment?.lastLat ?? null,
          lng: detail.rider_online === false ? null : detail.assignment?.lastLng ?? null,
          eta_seconds: detail.eta_seconds ?? null,
          distance_remaining_km: detail.distance_remaining_km ?? null,
          updated_at: new Date().toISOString(),
        }));
      } catch {
        // 401 handled globally by unauthorizedHandler; keep retrying transient network failures
      }
    };
    const timer = window.setInterval(() => void poll(), 8000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeOrderId, trackState, token]);

  const activeOrder = useMemo(
    () => orders.find((o) => o.id === activeOrderId) ?? null,
    [orders, activeOrderId]
  );

  const cartTotal = useMemo(
    () => cart.reduce((sum, entry) => sum + entry.item.price * entry.quantity, 0),
    [cart]
  );

  const cartQuantities = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of cart) {
      map.set(entry.item.id, entry.quantity);
    }
    return map;
  }, [cart]);

  const addToCart = (item: MenuItemDTO) => {
    setCart((prev) => {
      const switchedRestaurant =
        prev.length > 0 && prev[0].item.restaurantId !== item.restaurantId;
      if (switchedRestaurant) {
        onToast(
          'info',
          `Cart switched to ${item.restaurant?.name || 'the selected restaurant'} (orders target one kitchen).`
        );
      }
      // Keep cart scoped to one restaurant
      const filtered = prev.filter((entry) => entry.item.restaurantId === item.restaurantId);
      const existing = filtered.find((entry) => entry.item.id === item.id);
      if (existing) {
        return filtered.map((entry) =>
          entry.item.id === item.id ? { ...entry, quantity: entry.quantity + 1 } : entry
        );
      }
      return [...filtered, { item, quantity: 1 }];
    });
  };

  const updateQty = (itemId: string, delta: number) => {
    setCart((prev) =>
      prev
        .map((entry) =>
          entry.item.id === itemId ? { ...entry, quantity: entry.quantity + delta } : entry
        )
        .filter((entry) => entry.quantity > 0)
    );
  };

  const handleCheckout = async () => {
    if (cart.length === 0) return;
    setPlacingOrder(true);
    try {
      const idempotencyKey = `web-${crypto.randomUUID()}`;
      const order = await createOrder(
        token,
        {
          restaurant_id: cart[0].item.restaurantId,
          items: cart.map((entry) => ({
            menu_item_id: entry.item.id,
            name: entry.item.name,
            quantity: entry.quantity,
            unit_price: entry.item.price,
          })),
          delivery_lat: deliveryLat,
          delivery_lng: deliveryLng,
          delivery_address: deliveryAddress,
        },
        idempotencyKey
      );
      setCart([]);
      setOrders((prev) => [order, ...prev.filter((o) => o.id !== order.id)]);
      setActiveOrderId(order.id);
      setSupportMessages([]);
      setTab('orders');
      onToast('success', `Order ${order.id.slice(0, 8)} placed. Awaiting signed payment webhook.`);
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Failed to place order');
    } finally {
      setPlacingOrder(false);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    try {
      const updated = await apiRequest<OrderSummary>(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: { status: 'CANCELLED', reason: 'Cancelled by customer' },
      });
      setOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
                ...o,
                ...updated,
                items: updated.items ?? o.items,
                restaurantLat: updated.restaurantLat ?? o.restaurantLat,
                restaurantLng: updated.restaurantLng ?? o.restaurantLng,
                restaurantAddress: updated.restaurantAddress ?? o.restaurantAddress,
              }
            : o
        )
      );
      onToast('info', `Order ${orderId.slice(0, 8)} cancelled.`);
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Cannot cancel order');
    }
  };

  const handleAskSupport = async (preset?: string) => {
    const q = (preset ?? supportQuestion).trim();
    if (!q || !activeOrderId) return;
    setSupportQuestion('');
    setSupportMessages((prev) => [...prev, { role: 'user', text: q }]);
    setSupportLoading(true);
    try {
      const res = await apiRequest<SupportResponseDTO>('/api/support/ask', {
        method: 'POST',
        token,
        body: { order_id: activeOrderId, question: q },
      });
      setSupportMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: res.answer,
          meta: `${res.source === 'GEMINI' ? 'Gemini' : 'Grounded DB fallback'} · ${res.delay_classification.reason_code}`,
        },
      ]);
    } catch (err) {
      setSupportMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: err instanceof ApiClientError ? err.message : 'Support request failed.',
        },
      ]);
    } finally {
      setSupportLoading(false);
    }
  };

  const trackingPins: MapPin[] = useMemo(() => {
    if (!activeOrder) return [];
    const pins: MapPin[] = [];

    const custLat = liveTrack?.delivery_lat ?? activeOrder.deliveryLat;
    const custLng = liveTrack?.delivery_lng ?? activeOrder.deliveryLng;
    if (Number.isFinite(custLat) && Number.isFinite(custLng)) {
      pins.push({
        id: 'customer',
        lat: custLat,
        lng: custLng,
        kind: 'customer',
        label: 'Delivery Pin',
        detail: liveTrack?.delivery_address || activeOrder.deliveryAddress,
      });
    }

    const restFallback = restaurants.find((r) => r.id === activeOrder.restaurantId);
    const restLat = liveTrack?.restaurant_lat ?? activeOrder.restaurantLat ?? restFallback?.lat;
    const restLng = liveTrack?.restaurant_lng ?? activeOrder.restaurantLng ?? restFallback?.lng;
    const restName =
      liveTrack?.restaurant_name || activeOrder.restaurantName || restFallback?.name || 'Partner Kitchen';
    const restAddress =
      liveTrack?.restaurant_address || activeOrder.restaurantAddress || restFallback?.address || '';
    if (restLat != null && restLng != null && Number.isFinite(restLat) && Number.isFinite(restLng)) {
      pins.push({
        id: 'restaurant',
        lat: restLat,
        lng: restLng,
        kind: 'restaurant',
        label: restName,
        detail: restAddress,
      });
    }

    if (
      liveTrack &&
      liveTrack.rider_online !== false &&
      liveTrack.lat != null &&
      liveTrack.lng != null &&
      Number.isFinite(liveTrack.lat) &&
      Number.isFinite(liveTrack.lng)
    ) {
      pins.push({
        id: 'rider',
        lat: liveTrack.lat,
        lng: liveTrack.lng,
        kind: 'rider',
        label: liveTrack.rider_name || 'Assigned Rider',
        detail: `ETA ${formatDuration(liveTrack.eta_seconds)}`,
      });
    }
    return pins;
  }, [activeOrder, restaurants, liveTrack]);

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-6 py-10">
        <SkeletonRows count={5} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-neutral-200 dark:border-neutral-800">
        <div>
          <h1 className="font-display text-2xl font-bold text-neutral-900 dark:text-white">
            Customer Portal
          </h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            Browse kitchens, place idempotent orders, track live SSE telemetry, and ask Gemini support.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-1">
            <button
              type="button"
              onClick={() => setTab('discover')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                tab === 'discover'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Restaurants
            </button>
            <button
              type="button"
              onClick={() => setTab('orders')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                tab === 'orders'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Orders &amp; Live Tracking ({orders.length})
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            aria-label="Refresh data"
            className="rounded-lg border border-neutral-300 dark:border-neutral-700 p-2 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-900"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      {loadError && (
        <div className="mt-6 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
          {loadError}
        </div>
      )}

      {tab === 'discover' && (
        <div className="mt-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
          <div className="lg:col-span-8">
            <MarketplaceBrowser
              restaurants={restaurants}
              cartQuantities={cartQuantities}
              onAddToCart={addToCart}
              onUpdateQty={updateQty}
            />
          </div>

          <aside className="lg:col-span-4">
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 sticky top-20">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white inline-flex items-center gap-2">
                  <ShoppingBag className="h-4 w-4 text-tomato-500" />
                  Order Cart
                </h2>
                {cart.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCart([])}
                    className="text-xs text-neutral-500 hover:text-red-600 inline-flex items-center gap-1"
                  >
                    <Trash2 className="h-3 w-3" />
                    Clear
                  </button>
                )}
              </div>

              {cart.length === 0 ? (
                <p className="mt-4 text-sm text-neutral-500 dark:text-neutral-400">
                  Add dishes from a partner kitchen to create an idempotent order.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {cart.map(({ item, quantity }) => (
                    <div key={item.id} className="flex items-center justify-between gap-2 text-sm">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-neutral-900 dark:text-white">
                          {item.name}
                        </p>
                        <p className="text-xs font-mono text-neutral-500 tabular-nums">
                          {formatCurrency(item.price * quantity)}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => updateQty(item.id, -1)}
                          aria-label="Decrease quantity"
                          className="rounded border border-neutral-300 dark:border-neutral-700 p-1"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <span className="w-5 text-center font-mono text-xs tabular-nums">{quantity}</span>
                        <button
                          type="button"
                          onClick={() => updateQty(item.id, 1)}
                          aria-label="Increase quantity"
                          className="rounded border border-neutral-300 dark:border-neutral-700 p-1"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}

                  <div className="pt-4 border-t border-neutral-200 dark:border-neutral-800 space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                        Delivery address
                      </label>
                      <input
                        type="text"
                        value={deliveryAddress}
                        onChange={(e) => setDeliveryAddress(e.target.value)}
                        className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 text-xs"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] text-neutral-500 mb-1">Latitude</label>
                        <input
                          type="number"
                          step="0.0001"
                          value={deliveryLat}
                          onChange={(e) => setDeliveryLat(Number(e.target.value))}
                          className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2 py-1 text-xs font-mono tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-neutral-500 mb-1">Longitude</label>
                        <input
                          type="number"
                          step="0.0001"
                          value={deliveryLng}
                          onChange={(e) => setDeliveryLng(Number(e.target.value))}
                          className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2 py-1 text-xs font-mono tabular-nums"
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm font-semibold">
                      <span>Total</span>
                      <span className="font-mono tabular-nums">{formatCurrency(cartTotal)}</span>
                    </div>
                    <button
                      type="button"
                      disabled={placingOrder}
                      onClick={handleCheckout}
                      className="w-full rounded-lg bg-tomato-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-tomato-600 disabled:opacity-60 transition-colors"
                    >
                      {placingOrder ? 'Placing order...' : 'Place Order'}
                    </button>
                    <p className="text-[11px] text-neutral-500 leading-snug">
                      Payment must be verified via signed <code className="font-mono">POST /api/payments/webhook</code>{' '}
                      (use <code className="font-mono">npm run mock:payment</code>).
                    </p>
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {tab === 'orders' && (
        <div className="mt-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
          <div className="lg:col-span-4 space-y-3">
            {orders.length === 0 ? (
              <EmptyNotice
                title="No orders yet"
                description="Orders placed from the Restaurants tab appear here with live SSE tracking."
                actionLabel="Browse Restaurants"
                onAction={() => setTab('discover')}
              />
            ) : (
              orders.map((order) => (
                <button
                  key={order.id}
                  type="button"
                  onClick={() => {
                    setActiveOrderId(order.id);
                    setSupportMessages([]);
                  }}
                  className={`w-full text-left rounded-xl border p-4 transition-colors ${
                    activeOrderId === order.id
                      ? 'border-tomato-500 bg-tomato-50/60 dark:bg-tomato-500/10'
                      : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 hover:border-neutral-300'
                  }`}
                >
                  <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
                    <span className="font-mono">{order.id.slice(0, 8)}</span>
                    <span>{order.status} · {order.paymentStatus}</span>
                  </div>
                  <p className="mt-1 font-semibold text-sm text-neutral-900 dark:text-white">
                    {order.restaurantName || 'Partner Kitchen'}
                  </p>
                  <p className="mt-1 font-mono text-xs text-neutral-600 dark:text-neutral-400 tabular-nums">
                    {formatCurrency(order.total)}
                  </p>
                </button>
              ))
            )}
          </div>

          <div className="lg:col-span-8 space-y-6">
            {activeOrder && (
              <>
                <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <p className="font-mono text-xs text-neutral-500">
                        Order {activeOrder.id} · Payment {activeOrder.paymentStatus}
                      </p>
                      <h2 className="mt-1 font-display text-xl font-bold text-neutral-900 dark:text-white">
                        {liveTrack?.status || activeOrder.status}
                      </h2>
                      <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                        {trackState === 'live'
                          ? 'Live tracking connected'
                          : trackState === 'reconnecting'
                          ? 'Reconnecting to live stream...'
                          : trackState === 'connecting'
                          ? 'Connecting to live stream...'
                          : 'Live tracking idle'}
                        {liveTrack?.rider_id && liveTrack.rider_online === false
                          ? ' · Rider offline (location unavailable)'
                          : liveTrack?.rider_id && (liveTrack.lat == null || liveTrack.lng == null)
                          ? ` · Rider: ${liveTrack.rider_name || 'Assigned'} (GPS pending)`
                          : liveTrack?.rider_name
                          ? ` · Rider: ${liveTrack.rider_name}`
                          : ' · Awaiting rider assignment'}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-neutral-500">Estimated Arrival</p>
                      <p className="font-mono text-lg font-semibold text-tomato-500 tabular-nums">
                        {formatDuration(liveTrack?.eta_seconds ?? null)}
                      </p>
                      {liveTrack?.distance_remaining_km != null && (
                        <p className="text-xs font-mono text-neutral-500 tabular-nums">
                          {liveTrack.distance_remaining_km} km remaining
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Lifecycle timeline */}
                  <div className="mt-6 grid grid-cols-5 gap-2">
                    {ORDER_STEPS.map((step, idx) => {
                      const currentStatus = liveTrack?.status || activeOrder.status;
                      const activeIdx = ORDER_STEPS.indexOf(currentStatus as (typeof ORDER_STEPS)[number]);
                      const reached = currentStatus !== 'CANCELLED' && idx <= activeIdx;
                      return (
                        <div key={step} className="space-y-1.5">
                          <div
                            className={`h-1.5 rounded-full transition-colors ${
                              reached ? 'bg-tomato-500' : 'bg-neutral-200 dark:bg-neutral-800'
                            }`}
                          />
                          <p className={`text-[11px] font-medium ${reached ? 'text-neutral-900 dark:text-white' : 'text-neutral-400'}`}>
                            {step.replace('_', ' ')}
                          </p>
                        </div>
                      );
                    })}
                  </div>

                  {(liveTrack?.status || activeOrder.status) === 'PLACED' && (
                    <div className="mt-5 pt-4 border-t border-neutral-200 dark:border-neutral-800">
                      <button
                        type="button"
                        onClick={() => void handleCancelOrder(activeOrder.id)}
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-600 hover:text-red-700"
                      >
                        <XCircle className="h-4 w-4" />
                        Cancel Order
                      </button>
                    </div>
                  )}
                </div>

                <LiveMap
                  center={[activeOrder.deliveryLat, activeOrder.deliveryLng]}
                  pins={trackingPins}
                  orderStatus={liveTrack?.status || activeOrder.status}
                  className="h-80 w-full"
                />

                {/* Gemini AI Support Chat */}
                <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-base font-semibold text-neutral-900 dark:text-white inline-flex items-center gap-2">
                      <MessageSquare className="h-4 w-4 text-tomato-500" />
                      Order Support Assistant
                    </h3>
                    <span className="text-xs text-neutral-500">Grounded via backend tools</span>
                  </div>

                  <div className="mt-3 flex flex-wrap gap-2">
                    {[
                      'Where is my order?',
                      'Why is my order late?',
                      'Has my payment succeeded?',
                      'Has a rider been assigned?',
                    ].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => void handleAskSupport(preset)}
                        className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1 text-xs text-neutral-700 dark:text-neutral-300 hover:border-tomato-500"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>

                  <div className="mt-4 max-h-56 overflow-y-auto space-y-2.5 pr-1">
                    {supportMessages.map((msg, idx) => (
                      <div
                        key={idx}
                        className={`rounded-lg px-3.5 py-2.5 text-sm ${
                          msg.role === 'user'
                            ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900 ml-8'
                            : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-900 dark:text-neutral-100 mr-8'
                        }`}
                      >
                        <p>{msg.text}</p>
                        {msg.meta && (
                          <p className="mt-1 text-[11px] font-mono text-neutral-500 dark:text-neutral-400">
                            {msg.meta}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleAskSupport();
                    }}
                    className="mt-3 flex gap-2"
                  >
                    <input
                      type="text"
                      value={supportQuestion}
                      onChange={(e) => setSupportQuestion(e.target.value)}
                      placeholder="Ask about status, payment, rider, or ETA..."
                      className="flex-1 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                    />
                    <button
                      type="submit"
                      disabled={supportLoading || !supportQuestion.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-tomato-500 px-4 py-2 text-sm font-semibold text-white hover:bg-tomato-600 disabled:opacity-50"
                    >
                      <Send className="h-4 w-4" />
                      Ask
                    </button>
                  </form>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
