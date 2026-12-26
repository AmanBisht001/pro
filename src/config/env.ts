import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1, 'PAYMENT_WEBHOOK_SECRET is required'),
  WEBHOOK_MAX_SKEW_SEC: z.coerce.number().int().positive().default(300),
  ENABLE_EVAL_HOOKS: z.enum(['true', 'false']).default('false'),
  AI_PROVIDER: z.enum(['gemini', 'none']).default('none'),
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.6-flash'),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  OFFER_TTL_SEC: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SEC: z.coerce.number().int().positive().default(60),
  BATCH_MAX_DETOUR_METERS: z.coerce.number().int().positive().default(1500),
  URBAN_SPEED_KMH: z.coerce.number().positive().default(25),
  LOG_LEVEL: z.string().min(1).default('info'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
    .join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsed.data;
export type Env = typeof env;
