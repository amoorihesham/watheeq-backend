import { describe, expect, it } from 'vitest';
import { secondsUntilFree } from './attempt-window.ts';

const HOUR = 60 * 60 * 1000;
const at = new Date('2026-11-26T10:00:00.000Z');
const ago = (ms: number) => new Date(at.getTime() - ms);

describe('secondsUntilFree', () => {
  it('lets a call through while the window holds fewer than the limit', () => {
    expect(secondsUntilFree([], 3, HOUR, at)).toBeNull();
    expect(secondsUntilFree([ago(10_000), ago(5_000)], 3, HOUR, at)).toBeNull();
  });

  it('waits until the oldest call leaves the window once the limit is reached', () => {
    const recent = [ago(HOUR - 90_000), ago(60_000), ago(1_000)];

    expect(secondsUntilFree(recent, 3, HOUR, at)).toBe(90);
  });

  it('rounds a part second up, so a retry at the given time fits', () => {
    expect(secondsUntilFree([ago(HOUR - 1_500)], 1, HOUR, at)).toBe(2);
  });

  it('never answers 0, which would invite a retry that is refused again', () => {
    expect(secondsUntilFree([ago(HOUR - 1)], 1, HOUR, at)).toBe(1);
  });

  it('with more calls than the limit, waits for the one whose leaving makes room', () => {
    const recent = [ago(HOUR - 10_000), ago(HOUR - 20_000), ago(1_000)];

    expect(secondsUntilFree(recent, 2, HOUR, at)).toBe(20);
  });
});
