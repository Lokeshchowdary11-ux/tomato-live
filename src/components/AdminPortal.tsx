import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Search, Terminal } from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import {
  apiRequest,
  ApiClientError,
  type AdminOverviewDTO,
  type AuthUser,
} from '../lib/api.ts';
import { formatCurrency } from '../shared/types.ts';
import { LiveMap, type MapPin } from './LiveMap.tsx';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';
import { MenuManager } from './MenuManager.tsx';

interface AdminPortalProps {
  token: string;
  user: AuthUser;
  onToast?: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function AdminPortal({ token, onToast }: AdminPortalProps) {
  const [tab, setTab] = useState<'overview' | 'menu'>('overview');
  const [selectedRestId, setSelectedRestId] = useState<string>('');
  const [data, setData] = useState<AdminOverviewDTO | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const notify = useCallback(
    (kind: 'success' | 'error' | 'info', text: string) => {
      if (onToast) onToast(kind, text);
    },
    [onToast]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<AdminOverviewDTO>('/api/analytics/overview', { token });
      if (!mountedRef.current) return;
      setData(res);
      if (res.map.restaurants.length > 0 && !selectedRestId) {
        setSelectedRestId(res.map.restaurants[0].id);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof ApiClientError ? err.message : 'Unable to fetch operations overview');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const mapPins: MapPin[] = useMemo(() => {
    if (!data) return [];
    return [
      ...data.map.restaurants.map((r) => ({
        id: `rest-${r.id}`,
        lat: r.lat,
        lng: r.lng,
        kind: 'restaurant' as const,
        label: r.name,
        detail: r.cuisine,
      })),
      ...data.map.riders.map((r) => ({
        id: `rider-${r.id}`,
        lat: r.lat,
        lng: r.lng,
        kind: 'rider' as const,
        label: r.name,
        detail: `${r.activeOrdersCount}/${r.capacity} orders · ${r.vehicleType}`,
      })),
    ];
  }, [data]);

  const filteredOrders = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    if (!q) return data.orders;
    return data.orders.filter(
      (o) =>
        o.id.toLowerCase().includes(q) ||
        o.restaurantName.toLowerCase().includes(q) ||
        o.status.toLowerCase().includes(q) ||
        (o.riderName || '').toLowerCase().includes(q)
    );
  }, [data, search]);

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-neutral-200 dark:border-neutral-800">
        <div>
          <h1 className="font-display text-2xl font-bold text-neutral-900 dark:text-white">
            Admin Operations Center
          </h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            Live metrics aggregated directly from PostgreSQL and Redis GEO. No fabricated statistics.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-1">
            <button
              type="button"
              onClick={() => setTab('overview')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                tab === 'overview'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Overview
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
              Menu &amp; Restaurants ({data?.map.restaurants.length ?? 0})
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="inline-flex items-center gap-2 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-semibold hover:bg-neutral-50 dark:hover:bg-neutral-900"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh Metrics
          </button>
        </div>
      </div>

      {tab === 'menu' && (
        <div className="mt-6 space-y-5">
          {data && data.map.restaurants.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
                <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                  Select Restaurant:
                </label>
                <select
                  value={selectedRestId}
                  onChange={(e) => setSelectedRestId(e.target.value)}
                  className="min-w-[240px] flex-1 max-w-md rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-xs font-medium"
                >
                  {data.map.restaurants.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} — {r.cuisine}
                    </option>
                  ))}
                </select>
              </div>
              {selectedRestId && (
                <MenuManager
                  token={token}
                  restaurantId={selectedRestId}
                  restaurantName={data.map.restaurants.find((r) => r.id === selectedRestId)?.name}
                  onToast={notify}
                />
              )}
            </>
          ) : (
            <EmptyNotice
              title="No restaurants available"
              description="Refresh metrics or run the marketplace seed script to populate partner kitchens."
            />
          )}
        </div>
      )}

      {tab === 'overview' && (<>

      {error && (
        <div className="mt-6 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="mt-8">
          <SkeletonRows count={6} />
        </div>
      ) : data ? (
        <div className="mt-8 space-y-8">
          {/* Real KPI Grid */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {[
              { label: 'Total Orders', value: data.kpis.totalOrders },
              { label: 'Active Deliveries', value: data.kpis.activeDeliveries },
              { label: 'Online Riders', value: data.kpis.onlineRiders },
              { label: 'Pending Dispatches', value: data.kpis.pendingDispatches },
              {
                label: 'Available Capacity',
                value: `${data.kpis.availableCapacity} / ${data.kpis.totalCapacity}`,
              },
              { label: 'Avg Dispatch Latency', value: `${data.kpis.avgDispatchLatencyMs} ms` },
              { label: 'Payment Success Rate', value: `${data.kpis.paymentSuccessRate}%` },
              { label: 'Expired Offers', value: data.kpis.expiredOffers },
            ].map((kpi) => (
              <div
                key={kpi.label}
                className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4"
              >
                <p className="text-xs text-neutral-500 dark:text-neutral-400">{kpi.label}</p>
                <p className="mt-1 font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
                  {kpi.value}
                </p>
              </div>
            ))}
          </div>

          {/* City Map + Event Feed */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 space-y-2">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
                Live City Fleet Map
              </h2>
              <LiveMap center={[16.3067, 80.4365]} pins={mapPins} className="h-80 w-full" />
            </div>

            <div className="lg:col-span-5 space-y-2">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
                Recent Dispatch Attempts
              </h2>
              <div className="h-80 overflow-y-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 divide-y divide-neutral-200 dark:divide-neutral-800">
                {data.eventFeed.length === 0 ? (
                  <p className="p-6 text-sm text-neutral-500">No dispatch events recorded yet.</p>
                ) : (
                  data.eventFeed.map((evt) => (
                    <div key={evt.id} className="p-3 text-xs space-y-0.5">
                      <div className="flex items-center justify-between text-neutral-500">
                        <span className="font-mono font-semibold text-neutral-900 dark:text-white">
                          {evt.status}
                        </span>
                        <span className="font-mono tabular-nums">
                          {evt.latencyMs != null ? `${evt.latencyMs} ms` : '—'}
                        </span>
                      </div>
                      <p className="text-neutral-600 dark:text-neutral-400">
                        Order {evt.orderId.slice(0, 8)} · Attempt {evt.attemptNumber} · {evt.radiusKm} km
                      </p>
                      {evt.reason && <p className="text-neutral-500 truncate">{evt.reason}</p>}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Analytics Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white mb-4">
                Order Status Distribution
              </h2>
              {data.statusDistribution.length === 0 ? (
                <p className="text-sm text-neutral-500 py-10 text-center">No order status data yet.</p>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.statusDistribution}>
                      <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.2} />
                      <XAxis dataKey="status" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="count" fill="#e53935" radius={[6, 6, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white mb-4">
                AI Delay Classifications
              </h2>
              {data.delayClassifications.length === 0 ? (
                <p className="text-sm text-neutral-500 py-10 text-center">
                  No delay classifications recorded yet. Ask the Order Support Assistant to generate grounded classifications.
                </p>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.delayClassifications}>
                      <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.2} />
                      <XAxis dataKey="reasonCode" tick={{ fontSize: 10 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="count" fill="#171717" radius={[6, 6, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          {/* Searchable Order Management */}
          <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 overflow-hidden">
            <div className="p-4 border-b border-neutral-200 dark:border-neutral-800 flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
                Order Management
              </h2>
              <div className="relative w-full sm:w-64">
                <Search className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search order, kitchen, rider..."
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 pl-9 pr-3 py-1.5 text-xs"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-neutral-50 dark:bg-neutral-800/50 text-xs text-neutral-500">
                  <tr>
                    <th className="text-left font-medium px-4 py-2.5">Order ID</th>
                    <th className="text-left font-medium px-4 py-2.5">Kitchen</th>
                    <th className="text-left font-medium px-4 py-2.5">Status</th>
                    <th className="text-left font-medium px-4 py-2.5">Payment</th>
                    <th className="text-left font-medium px-4 py-2.5">Rider</th>
                    <th className="text-right font-medium px-4 py-2.5">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                  {filteredOrders.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-xs text-neutral-500">
                        No matching orders found.
                      </td>
                    </tr>
                  ) : (
                    filteredOrders.map((o) => (
                      <tr key={o.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/30">
                        <td className="px-4 py-2.5 font-mono text-xs">{o.id.slice(0, 8)}</td>
                        <td className="px-4 py-2.5">{o.restaurantName}</td>
                        <td className="px-4 py-2.5 text-xs font-semibold">{o.status}</td>
                        <td className="px-4 py-2.5 text-xs">{o.paymentStatus}</td>
                        <td className="px-4 py-2.5 text-xs text-neutral-500">{o.riderName || 'Unassigned'}</td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatCurrency(o.total)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Load Simulator CLI reference */}
          <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50 p-5">
            <h2 className="font-display text-sm font-semibold text-neutral-900 dark:text-white inline-flex items-center gap-2">
              <Terminal className="h-4 w-4 text-tomato-500" />
              Run real HTTP simulator &amp; stress test
            </h2>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Exercises real <code className="font-mono">/api/eval/actors</code>, signed payment webhooks, 5s GPS pings, BullMQ dispatch, and invariant verification.
            </p>
            <pre className="mt-3 rounded-lg bg-neutral-950 text-neutral-100 p-3 text-xs font-mono overflow-x-auto">
              npm run simulate          # 100 riders, 200 orders{'\n'}npm run simulate:stress   # 100 riders, 300 orders in 2 minutes
            </pre>
          </div>
        </div>
      ) : (
        <div className="mt-8">
          <EmptyNotice
            title="Operations data unavailable"
            description="Ensure PostgreSQL and Redis are running and connected, then refresh."
            actionLabel="Retry"
            onAction={() => void loadOverview()}
          />
        </div>
      )}
      </>)}
    </div>
  );
}
