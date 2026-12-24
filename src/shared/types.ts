export type UserRole = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type DelayReasonCode =
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFLINE'
  | 'DISPATCH_TIMEOUT'
  | 'DELIVERY_IN_PROGRESS_DELAY'
  | 'PAYMENT_PENDING'
  | 'NO_DELAY'
  | 'UNKNOWN';

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'DELIVERED',
  'CANCELLED',
]);

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Computes great-circle distance between two coordinates in kilometers.
 */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export interface EtaCalculation {
  distanceRemainingKm: number | null;
  etaSeconds: number | null;
}

/**
 * Calculates remaining distance and ETA strictly from real coordinates.
 * Never fabricates missing coordinates or ETA values.
 */
export function calculateDeliveryEta(params: {
  status: OrderStatus;
  riderLat: number | null | undefined;
  riderLng: number | null | undefined;
  restaurantLat: number | null | undefined;
  restaurantLng: number | null | undefined;
  deliveryLat: number | null | undefined;
  deliveryLng: number | null | undefined;
  averageSpeedKmh?: number;
}): EtaCalculation {
  const {
    status,
    riderLat,
    riderLng,
    restaurantLat,
    restaurantLng,
    deliveryLat,
    deliveryLng,
    averageSpeedKmh = 25,
  } = params;

  if (status === 'DELIVERED') {
    return { distanceRemainingKm: 0, etaSeconds: 0 };
  }
  if (status === 'CANCELLED') {
    return { distanceRemainingKm: null, etaSeconds: null };
  }
  if (
    riderLat == null ||
    riderLng == null ||
    !Number.isFinite(riderLat) ||
    !Number.isFinite(riderLng) ||
    deliveryLat == null ||
    deliveryLng == null ||
    !Number.isFinite(deliveryLat) ||
    !Number.isFinite(deliveryLng)
  ) {
    return { distanceRemainingKm: null, etaSeconds: null };
  }

  const speedKmh = Math.max(5, averageSpeedKmh);
  let totalKm = 0;

  if (status === 'PICKED_UP') {
    totalKm = haversineKm(riderLat, riderLng, deliveryLat, deliveryLng);
  } else {
    if (
      restaurantLat == null ||
      restaurantLng == null ||
      !Number.isFinite(restaurantLat) ||
      !Number.isFinite(restaurantLng)
    ) {
      return { distanceRemainingKm: null, etaSeconds: null };
    }
    const toRestaurant = haversineKm(riderLat, riderLng, restaurantLat, restaurantLng);
    const toCustomer = haversineKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng);
    totalKm = toRestaurant + toCustomer;
  }

  const etaSeconds = Math.max(30, Math.round((totalKm / speedKmh) * 3600));
  return {
    distanceRemainingKm: Number(totalKm.toFixed(2)),
    etaSeconds,
  };
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface OrderSummary {
  id: string;
  status: OrderStatus;
  total: number;
  paymentStatus: PaymentStatus;
  customerId: string;
  restaurantId: string;
  restaurantName?: string;
  restaurantAddress?: string | null;
  restaurantLat?: number | null;
  restaurantLng?: number | null;
  deliveryLat: number;
  deliveryLng: number;
  deliveryAddress: string;
  placedAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  items?: Array<{
    id: string;
    menuItemId: string | null;
    name: string;
    quantity: number;
    unitPrice: number;
  }>;
  assignment?: {
    id: string;
    riderId: string;
    riderName?: string;
    assignedAt: string;
    releasedAt: string | null;
    distanceToPickupKm: number | null;
  } | null;
}

export interface TrackingEventPayload {
  order_id: string;
  status: OrderStatus;
  payment_status?: PaymentStatus | string | null;
  restaurant_name?: string | null;
  restaurant_address?: string | null;
  restaurant_lat?: number | null;
  restaurant_lng?: number | null;
  delivery_address?: string | null;
  delivery_lat?: number | null;
  delivery_lng?: number | null;
  rider_id: string | null;
  rider_name?: string | null;
  rider_online?: boolean | null;
  last_seen_at?: string | null;
  lat: number | null;
  lng: number | null;
  eta_seconds: number | null;
  distance_remaining_km: number | null;
  updated_at: string;
}

export function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);
}

export function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return 'Unavailable';
  if (seconds <= 0) return 'Arrived';
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return `${hrs}h ${rem}m`;
}
