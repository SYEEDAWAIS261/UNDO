import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const envFile = path.join(ROOT_DIR, '.env');
if (process.env.NODE_ENV !== 'test' && existsSync(envFile)) process.loadEnvFile(envFile);

/** A URL nodemailer can send through. Checked without ever repeating the value, which holds a password. */
function isSmtpUrl(value) {
  try {
    const url = new URL(value);
    return ['smtp:', 'smtps:'].includes(url.protocol) && Boolean(url.hostname);
  } catch { return false; }
}

function splitKeys(list) {
  return (list || '').split(',').map((k) => k.trim()).filter(Boolean);
}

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
  /** Keys used before ENCRYPTION_KEY, comma-separated. Only read, never used for new secrets. */
  ENCRYPTION_PREVIOUS_KEYS: z.string().optional(),
  ACCESS_TOKEN_MINUTES: int(15),
  REFRESH_TOKEN_DAYS: int(30),
  SMTP_URL: z.string().optional(),
  /** True: this installation sends no email on purpose (a recovery-drill copy, a test stack). Wins over SMTP_URL. */
  EMAIL_DISABLED: bool(false),
  EMAIL_FROM: z.string().default('UNDO <no-reply@localhost>'),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  WORKER_INLINE: bool(true),
  /** A test or staging installation: load tests accept only targets that say so. Changes nothing else. */
  TEST_INSTALLATION: bool(false),
  ALLOW_PRIVATE_WEBHOOKS: bool(false),
  RATE_LIMIT_AUTH_PER_15_MIN: int(30),
  RATE_LIMIT_USER_PER_MIN: int(600),
  RATE_LIMIT_KEY_PER_MIN: int(1200),
  /** Two-factor codes tried per person in 15 minutes, over all sign-ins and setups. */
  RATE_LIMIT_TWO_FACTOR_PER_15_MIN: int(10),
  /** How long a fresh authenticator code (step-up) lets a session approve restores where a project asks for it. */
  STEP_UP_MINUTES: z.coerce.number().int().min(1).max(30).default(5),
  /** mongo: counters shared by every API process. memory: per process, development and tests only (refused in production). */
  RATE_LIMIT_STORE: z.enum(['mongo', 'memory']).default('mongo'),
  RATE_LIMIT_STORE_TIMEOUT_MS: int(1500),
  // The MongoDB connection pool of each process, and how long a request may wait for a free connection.
  MONGODB_MAX_POOL_SIZE: int(100),
  MONGODB_WAIT_QUEUE_TIMEOUT_MS: int(5000),
  MAX_EVENT_BYTES: int(256 * 1024),
  /** API requests one process works on at once. Past it, new ones are refused with 503 and Retry-After. */
  MAX_INFLIGHT_REQUESTS: int(256),
  ARCHIVE_DIR: z.string().optional(),
}).superRefine((e, ctx) => {
  const fail = (field, message) => ctx.addIssue({ code: 'custom', path: [field], message });
  const previous = splitKeys(e.ENCRYPTION_PREVIOUS_KEYS);
  // The messages never repeat a key.
  if (previous.some((k) => !/^[0-9a-f]{64}$/i.test(k))) fail('ENCRYPTION_PREVIOUS_KEYS', 'each key must be 64 hex characters, separated by commas');
  else if (new Set(previous.map((k) => k.toLowerCase())).size !== previous.length) fail('ENCRYPTION_PREVIOUS_KEYS', 'lists the same key twice');
  else if (previous.some((k) => k.toLowerCase() === e.ENCRYPTION_KEY?.toLowerCase())) fail('ENCRYPTION_PREVIOUS_KEYS', 'must not contain the current ENCRYPTION_KEY');
  if (e.NODE_ENV !== 'production') return;
  // Otherwise a customer could point a webhook at your own internal services.
  if (e.ALLOW_PRIVATE_WEBHOOKS) fail('ALLOW_PRIVATE_WEBHOOKS', 'must not be true in production');
  // Without email, password resets, address checks and restore approvals silently reach nobody.
  // The messages name the setting only: an SMTP URL usually carries a password.
  if (!e.EMAIL_DISABLED) {
    if (!e.SMTP_URL) fail('SMTP_URL', 'must be set in production (smtp:// or smtps://), so password resets and restore approvals reach people. An installation that must send no email, such as a recovery-drill copy, sets EMAIL_DISABLED=true instead');
    else if (!isSmtpUrl(e.SMTP_URL)) fail('SMTP_URL', 'must be an smtp:// or smtps:// URL with a host');
  }
  // Counts per process let every instance allow the full limit, and a restart forgets them.
  if (e.RATE_LIMIT_STORE === 'memory') fail('RATE_LIMIT_STORE', 'must be mongo in production: memory counts each process separately');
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
  emailConfigured: Boolean(e.SMTP_URL) && !e.EMAIL_DISABLED,
  /** The development outbox shows unsent emails. It can never be reached in production. */
  devOutbox: e.NODE_ENV !== 'production' && !(Boolean(e.SMTP_URL) && !e.EMAIL_DISABLED),
  encryptionKeys: Object.freeze({ current: e.ENCRYPTION_KEY, previous: Object.freeze(splitKeys(e.ENCRYPTION_PREVIOUS_KEYS)) }),
});
