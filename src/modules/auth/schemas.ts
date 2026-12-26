import { z } from 'zod';

const finiteLat = z.number().finite().min(-90).max(90);
const finiteLng = z.number().finite().min(-180).max(180);

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(6),
  name: z.string().trim().min(1).max(200),
  role: z.enum(['customer', 'restaurant', 'rider']),
  restaurant_name: z.string().trim().min(1).max(200).optional(),
  lat: finiteLat.optional(),
  lng: finiteLng.optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
