import { describe, expect, it } from 'vitest';
import { hmacSha1, randomSecretBytes } from './hmac.ts';

describe('hmacSha1', () => {
  it('matches the RFC 2202 test case 2', () => {
    expect(
      hmacSha1(Buffer.from('Jefe'), Buffer.from('what do ya want for nothing?')).toString('hex'),
    ).toBe('effcdf6ae5eb2fa2d27416d5f184df9c259a7c79');
  });
});

describe('randomSecretBytes', () => {
  it('returns 20 different bytes each call', () => {
    expect(randomSecretBytes()).toHaveLength(20);
    expect(randomSecretBytes().equals(randomSecretBytes())).toBe(false);
  });
});
