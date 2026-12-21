import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  checkCode,
  codeAt,
  type HmacSha1,
  newSecret,
  otpauthUri,
} from './totp.ts';

// RFC 6238 Appendix B, SHA-1, 8 digits, key "12345678901234567890".
const rfcSecret = base32Encode(Buffer.from('12345678901234567890'));
const hmac: HmacSha1 = (key, message) => createHmac('sha1', key).update(message).digest();
const at = (seconds: number) => new Date(seconds * 1000);

describe('codeAt', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ])('matches the RFC 6238 vector at %i', (seconds, code) => {
    expect(codeAt(hmac, rfcSecret, Math.floor(seconds / 30), 8)).toBe(code);
  });
});

describe('base32', () => {
  it('round-trips and matches the RFC 4648 example', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode(rfcSecret).toString()).toBe('12345678901234567890');
    const secret = newSecret(randomBytes(20));
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(secret))).toBe(secret);
  });

  it('refuses the empty string and any length other than 32 characters', () => {
    expect(() => base32Decode('')).toThrow();
    expect(() => base32Decode('MZXW6YTBOI')).toThrow();
    expect(() => base32Decode(`${rfcSecret}A`)).toThrow();
    expect(() => base32Decode(rfcSecret.slice(1))).toThrow();
  });

  it('refuses a secret of the wrong length', () => {
    expect(() => newSecret(Buffer.alloc(10))).toThrow();
  });
});

describe('checkCode', () => {
  const now = at(1111111111);
  const step = Math.floor(1111111111 / 30);
  const code = (offset: number) => codeAt(hmac, rfcSecret, step + offset, 8);

  it('returns the matched step for the current step', () => {
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(0), now, lastStep: null, digits: 8 }),
    ).toBe(step);
  });

  it('accepts drift of one step either side', () => {
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(-1), now, lastStep: null, digits: 8 }),
    ).toBe(step - 1);
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(1), now, lastStep: null, digits: 8 }),
    ).toBe(step + 1);
  });

  it('refuses drift of two steps', () => {
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(-2), now, lastStep: null, digits: 8 }),
    ).toBeNull();
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(2), now, lastStep: null, digits: 8 }),
    ).toBeNull();
  });

  it('refuses a step at or before the last used one', () => {
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(0), now, lastStep: step, digits: 8 }),
    ).toBeNull();
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(-1), now, lastStep: step, digits: 8 }),
    ).toBeNull();
    expect(
      checkCode({ hmac, secret: rfcSecret, code: code(1), now, lastStep: step, digits: 8 }),
    ).toBe(step + 1);
  });

  it('refuses a wrong or malformed code', () => {
    expect(
      checkCode({ hmac, secret: rfcSecret, code: '00000000', now, lastStep: null, digits: 8 }),
    ).toBeNull();
    expect(
      checkCode({ hmac, secret: rfcSecret, code: '123', now, lastStep: null, digits: 8 }),
    ).toBeNull();
    expect(
      checkCode({ hmac, secret: rfcSecret, code: 'abcdefgh', now, lastStep: null, digits: 8 }),
    ).toBeNull();
  });

  it('uses 6 digits by default', () => {
    const six = codeAt(hmac, rfcSecret, step);
    expect(six).toHaveLength(6);
    expect(checkCode({ hmac, secret: rfcSecret, code: six, now, lastStep: null })).toBe(step);
  });
});

describe('otpauthUri', () => {
  it('names the issuer, encodes the email, and carries the secret', () => {
    expect(otpauthUri('ABC234', 'reem+ops@example.com')).toBe(
      'otpauth://totp/Watheeq:reem%2Bops%40example.com?secret=ABC234&issuer=Watheeq&algorithm=SHA1&digits=6&period=30',
    );
  });
});
