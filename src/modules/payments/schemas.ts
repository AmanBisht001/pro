import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z
      .union([z.number().int().safe().min(0), z.string().regex(/^\d+$/)])
      .transform((value) => BigInt(value)),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;
