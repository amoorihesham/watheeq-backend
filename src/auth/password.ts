import { randomBytes, type ScryptOptions, scrypt } from 'node:crypto';

/**
 * scrypt settings from the OWASP password storage guide: N = 2^17, r = 8, p = 1.
 * scrypt is slow and memory-hard on purpose, so each guess at a stolen hash costs an attacker
 * about 128 MiB and a quarter of a second. The same cost lands on us: one hash takes about
 * 230 ms here, and Node runs at most four at once on its thread pool, so up to 512 MiB at a peak.
 * The settings are stored inside each hash, so raising them later only affects new hashes.
 */
const LOG2_N = 17;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
// Node refuses above 32 MiB by default; scrypt needs 128 * N * r bytes, plus headroom.
const MAX_MEMORY = 2 * 128 * 2 ** LOG2_N * R;

function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/**
 * Hashes a password for storage as `scrypt$<log2 N>$<r>$<p>$<salt>$<key>`, salt and key in
 * base64url. A random salt per password means two people with the same password get different
 * hashes, so one cracked hash reveals nobody else's.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, { N: 2 ** LOG2_N, r: R, p: P, maxmem: MAX_MEMORY });
  return ['scrypt', LOG2_N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}
