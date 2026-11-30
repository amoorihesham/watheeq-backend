import { createHash, randomBytes } from 'node:crypto';

/** How long an email verification link works (contract: `/auth/verify-email`). */
export const VERIFICATION_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The stored form of a token; only this reaches the database (see migration 0003). */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** A new single-use token: 32 random bytes, too many to guess, as URL-safe text for the link. */
export function newToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

/** How long an invitation link works (contract: `/auth/accept-invite`, 7 days). */
export const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
