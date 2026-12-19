import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const envFile = path.join(ROOT_DIR, '.env');
if (process.env.NODE_ENV !== 'test' && existsSync(envFile)) process.loadEnvFile(envFile);

const bool = (fallback) => z.enum(['true', 'false']).default(String(fallback)).transform((v) => v === 'true');
const int = (fallback) => z.coerce.number().int().positive().default(fallback);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(4000),
  MONGODB_URI: z.string().min(1),
  APP_URL: z.url().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().optional(),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters. Run "npm run setup"'),
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters (32 bytes). Run "npm run setup"'),
  ACCESS_TOKEN_MINUTES: int(15),
  REFRESH_TOKEN_DAYS: int(30),
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().default('UNDO <no-reply@localhost>'),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  WORKER_INLINE: bool(true),
  ALLOW_PRIVATE_WEBHOOKS: bool(false),
  RATE_LIMIT_AUTH_PER_15_MIN: int(30),
  RATE_LIMIT_USER_PER_MIN: int(600),
  RATE_LIMIT_KEY_PER_MIN: int(1200),
  MAX_EVENT_BYTES: int(256 * 1024),
  ARCHIVE_DIR: z.string().optional(),
}).superRefine((e, ctx) => {
  if (e.NODE_ENV !== 'production') return;
  const fail = (field, message) => ctx.addIssue({ code: 'custom', path: [field], message });
  // Otherwise a customer could point a webhook at your own internal services.
  if (e.ALLOW_PRIVATE_WEBHOOKS) fail('ALLOW_PRIVATE_WEBHOOKS', 'must not be true in production');
  // Session cookies are marked Secure, so nobody could stay signed in. Browsers exempt localhost.
  const { protocol, hostname } = new URL(e.APP_URL);
  if (protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hostname)) fail('APP_URL', 'must use https in production');
});

// Docker Compose passes unset variables as empty strings. Treat them as absent.
const parsed = schema.safeParse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')));
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
}

const e = parsed.data;
export const env = Object.freeze({
  ...e,
  isProduction: e.NODE_ENV === 'production',
  isTest: e.NODE_ENV === 'test',
  corsOrigins: (e.CORS_ORIGINS || e.APP_URL).split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  emailConfigured: Boolean(e.SMTP_URL),
  /** The development outbox shows unsent emails. It can never be reached in production. */
  devOutbox: e.NODE_ENV !== 'production' && !e.SMTP_URL,
});
