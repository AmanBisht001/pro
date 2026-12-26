import { z } from 'zod';

export const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const updateLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().optional(),
  speed: z.number().finite().min(0).optional(),
});

export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
