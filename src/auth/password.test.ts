import { describe, expect, it } from 'vitest';
import { hashPassword } from './password.ts';

describe('hashPassword', () => {
  it('stores the scrypt settings, a salt, and a key, never the password', async () => {
    const stored = await hashPassword('correct-horse-battery');

    expect(stored).toMatch(/^scrypt\$17\$8\$1\$[\w-]{22}\$[\w-]{43}$/);
    expect(stored).not.toContain('correct-horse-battery');
  });

  it('salts each hash, so the same password never gives the same hash twice', async () => {
    const [first, second] = await Promise.all([
      hashPassword('correct-horse-battery'),
      hashPassword('correct-horse-battery'),
    ]);

    expect(first).not.toBe(second);
  });
});
