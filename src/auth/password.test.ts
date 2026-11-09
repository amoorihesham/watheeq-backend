import { randomBytes, scryptSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, verifyNothing, verifyPassword } from './password.ts';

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

describe('verifyPassword', () => {
  let stored: string;
  beforeAll(async () => {
    stored = await hashPassword('correct-horse-battery');
  });

  it('returns false for an incorrect password', async () => {
    const result = await verifyPassword('wrong-password', stored);
    expect(result).toBe(false);
  });

  it('returns true for a correct password', async () => {
    const result = await verifyPassword('correct-horse-battery', stored);
    expect(result).toBe(true);
  });

  it.each([
    ['not the format', 'invalid-hash'],
    ['five parts', 'scrypt$17$8$1$abc'],
    ['an empty setting', 'scrypt$$8$1$c2FsdA$a2V5'],
    ['an empty salt', 'scrypt$10$8$1$$a2V5'],
    ['an empty key', 'scrypt$10$8$1$c2FsdA$'],
  ])('throws for a stored hash with %s', async (_, stored) => {
    await expect(verifyPassword('any-password', stored)).rejects.toThrow();
  });
  it('verifies a hash made with other settings, using the settings stored in it', async () => {
    const salt = randomBytes(16);
    const key = scryptSync('correct-horse-battery', salt, 32, { N: 2 ** 10, r: 8, p: 1 });
    const stored = ['scrypt', 10, 8, 1, salt.toString('base64url'), key.toString('base64url')].join(
      '$',
    );

    expect(await verifyPassword('correct-horse-battery', stored)).toBe(true);
  });
});

describe('verifyNothing', () => {
  it('returns false for a dummy password', async () => {
    const result = await verifyNothing();
    expect(result).toBe(false);
  });
});
