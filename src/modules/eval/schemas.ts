import { z } from 'zod';

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(200).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(100).default(0),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export type EvalActorsInput = z.infer<typeof evalActorsSchema>;
