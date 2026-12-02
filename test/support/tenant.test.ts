import { describe, expect, it } from 'vitest';
import { verifyPassword } from '../../src/auth/password.ts';
import { testDeps } from './deps.ts';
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

  it("is the cost testDeps hashes at, so a login as a missing email costs what a test user's does", async () => {
    // Before, the commands hashed at 2^17 whatever the run: five logins as a missing email took
    // 1.2 s on a quiet machine and over 5 s beside the frontend's suite (bugfix, 2026-12-02).
    const [, storedCost] = (await testPasswordHashOf()).split('$');

    expect(testDeps().config.PASSWORD_LOG2_N).toBe(Number(storedCost));
  });
});
