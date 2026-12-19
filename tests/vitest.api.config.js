import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const MONGODB = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true';

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    include: ['tests/api/**/*.test.js'],
    environment: 'node',
    // Each file uses its own database, so files can run side by side.
    maxWorkers: 2,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      TEST_MONGODB_URI: MONGODB,
      MONGODB_URI: MONGODB,
      JWT_SECRET: 'test-secret-that-is-long-enough-for-validation',
      ENCRYPTION_KEY: '11'.repeat(32),
      APP_URL: 'http://localhost:5173',
      ALLOW_PRIVATE_WEBHOOKS: 'true',
      RATE_LIMIT_AUTH_PER_15_MIN: '100000',
      RATE_LIMIT_USER_PER_MIN: '100000',
      RATE_LIMIT_KEY_PER_MIN: '100000',
    },
  },
});
