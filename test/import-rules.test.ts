import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The import rules of ADR 0011 that need a resolved path, which Biome's pattern rules cannot see:
 * - `core` (src/core and every feature's core/) imports only other core files;
 * - `platform` imports only platform and core, never a feature or an entry point;
 * - a feature's `queries.ts` is imported only inside that feature, and its `routes.ts` only by
 *   `src/app.ts`, which registers them;
 * - production code never imports from test/.
 * "core imports no package" is Biome's half, in biome.json. Test files are exempt: a test may
 * reach into whatever it checks.
 */

const ROOT = join(import.meta.dirname, '..');
const ENTRY_FOLDERS = new Set(['sweep', 'scripts']);

type Place =
  | { kind: 'core' }
  | { kind: 'platform' }
  | { kind: 'entry'; path: string }
  | { kind: 'feature'; feature: string; file: string }
  | { kind: 'outside' };

/** Where a repo-relative path sits in the layering of codebase.md section 3. */
function placeOf(path: string): Place {
  const parts = path.split('/');
  if (parts[0] !== 'src') return { kind: 'outside' };
  const top = parts[1] ?? '';
  if (parts.length === 2 || ENTRY_FOLDERS.has(top)) return { kind: 'entry', path };
  if (top === 'core') return { kind: 'core' };
  if (top === 'platform') return { kind: 'platform' };
  if (parts[2] === 'core') return { kind: 'core' };
  return { kind: 'feature', feature: top, file: parts.slice(2).join('/') };
}

/** Why importing `to` from `from` breaks a rule, or null when it is allowed. */
function violation(from: string, to: string): string | null {
  const source = placeOf(from);
  const target = placeOf(to);
  if (target.kind === 'outside') return 'production code imports from outside src/';
  if (source.kind === 'core' && target.kind !== 'core') {
    return 'core imports only core';
  }
  if (source.kind === 'platform' && target.kind !== 'platform' && target.kind !== 'core') {
    return 'platform imports only platform and core';
  }
  if (target.kind === 'feature') {
    const sameFeature = source.kind === 'feature' && source.feature === target.feature;
    if (target.file === 'queries.ts' && !sameFeature) {
      return `${target.feature}/queries.ts is private to ${target.feature}`;
    }
    if (target.file === 'routes.ts' && from !== 'src/app.ts') {
      return `${target.feature}/routes.ts is registered only by src/app.ts`;
    }
  }
  return null;
}

// `from '…'`, side-effect `import '…'`, and dynamic `import('…')`.
const SPECIFIER = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g;

/** The repo-relative paths a source file imports; packages are skipped, Biome checks those. */
function relativeImports(from: string, source: string): string[] {
  return [...source.matchAll(SPECIFIER)]
    .map((match) => match[1] ?? match[2] ?? '')
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => posix.normalize(posix.join(posix.dirname(from), specifier)));
}

function productionFiles(dir = 'src'): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return productionFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

describe('the import rules themselves', () => {
  it.each([
    ['src/core/refusal.ts', 'src/core/permissions.ts', null],
    ['src/requests/core/stages.ts', 'src/core/refusal.ts', null],
    ['src/requests/core/stages.ts', 'src/auth/core/password.ts', null],
    ['src/core/refusal.ts', 'src/platform/http/problem.ts', 'core imports only core'],
    ['src/requests/core/stages.ts', 'src/requests/visibility.ts', 'core imports only core'],
    ['src/platform/http/problem.ts', 'src/core/refusal.ts', null],
    [
      'src/platform/http/x.ts',
      'src/auth/session-hook.ts',
      'platform imports only platform and core',
    ],
    ['src/platform/db/db.ts', 'src/app.ts', 'platform imports only platform and core'],
    ['src/requests/commands/accept-request.ts', 'src/requests/queries.ts', null],
    [
      'src/requests/commands/accept-request.ts',
      'src/auth/queries.ts',
      'auth/queries.ts is private to auth',
    ],
    ['src/sweep/sweep.ts', 'src/requests/queries.ts', 'requests/queries.ts is private to requests'],
    ['src/requests/request-detail.ts', 'src/legal-team/commands/x.ts', null],
    ['src/app.ts', 'src/requests/routes.ts', null],
    [
      'src/server.ts',
      'src/requests/routes.ts',
      'requests/routes.ts is registered only by src/app.ts',
    ],
    ['src/server.ts', 'test/support/database.ts', 'production code imports from outside src/'],
  ])('%s importing %s: %s', (from, to, expected) => {
    expect(violation(from, to)).toBe(expected);
  });

  it('reads static, side-effect, and dynamic relative imports, and skips packages', () => {
    const source = [
      "import { a } from '../core/refusal.ts';",
      "import type { B } from './b.ts';",
      "export { c } from '../../platform/c.ts';",
      "import './side-effect.ts';",
      "const d = await import('../d.ts');",
      "import Fastify from 'fastify';",
    ].join('\n');

    expect(relativeImports('src/auth/commands/login.ts', source)).toEqual([
      'src/auth/core/refusal.ts',
      'src/auth/commands/b.ts',
      'src/platform/c.ts',
      'src/auth/commands/side-effect.ts',
      'src/auth/d.ts',
    ]);
  });
});

describe('the codebase', () => {
  it('breaks no import rule', () => {
    const files = productionFiles();
    expect(files).toContain('src/app.ts');

    const broken = files.flatMap((from) =>
      relativeImports(from, readFileSync(join(ROOT, from), 'utf8')).flatMap((to) => {
        const why = violation(from, to);
        return why ? [`${from} -> ${to}: ${why}`] : [];
      }),
    );

    expect(broken).toEqual([]);
  });
});
