import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The rule from the database standards: lock a row that other tables reference with
 * `FOR NO KEY UPDATE`, not `FOR UPDATE`, unless the write changes its key. `FOR UPDATE` blocks the
 * `FOR KEY SHARE` lock every foreign key insert takes on the row it points at, so it deadlocked
 * three times in phase 7 and once more in phase 8. This test makes the rule a mechanism: every
 * `FOR UPDATE` in src/ (raw SQL, or Kysely's `.forUpdate()`) must be on the list below.
 *
 * To fix a failure: change the lock to `FOR NO KEY UPDATE` / `.forNoKeyUpdate()`. Add an entry only
 * when one of the three reasons really holds, and say which in `reason`.
 */

type Allowed = {
  file: string;
  /** Text that must appear in the hit's function: from its `export` line down to the lock. */
  fragment: string;
  reason: string;
};

const ALLOWED: Allowed[] = [
  {
    file: 'src/attachments/queries.ts',
    fragment: 'export async function lockStaleUpload',
    reason: 'SKIP LOCKED clean-up of a stale upload (codebase.md section 7)',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function recentResendsOf',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function recentLoginFailures',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function deleteOldLoginFailures',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function deleteLoginFailuresOfEmail(',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/operators/queries.ts',
    fragment: 'export async function deleteOperatorLoginFailuresOfEmail',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/operators/queries.ts',
    fragment: 'export async function recentOperatorLoginFailures',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/operators/queries.ts',
    fragment: 'export async function deleteDeadOperatorSessions',
    reason: 'SKIP LOCKED clean-up of dead sessions',
  },
  {
    file: 'src/operators/queries.ts',
    fragment: 'export async function deleteOldOperatorLoginFailures',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function deleteResendsOfEmail',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: "deleteFrom('sessions')",
    reason: 'SKIP LOCKED clean-up of expired sessions',
  },
  {
    file: 'src/requests/queries.ts',
    fragment: 'export async function recentLookupsOf',
    reason: 'SKIP LOCKED clean-up of rate-limit rows',
  },
  {
    file: 'src/requests/queries.ts',
    fragment: 'export async function allocateReference',
    reason: 'request_counters is referenced by no foreign key',
  },
  {
    file: 'src/organization/queries.ts',
    fragment: 'export async function findEmailDomainForUpdate',
    reason: 'email_domains is referenced by no foreign key',
  },
  {
    file: 'src/organization/queries.ts',
    fragment: 'export async function findSlaPolicyForUpdate',
    reason: 'sla_policies is referenced by no foreign key',
  },
  {
    file: 'src/users/queries.ts',
    fragment: 'export async function lockTenantAdminGrants',
    reason: 'role_grants is referenced by no foreign key',
  },
  {
    file: 'src/users/queries.ts',
    fragment: 'export async function lockGcGrants',
    reason: 'role_grants is referenced by no foreign key',
  },
  {
    file: 'src/requests/visibility.ts',
    fragment: 'export function findVisibleRequestForDelete',
    reason: 'the write removes the row, which changes its key',
  },
  {
    file: 'src/legal-team/queries.ts',
    fragment: 'export function lockSectionForDelete',
    reason: 'the write removes the row, which changes its key',
  },
  {
    file: 'src/auth/queries.ts',
    fragment: 'export async function lockInvitedUser',
    reason: 'the write moves users.email, a unique column, which changes the row key',
  },
];

const ROOT = join(import.meta.dirname, '..');

/** Raw SQL (`FOR UPDATE`, any spacing or case) and the Kysely call; `FOR NO KEY UPDATE` is neither. */
const LOCK = /\bFOR\s+UPDATE\b|\.forUpdate\s*\(/i;

type Hit = { file: string; line: number; context: string };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Blanks comments, keeping line numbers, so prose that names `FOR UPDATE` is not a hit. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

function hitsIn(path: string): Hit[] {
  const lines = withoutComments(readFileSync(path, 'utf8')).split('\n');
  const file = relative(ROOT, path).split('\\').join('/');
  const hits: Hit[] = [];
  lines.forEach((text, index) => {
    if (!LOCK.test(text)) return;
    let start = index;
    while (start > 0 && !/^export\s/.test(lines[start] ?? '')) start--;
    hits.push({ file, line: index + 1, context: lines.slice(start, index + 1).join('\n') });
  });
  return hits;
}

const allHits = sourceFiles(join(ROOT, 'src')).flatMap(hitsIn);
const covers = (entry: Allowed, hit: Hit) =>
  entry.file === hit.file && hit.context.includes(entry.fragment);

describe('row lock strength', () => {
  it('has no FOR UPDATE outside the allowlist', () => {
    const loose = allHits.filter((hit) => !ALLOWED.some((entry) => covers(entry, hit)));
    expect(
      loose.map(
        (hit) =>
          `${hit.file}:${hit.line} locks with FOR UPDATE. Rule: lock a row other tables reference with ` +
          'FOR NO KEY UPDATE (.forNoKeyUpdate()), unless the write changes its key. If it is a ' +
          'SKIP LOCKED clean-up, or the table has no foreign key pointing at it, add an entry with a ' +
          'reason to ALLOWED in test/lock-strength.test.ts.',
      ),
    ).toEqual([]);
  });

  it('has no allowlist entry that matches nothing', () => {
    const stale = ALLOWED.filter((entry) => !allHits.some((hit) => covers(entry, hit)));
    expect(
      stale.map(
        (entry) =>
          `${entry.file}: allowlist entry "${entry.fragment}" (${entry.reason}) matches no FOR UPDATE any more. ` +
          'Remove it from ALLOWED in test/lock-strength.test.ts.',
      ),
    ).toEqual([]);
  });
});
