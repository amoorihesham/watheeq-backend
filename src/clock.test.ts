import { describe, expect, it } from 'vitest';
import { nowFromEnv, systemNow } from './clock.ts';

describe('nowFromEnv', () => {
  it('uses the system clock when WATHEEQ_NOW is unset', () => {
    expect(nowFromEnv({})).toBe(systemNow);
  });

  it('pins time to WATHEEQ_NOW outside production', () => {
    const now = nowFromEnv({ NODE_ENV: 'development', WATHEEQ_NOW: '2026-11-08T10:00:00+03:00' });
    expect(now().toISOString()).toBe('2026-11-08T07:00:00.000Z');
  });

  it('returns a fresh Date each call so callers cannot move the pinned clock', () => {
    const now = nowFromEnv({ WATHEEQ_NOW: '2026-11-08T07:00:00Z' });
    now().setFullYear(2000);
    expect(now().toISOString()).toBe('2026-11-08T07:00:00.000Z');
  });

  it('refuses to start in production when WATHEEQ_NOW is set', () => {
    expect(() =>
      nowFromEnv({ NODE_ENV: 'production', WATHEEQ_NOW: '2026-11-08T07:00:00Z' }),
    ).toThrow(/must not be set when NODE_ENV=production/);
  });

  it.each(['tomorrow', '2026-11-08', '2026-11-08T10:00:00', '2026-13-08T10:00:00Z'])(
    'refuses %s, which is not an ISO instant with an offset',
    (pin) => {
      expect(() => nowFromEnv({ WATHEEQ_NOW: pin })).toThrow(/ISO 8601 instant/);
    },
  );
});
