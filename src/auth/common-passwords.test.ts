import { describe, expect, it } from 'vitest';
import { isCommonPassword } from './common-passwords.ts';

describe('isCommonPassword', () => {
  it.each(['qwerty123456', '1qaz2wsx3edc', 'qwertyqwerty'])('refuses %s', (password) => {
    expect(isCommonPassword(password)).toBe(true);
  });

  it('ignores case', () => {
    expect(isCommonPassword('QWERTY123456')).toBe(true);
  });

  it('accepts a password that is not on the list, such as the contract example', () => {
    expect(isCommonPassword('correct-horse-battery')).toBe(false);
  });

  it('never matches the empty line at the end of the file', () => {
    expect(isCommonPassword('')).toBe(false);
  });
});
