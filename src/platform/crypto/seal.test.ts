import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { open, seal } from './seal.ts';

const key = randomBytes(32);

describe('seal and open', () => {
  it('round-trips a secret and stores a versioned value', () => {
    const sealed = seal('JBSWY3DPEHPK3PXP', key);

    expect(sealed).toMatch(/^v1:[A-Za-z0-9+/]+=*$/);
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(open(sealed, key)).toBe('JBSWY3DPEHPK3PXP');
  });

  it('uses a fresh IV each time', () => {
    expect(seal('same', key)).not.toBe(seal('same', key));
  });

  it('throws when opened with another key', () => {
    expect(() => open(seal('secret', key), randomBytes(32))).toThrow();
  });

  it('throws when any byte is changed', () => {
    const [prefix, encoded] = seal('secret', key).split(':') as [string, string];
    const raw = Buffer.from(encoded, 'base64');
    for (let i = 0; i < raw.length; i++) {
      const copy = Buffer.from(raw);
      copy[i] = (copy[i] as number) ^ 1;
      expect(() => open(`${prefix}:${copy.toString('base64')}`, key)).toThrow();
    }
  });

  it('throws on an unknown version, a short value, or a key of the wrong size', () => {
    expect(() => open(`v2:${seal('x', key).slice(3)}`, key)).toThrow();
    expect(() => open('v1:AAAA', key)).toThrow();
    expect(() => seal('x', randomBytes(16))).toThrow();
  });
});
