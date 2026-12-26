import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration suites share real Postgres 16 and Redis 7 (TRUNCATE + FLUSHDB).
    // Keep file-level isolation (default forks) and run one file at a time.
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
