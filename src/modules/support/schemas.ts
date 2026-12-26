import { z } from 'zod';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export const askSupportSchema = z
  .object({
    order_id: z.string().uuid().optional(),
    question: z.string().trim().min(1).max(2000),
  })
  .superRefine((data, ctx) => {
    if (!data.order_id && !UUID_RE.test(data.question)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['order_id'],
        message: 'Provide order_id or include an order UUID in the question',
      });
    }
  });

export function extractOrderIdFromQuestion(question: string): string | null {
  const match = question.match(UUID_RE);
  return match ? match[0] : null;
}

export type AskSupportInput = z.infer<typeof askSupportSchema>;
