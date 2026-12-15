import { defineConfig } from 'vitest/config';

// Guards: one runaway test must not take the machine down. Each test file runs in its own child process
// with a 2 GB heap cap, a test that hangs fails after 60 s, and at most 4 files run at once.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    maxWorkers: 4,
    execArgv: ['--max-old-space-size=2048'],
  },
});
