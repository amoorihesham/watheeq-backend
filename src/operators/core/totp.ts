// Pure (ADR 0011): the HMAC and the random bytes come from platform/crypto and are passed in.
// Authenticator codes per RFC 6238 (HMAC-SHA1, 30-second steps); the secret is base32 per RFC 4648.
const STEP_SECONDS = 30;
const DIGITS = 6;
/** HMAC-SHA1 of `message` under `key`. */
export type HmacSha1 = (key: Buffer, message: Buffer) => Buffer;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Steps accepted on either side of the current one, for clock drift on phones. */
const DRIFT_STEPS = 1;

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Our secrets are 20 bytes, which is 32 base32 characters with no padding. */
const SECRET_TEXT_LENGTH = 32;

export function base32Decode(text: string): Buffer {
  if (text.length !== SECRET_TEXT_LENGTH) throw new Error('A secret is 32 base32 characters');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Not a base32 string');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret from 20 random bytes (from `randomSecretBytes`), base32 encoded. */
export function newSecret(randomBytes: Buffer): string {
  if (randomBytes.length !== 20) throw new Error('A secret needs 20 random bytes');
  return base32Encode(randomBytes);
}

/** Compares two strings without stopping at the first difference. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The `otpauth://` link an authenticator app reads from a QR code. */
export function otpauthUri(secret: string, email: string, issuer = 'Watheeq'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString().replaceAll('+', '%20')}`;
}

export function stepAt(now: Date): number {
  return Math.floor(now.getTime() / 1000 / STEP_SECONDS);
}

/** The code for one step. `digits` is 6 in the product; the RFC vectors use 8. */
export function codeAt(hmac: HmacSha1, secret: string, step: number, digits = DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = hmac(base32Decode(secret), counter);
  const offset = (hash[hash.length - 1] as number) & 0x0f;
  const binary = hash.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Checks a typed code against the current step and one step either side, refusing any step at or
 * before `lastStep` (the last step this operator used). Returns the matched step, to be stored as
 * the new `totp_last_step`, or null.
 */
export function checkCode(input: {
  hmac: HmacSha1;
  secret: string;
  code: string;
  now: Date;
  lastStep: number | null;
  digits?: number;
}): number | null {
  const { hmac, secret, code, now, lastStep, digits = DIGITS } = input;
  if (code.length !== digits) return null;
  const current = stepAt(now);
  let matched: number | null = null;
  // Every candidate is compared, so timing does not show which step matched.
  for (let step = current - DRIFT_STEPS; step <= current + DRIFT_STEPS; step++) {
    const same = sameText(code, codeAt(hmac, secret, step, digits));
    if (same && (lastStep === null || step > lastStep) && matched === null) matched = step;
  }
  return matched;
}
