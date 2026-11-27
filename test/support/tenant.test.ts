import { describe, expect, it } from 'vitest';
import { verifyPassword } from '../../src/auth/password.ts';
import { TEST_PASSWORD, testPasswordHashOf } from './tenant.ts';

describe('testPasswordHashOf', () => {
  it('hashes TEST_PASSWORD at a cheap scrypt cost, so a login in a test costs about a millisecond', async () => {
    // At the production cost (2^17) each login takes about 230 ms locally and 370 ms in CI, and a
    // test that logs in a dozen times crossed vitest's 5 s timeout in CI.
    const stored = await testPasswordHashOf();

    expect(stored).toMatch(/^scrypt\$10\$8\$1\$[\w-]{22}\$[\w-]{43}$/);
    expect(await verifyPassword(TEST_PASSWORD, stored)).toBe(true);
    expect(await verifyPassword('wrong password', stored)).toBe(false);
  });
});
