import type { Request, Response } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { incrementMetric } from '../../redis/metrics';
import { paymentWebhookSchema } from './schemas';
import { processPaymentWebhook } from './service';
import { verifyWebhookSignature } from './signature';

export async function paymentWebhookHandler(req: Request, res: Response): Promise<void> {
  // req.body is the untouched raw Buffer from express.raw({ type: '*/*' }).
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

  try {
    verifyWebhookSignature({
      headerValue: req.header('X-Signature'),
      rawBody,
      secret: env.PAYMENT_WEBHOOK_SECRET,
      maxSkewSec: env.WEBHOOK_MAX_SKEW_SEC,
    });
  } catch (err) {
    incrementMetric('webhooks_rejected');
    throw err;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
  }

  const parsedPayload = paymentWebhookSchema.safeParse(parsedJson);
  if (!parsedPayload.success) {
    const issues = parsedPayload.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid payment webhook payload', issues);
  }

  const result = await processPaymentWebhook(rawBody, parsedPayload.data);
  res.status(200).json(result);
}
