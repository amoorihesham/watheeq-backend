import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Tests read TEST_DATABASE_URL from .env; worker processes inherit it from here.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globalSetup: ['src/test/global-setup.ts'],
  },
});
