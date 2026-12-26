import { z } from 'zod';

const finiteLat = z.number().finite().min(-90).max(90);
const finiteLng = z.number().finite().min(-180).max(180);

export const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  qty: z.number().int().positive(),
  unit_price: z.number().int().min(0),
});

export const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(orderItemSchema).optional(),
    total: z.number().int().min(0).optional(),
    dropoff_lat: finiteLat.optional(),
    dropoff_lng: finiteLng.optional(),
    dropoff: z
      .object({
        lat: finiteLat,
        lng: finiteLng,
      })
      .optional(),
    prep_time_sec: z.number().int().positive().optional(),
  })
  .transform((data) => {
    const dropoff_lat = data.dropoff_lat ?? data.dropoff?.lat;
    const dropoff_lng = data.dropoff_lng ?? data.dropoff?.lng;
    return {
      restaurant_id: data.restaurant_id,
      items: data.items,
      total: data.total,
      dropoff_lat,
      dropoff_lng,
      prep_time_sec: data.prep_time_sec,
    };
  })
  .superRefine((data, ctx) => {
    const hasLat = data.dropoff_lat !== undefined;
    const hasLng = data.dropoff_lng !== undefined;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasLat ? 'dropoff_lng' : 'dropoff_lat'],
        message: 'Both dropoff_lat and dropoff_lng must be provided together',
      });
    }

    const hasItems = Array.isArray(data.items) && data.items.length > 0;
    const hasTotal = data.total !== undefined;

    if (!hasItems && !hasTotal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['total'],
        message: 'Either items (non-empty) or total must be provided',
      });
      return;
    }

    if (hasItems && data.items) {
      const computed = data.items.reduce((sum, item) => sum + item.qty * item.unit_price, 0);
      if (!Number.isSafeInteger(computed) || computed < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items'],
          message: 'Computed order total exceeds safe integer range',
        });
        return;
      }
      if (hasTotal && data.total !== computed) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['total'],
          message: `Provided total (${data.total}) does not match items total (${computed})`,
        });
      }
    }

    if (hasTotal && data.total !== undefined && !Number.isSafeInteger(data.total)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['total'],
        message: 'Order total exceeds safe integer range',
      });
    }
  });

export const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().max(500).optional(),
});

export type OrderItem = z.infer<typeof orderItemSchema>;
export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
