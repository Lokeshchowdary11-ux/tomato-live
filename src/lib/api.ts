import type { UserRole, OrderSummary, DelayReasonCode } from '../shared/types.ts';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  customer_id: string | null;
  restaurant_id: string | null;
  rider_id: string | null;
}

export interface ReadinessState {
  status: 'ready' | 'degraded';
  dependencies: {
    postgres: { ok: boolean; latencyMs?: number; error?: string };
    redis: { ok: boolean; latencyMs?: number; error?: string };
    gemini_configured: boolean;
    email_configured?: boolean;
    payment_webhook_configured: boolean;
    eval_hooks_enabled: boolean;
  };
  timestamp: string;
}

export interface RestaurantSummaryDTO {
  id: string;
  name: string;
  cuisine: string;
  area?: string | null;
  city?: string;
  rating?: number;
  avgPrepMins: number;
  offerText?: string | null;
  isOpen: boolean;
}

export interface RestaurantDTO {
  id: string;
  name: string;
  cuisine: string;
  address: string;
  area?: string | null;
  city?: string;
  lat: number;
  lng: number;
  imageUrl: string | null;
  rating?: number;
  ratingCount?: number;
  offerText?: string | null;
  isOpen: boolean;
  avgPrepMins: number;
  menuItemCount?: number;
  menuItems: MenuItemDTO[];
}

export interface MenuItemDTO {
  id: string;
  restaurantId: string;
  name: string;
  description: string;
  category: string;
  price: number;
  originalPrice?: number | null;
  offerDiscountPct?: number;
  imageUrl: string | null;
  isVeg?: boolean;
  rating?: number;
  ratingCount?: number;
  prepTimeMins?: number;
  isBestseller?: boolean;
  isPopular?: boolean;
  isRecommended?: boolean;
  tags?: string[];
  isAvailable: boolean;
  createdAt?: string;
  updatedAt?: string;
  restaurant?: RestaurantSummaryDTO;
}

export interface MenuCategoryDTO {
  name: string;
  count: number;
  imageUrl: string;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export interface MenuHighlightsDTO {
  bestsellers: MenuItemDTO[];
  popular: MenuItemDTO[];
  offers: MenuItemDTO[];
  recommended: MenuItemDTO[];
}

export interface RiderOfferDetail {
  offer_id: string;
  order_id: string;
  distance_km: number | null;
  surge_factor: number;
  batch_order_id: string | null;
  expires_at: string;
  restaurant_name: string;
  restaurant_address: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_address: string;
  delivery_lat: number;
  delivery_lng: number;
  order_total: number;
}

export interface RiderProfileDTO {
  id: string;
  name: string;
  email: string;
  vehicleType: string;
  capacity: number;
  activeOrdersCount: number;
  isOnline: boolean;
  lastLat: number | null;
  lastLng: number | null;
  lastSeenAt: string | null;
  activeAssignments: Array<{
    id: string;
    orderId: string;
    status: string;
    total: number;
    restaurantName: string;
    restaurantAddress: string;
    restaurantLat: number;
    restaurantLng: number;
    deliveryAddress: string;
    deliveryLat: number;
    deliveryLng: number;
    assignedAt: string;
    distanceToPickupKm: number | null;
  }>;
}

export interface AdminOverviewDTO {
  kpis: {
    totalOrders: number;
    activeDeliveries: number;
    onlineRiders: number;
    pendingDispatches: number;
    deliveredOrders: number;
    cancelledOrders: number;
    availableCapacity: number;
    totalCapacity: number;
    avgDispatchLatencyMs: number;
    avgDeliveryMins: number;
    paymentSuccessRate: number;
    expiredOffers: number;
  };
  statusDistribution: Array<{ status: string; count: number }>;
  delayClassifications: Array<{ reasonCode: DelayReasonCode; count: number }>;
  riderUtilization: Array<{
    id: string;
    name: string;
    active: number;
    capacity: number;
    utilizationPct: number;
  }>;
  map: {
    restaurants: Array<{ id: string; name: string; cuisine: string; lat: number; lng: number; isOpen: boolean }>;
    riders: Array<{
      id: string;
      name: string;
      lat: number;
      lng: number;
      activeOrdersCount: number;
      capacity: number;
      vehicleType: string;
    }>;
  };
  eventFeed: Array<{
    id: string;
    orderId: string;
    attemptNumber: number;
    radiusKm: number;
    candidatesSeen: number;
    status: string;
    latencyMs: number | null;
    reason: string | null;
    createdAt: string;
  }>;
  orders: Array<{
    id: string;
    status: string;
    total: number;
    paymentStatus: string;
    restaurantName: string;
    riderName: string | null;
    placedAt: string;
  }>;
}

export interface SupportResponseDTO {
  order_id: string;
  answer: string;
  delay_classification: {
    reason_code: DelayReasonCode;
    explanation: string;
    evidence: Record<string, unknown>;
  };
  tools_used: string[];
  source: 'GEMINI' | 'DETERMINISTIC_FALLBACK';
}

export class ApiClientError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const RAW_API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || '';
const API_BASE_URL = RAW_API_BASE.replace(/\/+$/, '');

type UnauthorizedHandler = (code: string, message: string) => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return API_BASE_URL ? `${API_BASE_URL}${normalized}` : normalized;
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers || {}),
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }

  const res = await fetch(apiUrl(path), {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const errObj = (json as { error?: { code?: string; message?: string } })?.error;
    const code = errObj?.code || `HTTP_${res.status}`;
    const message = errObj?.message || `Request failed with status ${res.status}`;
    if (
      res.status === 401 &&
      Boolean(options.token) &&
      (code === 'TOKEN_EXPIRED' || code === 'INVALID_TOKEN' || code === 'UNAUTHORIZED')
    ) {
      unauthorizedHandler?.(code, message);
    }
    throw new ApiClientError(res.status, code, message);
  }

  return json as T;
}

export function fetchReadiness(): Promise<ReadinessState> {
  return fetch(apiUrl('/ready')).then(async (res) => (await res.json()) as ReadinessState);
}

export function createOrder(
  token: string,
  payload: {
    restaurant_id: string;
    items: Array<{ menu_item_id?: string; name: string; quantity: number; unit_price: number }>;
    delivery_lat: number;
    delivery_lng: number;
    delivery_address: string;
  },
  idempotencyKey: string
): Promise<OrderSummary> {
  return apiRequest<OrderSummary>('/api/orders', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: payload,
  });
}
