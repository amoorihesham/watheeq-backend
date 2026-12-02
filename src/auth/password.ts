import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * scrypt settings from the OWASP password storage guide: N = 2^17, r = 8, p = 1.
 * scrypt is slow and memory-hard on purpose, so each guess at a stolen hash costs an attacker
 * about 128 MiB and a quarter of a second. The same cost lands on us: one hash takes about
 * 230 ms here, and Node runs at most four at once on its thread pool, so up to 512 MiB at a peak.
 * The settings are stored inside each hash, so raising them later only affects new hashes.
 * N is the one setting that varies: callers pass it as log2 of N from `config.PASSWORD_LOG2_N`,
 * always 17 (`PRODUCTION_PASSWORD_LOG2_N`) in production, and lower only in development and test
 * runs, where every hash would otherwise cost 230 ms.
 */
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;

function derive(
  password: string,
  salt: Buffer,
  length: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, length, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/**
 * Hashes a password for storage as `scrypt$<log2 N>$<r>$<p>$<salt>$<key>`, salt and key in
 * base64url. A random salt per password means two people with the same password get different
 * hashes, so one cracked hash reveals nobody else's.
 */
export async function hashPassword(password: string, log2N: number): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, KEY_LENGTH, {
    N: 2 ** log2N,
    r: R,
    p: P,
    maxmem: memoryFor(log2N, R),
  });
  return ['scrypt', log2N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/** One dummy per cost, made on first use; a failed attempt is forgotten so the next one retries. */
const dummies = new Map<number, Promise<string>>();

/** The hash `verifyNothing` checks against at this cost. */
export function dummyHash(log2N: number): Promise<string> {
  let dummy = dummies.get(log2N);
  if (!dummy) {
    dummy = hashPassword('dummy', log2N).catch((error) => {
      dummies.delete(log2N);
      throw error;
    });
    dummies.set(log2N, dummy);
  }
  return dummy;
}

/**
 * Checks a password against a dummy hash, so a login for a missing account takes as long as one
 * for a real account. `log2N` must be the cost real hashes are made at (`config.PASSWORD_LOG2_N`),
 * or the difference in time tells a caller which emails hold accounts.
 */
export async function verifyNothing(log2N: number): Promise<false> {
  await verifyPassword('dummy', await dummyHash(log2N));
  return false;
}
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const { salt, log2N, r, p, key } = parseStoredHash(stored);
  const derived = await derive(plain, salt, key.length, {
    N: 2 ** log2N,
    r,
    p,
    maxmem: memoryFor(log2N, r),
  });
  return timingSafeEqual(key, derived);
}

type ParsedHash = { log2N: number; r: number; p: number; salt: Buffer; key: Buffer };

function parseStoredHash(hash: string): ParsedHash {
  const parts = hash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    throw new Error('Invalid hash format');
  }
  const [, log2N, r, p, salt, key] = parts;

  return {
    log2N: wholeNumber(log2N),
    r: wholeNumber(r),
    p: wholeNumber(p),
    salt: base64url(salt),
    key: base64url(key),
  };
}

function wholeNumber(text: string | undefined): number {
  if (text === undefined || !/^[1-9]\d{0,2}$/.test(text)) {
    throw new Error('Stored password hash has a bad setting');
  }
  return Number(text);
}

function base64url(text: string | undefined): Buffer {
  const bytes = Buffer.from(text ?? '', 'base64url');
  if (bytes.length === 0) throw new Error('Stored password hash has an empty salt or key');
  return bytes;
}

/** scrypt needs 128 * N * r bytes; double it for headroom. Node refuses above 32 MiB by default. */
function memoryFor(log2N: number, r: number): number {
  return 2 * 128 * 2 ** log2N * r;
}
