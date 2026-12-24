import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, CheckCircle2, Clock, PackageCheck } from 'lucide-react';
import { apiRequest, ApiClientError, type AuthUser } from '../lib/api.ts';
import { formatCurrency, type OrderSummary } from '../shared/types.ts';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';
import { MenuManager } from './MenuManager.tsx';

interface RestaurantPortalProps {
  token: string;
  user: AuthUser;
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function RestaurantPortal({ token, user, onToast }: RestaurantPortalProps) {
  const [tab, setTab] = useState<'orders' | 'menu'>('orders');
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const restaurantId = user.restaurant_id;

  const loadOrders = useCallback(async () => {
    if (!restaurantId) {
      setLoading(false);
      setError('No restaurant profile attached to this account.');
      return;
    }
    if (!hasLoadedRef.current) setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ orders: OrderSummary[] }>(
        `/api/restaurants/${encodeURIComponent(restaurantId)}/orders`,
        { token }
      );
      if (!mountedRef.current) return;
      setOrders(res.orders);
      hasLoadedRef.current = true;
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof ApiClientError ? err.message : 'Unable to fetch restaurant orders');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [restaurantId, token]);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  const transitionOrder = async (orderId: string, status: 'ACCEPTED' | 'READY' | 'CANCELLED') => {
    setBusyId(orderId);
    try {
      await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: { status },
      });
      onToast(
        'success',
        status === 'READY'
          ? `Order ${orderId.slice(0, 8)} marked READY. Outbox event persisted for BullMQ dispatch.`
          : `Order ${orderId.slice(0, 8)} transitioned to ${status}.`
      );
      await loadOrders();
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Status update failed');
    } finally {
      setBusyId(null);
    }
  };

  const pendingCount = orders.filter((o) => o.status === 'PLACED').length;
  const prepCount = orders.filter((o) => o.status === 'ACCEPTED').length;
  const readyCount = orders.filter((o) => o.status === 'READY').length;
  const completedCount = orders.filter((o) => o.status === 'DELIVERED').length;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-neutral-200 dark:border-neutral-800">
        <div>
          <h1 className="font-display text-2xl font-bold text-neutral-900 dark:text-white">
            Restaurant Portal
          </h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            Verify payment success before accepting orders. Marking READY dispatches the nearest online rider asynchronously.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-1">
            <button
              type="button"
              onClick={() => setTab('orders')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                tab === 'orders'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Orders ({orders.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('menu')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                tab === 'menu'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Menu Management
            </button>
          </div>
          {tab === 'orders' && (
            <button
              type="button"
              onClick={() => void loadOrders()}
              className="inline-flex items-center gap-2 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-semibold hover:bg-neutral-50 dark:hover:bg-neutral-900"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          )}
        </div>
      </div>

      {tab === 'menu' && restaurantId && (
        <div className="mt-6">
          <MenuManager
            token={token}
            restaurantId={restaurantId}
            restaurantName={user.name}
            onToast={onToast}
          />
        </div>
      )}

      {tab === 'orders' && (<>

      <div className="mt-6 grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Incoming (Placed)', value: pendingCount },
          { label: 'In Preparation', value: prepCount },
          { label: 'Ready / Dispatching', value: readyCount },
          { label: 'Delivered', value: completedCount },
        ].map((stat) => (
          <div
            key={stat.label}
            className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4"
          >
            <p className="text-xs text-neutral-500 dark:text-neutral-400">{stat.label}</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
              {stat.value}
            </p>
          </div>
        ))}
      </div>

      {error && (
        <div className="mt-6 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
          {error}
        </div>
      )}

      <div className="mt-8">
        {loading ? (
          <SkeletonRows count={4} />
        ) : orders.length === 0 ? (
          <EmptyNotice
            title="No incoming orders"
            description="Orders placed for your restaurant will appear here with payment verification and preparation controls."
          />
        ) : (
          <div className="divide-y divide-neutral-200 dark:divide-neutral-800 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900">
            {orders.map((order) => {
              const paid = order.paymentStatus === 'SUCCEEDED';
              const elapsedMins = order.acceptedAt
                ? Math.max(0, Math.round((Date.now() - new Date(order.acceptedAt).getTime()) / 60000))
                : null;
              return (
                <div key={order.id} className="p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                      <span className="font-mono">{order.id.slice(0, 8)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-neutral-900 dark:text-white">{order.status}</span>
                      <span aria-hidden="true">·</span>
                      <span className={paid ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                        Payment: {order.paymentStatus}
                      </span>
                      {elapsedMins !== null && order.status === 'ACCEPTED' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                            <Clock className="h-3 w-3" />
                            {elapsedMins} min in prep
                          </span>
                        </>
                      )}
                    </div>
                    <p className="text-sm font-medium text-neutral-900 dark:text-white">
                      {order.items?.map((i) => `${i.quantity}× ${i.name}`).join(', ') || 'Order items'}
                    </p>
                    <p className="text-xs font-mono text-neutral-500 tabular-nums">
                      Total: {formatCurrency(order.total)}
                      {order.assignment?.riderName ? ` · Rider: ${order.assignment.riderName}` : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {order.status === 'PLACED' && (
                      <>
                        <button
                          type="button"
                          disabled={busyId === order.id || !paid}
                          title={!paid ? 'Payment webhook must succeed before accepting' : undefined}
                          onClick={() => void transitionOrder(order.id, 'ACCEPTED')}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-tomato-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-tomato-600 disabled:opacity-45 whitespace-nowrap"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Accept Order
                        </button>
                        <button
                          type="button"
                          disabled={busyId === order.id}
                          onClick={() => void transitionOrder(order.id, 'CANCELLED')}
                          className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-2 text-xs font-semibold hover:text-red-600 whitespace-nowrap"
                        >
                          Cancel
                        </button>
                      </>
                    )}
                    {order.status === 'ACCEPTED' && (
                      <button
                        type="button"
                        disabled={busyId === order.id}
                        onClick={() => void transitionOrder(order.id, 'READY')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-white dark:text-neutral-900 px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 whitespace-nowrap"
                      >
                        <PackageCheck className="h-3.5 w-3.5" />
                        Mark Ready &amp; Dispatch
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </>)}
    </div>
  );
}
