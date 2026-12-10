import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./tests/setup/no-external-fetch.ts'], testTimeout: 30000, hookTimeout: 60000, pool: 'forks' } });
