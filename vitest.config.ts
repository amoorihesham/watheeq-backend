import { existsSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// Tests read TEST_DATABASE_URL from .env; worker processes inherit it from here.
if (existsSync('.env')) process.loadEnvFile('.env');

// `core` folders hold pure rules (codebase.md section 1), both the shared `src/core/` and each
// feature's own `core/`, so their tests need no database, Mailpit, or S3.
const CORE_TESTS = 'src/**/core/**/*.test.ts';

export default defineConfig({
  test: {
    reporters: ['tree'],
    projects: [
      {
        test: {
          name: 'unit',
          include: [CORE_TESTS],
        },
      },
      {
        test: {
          name: 'integration',
          // Unit and integration tests sit beside their file in src/; tests spanning features live in test/.
          include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, CORE_TESTS],
          // Builds the migrated template database, so only this project needs the stack up.
          globalSetup: ['test/support/global-setup.ts'],
        },
      },
    ],
  },
});
