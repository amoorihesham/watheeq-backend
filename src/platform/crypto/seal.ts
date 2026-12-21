import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Stored form: `v1:` then base64 of iv (12 bytes) + ciphertext + GCM tag (16 bytes).
// The version prefix lets a later key rotation tell which key sealed a value.
const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function checkKey(key: Buffer): void {
  if (key.length !== 32) throw new Error('The sealing key must be 32 bytes');
}

/** Encrypts a secret with AES-256-GCM under `key`, with a fresh random IV each call. */
export function seal(plain: string, key: Buffer): string {
  checkKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${VERSION}:${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64')}`;
}

/** Decrypts a value made by `seal`; throws on a wrong key, a changed byte, or an unknown format. */
export function open(sealed: string, key: Buffer): string {
  checkKey(key);
  const [version, encoded, ...extra] = sealed.split(':');
  if (version !== VERSION || encoded === undefined || extra.length > 0) {
    throw new Error('Unknown sealed value format');
  }
  const raw = Buffer.from(encoded, 'base64');
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('Sealed value is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
    decipher.final(),
  ]).toString('utf8');
}
