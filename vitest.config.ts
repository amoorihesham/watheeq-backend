import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Tests read TEST_DATABASE_URL from .env; worker processes inherit it from here.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    // Unit and integration tests sit beside their file in src/; tests spanning features live in test/.
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/support/global-setup.ts'],
  },
});
