import { z } from 'zod';

export const coordinatesSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(2).max(120),
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).default('CUSTOMER'),
  phone: z.string().trim().max(32).optional(),
  address: z.string().trim().max(255).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  restaurantName: z.string().trim().min(2).max(120).optional(),
  cuisine: z.string().trim().max(80).optional(),
  vehicleType: z.string().trim().max(60).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(255),
});

export const verifyResetCodeSchema = z.object({
  email: z.string().trim().email().max(255),
  code: z.string().trim().regex(/^\d{6}$/, 'Verification code must be 6 digits'),
});

export const resetPasswordSchema = z.object({
  email: z.string().trim().email().max(255),
  code: z.string().trim().regex(/^\d{6}$/, 'Verification code must be 6 digits'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

export const orderItemInputSchema = z.object({
  menu_item_id: z.string().min(1).optional(),
  menuItemId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  quantity: z.number().int().min(1).max(50).default(1),
  unit_price: z.number().finite().nonnegative().max(100000).optional(),
  unitPrice: z.number().finite().nonnegative().max(100000).optional(),
  price: z.number().finite().nonnegative().max(100000).optional(),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).optional(),
  restaurantId: z.string().min(1).optional(),
  items: z.array(orderItemInputSchema).min(1).max(50).optional(),
  total: z.number().finite().positive().max(1000000).optional(),
  delivery_lat: z.number().finite().min(-90).max(90).optional(),
  delivery_lng: z.number().finite().min(-180).max(180).optional(),
  deliveryLat: z.number().finite().min(-90).max(90).optional(),
  deliveryLng: z.number().finite().min(-180).max(180).optional(),
  delivery_location: coordinatesSchema.optional(),
  delivery_address: z.string().trim().max(255).optional(),
  deliveryAddress: z.string().trim().max(255).optional(),
  notes: z.string().trim().max(500).optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().max(300).optional(),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  is_online: z.boolean().optional(),
  isOnline: z.boolean().optional(),
});

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1).max(128),
  type: z.enum(['payment.succeeded', 'payment.failed', 'payment.refunded']),
  data: z.object({
    order_id: z.string().trim().min(1).max(128),
    amount: z.number().finite().nonnegative(),
    currency: z.string().trim().min(3).max(8).optional(),
    provider_ref: z.string().trim().max(128).optional(),
  }),
});

export const supportAskSchema = z.object({
  order_id: z.string().trim().min(1).max(128),
  question: z.string().trim().min(2).max(1000),
});

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(100),
  customers: z.number().int().min(0).max(500),
  near: coordinatesSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
