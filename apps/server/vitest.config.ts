import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Dummy values so modules that call getEnv() at import time (logger) load under test.
    // Real secrets stay in .env; nothing here is used to connect anywhere.
    env: {
      NODE_ENV: 'test',
      MONGO_URI: 'mongodb://127.0.0.1:27017/pookie-test',
      REDIS_URL: 'redis://127.0.0.1:6379',
      JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-0123456789',
      CORS_ORIGINS: 'http://localhost:8081',
    },
  },
});
