import { createHmac, randomBytes } from 'node:crypto';

/** HMAC-SHA1, the hash RFC 6238 authenticator codes use; passed into `operators/core/totp.ts`. */
export function hmacSha1(key: Buffer, message: Buffer): Buffer {
  return createHmac('sha1', key).update(message).digest();
}

/** 20 random bytes for a new authenticator secret. */
export function randomSecretBytes(): Buffer {
  return randomBytes(20);
}
