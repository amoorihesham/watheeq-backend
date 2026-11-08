import { readFileSync } from 'node:fs';

/**
 * The bundled list (source and licence in common-passwords.md), read once when the module loads,
 * so a missing file stops the server at startup instead of at the first sign-up.
 * Entries are lowercase and 12 to 128 characters long, the only lengths the contract lets through.
 */
const COMMON = new Set(
  readFileSync(new URL('./common-passwords.txt', import.meta.url), 'utf8').split('\n'),
);
COMMON.delete('');

/** Whether a password is on the list, ignoring case: `Qwerty123456` is as weak as `qwerty123456`. */
export function isCommonPassword(password: string): boolean {
  return COMMON.has(password.toLowerCase());
}
