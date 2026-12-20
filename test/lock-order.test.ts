import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The rule from codebase.md section 7: users before requests. A function that locks a request row
 * and then, later in the same transaction, a user row can meet another command that holds that
 * user row and waits for the request: a circle (40P01). It broke three times before this test.
 *
 * How it reads the code (a static scan of the text, no database):
 * 1. Every function in src/ (a column-0 `function` or `const x = (...)`) that contains a row lock
 *    (`.forUpdate()`, `.forNoKeyUpdate()`, `.forShare()`, `.forKeyShare()`, or raw `FOR ...`) is a
 *    query function. The table it locks is the one its body selects from: `users` makes a user
 *    lock, `requests` a request lock, any other table is not this rule's business. A lock with
 *    `SKIP LOCKED` never waits, so it cannot join a circle and is not counted.
 * 2. For each function in src/, its calls are read in text order. A call to a query function is one
 *    lock; a call to any other function in src/ stands for the locks that function takes, in its
 *    own text order, followed through every call it makes. Calls are matched by name, preferring
 *    the function in the same file, so the scan covers a command and every helper under it.
 * 3. Each function in a `commands/` folder (and the sweep) fails when a request lock comes before a
 *    user lock. Routes only chain commands, each in its own transaction, so they are not checked.
 *
 * What it cannot see: a lock taken through a callback, a function passed as a value, or a name two
 * files share; the text order stands in for the run order, so a lock in a branch counts as taken.
 * A locking query it cannot place (no table in its body, such as one built from another function's
 * query) must be listed in `PLACED` with its table, and the test fails until it is.
 *
 * To fix a failure: take the user row first (codebase.md section 7). List an exception only when
 * the circle truly cannot form, and say why in `reason`.
 */

type Kind = 'user' | 'request';

type Placed = { file: string; fn: string; table: 'users' | 'requests' | 'other'; reason: string };

/** Locking queries whose table is not named in their own body. */
const PLACED: Placed[] = [
  {
    file: 'src/requests/visibility.ts',
    fn: 'findVisibleRequestForUpdate',
    table: 'requests',
    reason: 'locks the rows of visibleRequests()',
  },
  {
    file: 'src/requests/visibility.ts',
    fn: 'findVisibleRequestForDelete',
    table: 'requests',
    reason: 'locks the rows of visibleRequests()',
  },
  {
    file: 'src/requests/queries.ts',
    fn: 'claimApprovalRequests',
    table: 'other',
    reason: 'SKIP LOCKED, never waits',
  },
  {
    file: 'src/legal-team/queries.ts',
    fn: 'lockSectionForUpdate',
    table: 'other',
    reason: 'locks a section row',
  },
  {
    file: 'src/legal-team/queries.ts',
    fn: 'lockSectionForDelete',
    table: 'other',
    reason: 'locks a section row',
  },
];

type Exception = { file: string; fn: string; reason: string };

const EXCEPTIONS: Exception[] = [
  {
    file: 'src/requests/commands/accept-request.ts',
    fn: 'acceptRequest',
    reason:
      'locks the request, then the handler user row FOR SHARE; it cannot circle, because every ' +
      'transaction holding a user row FOR NO KEY UPDATE waits only for requests in state open ' +
      '(or claims with SKIP LOCKED), and accept holds a request in waiting_triage (codebase.md section 7)',
  },
];

const ROOT = join(import.meta.dirname, '..');

type Fn = { file: string; name: string; body: string; lockTable: Set<string> | null };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Blanks comments and keeps the text of strings, so prose that names a function is not a call. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

const LOCK =
  /\.for(?:Update|NoKeyUpdate|Share|KeyShare)\s*\(|\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|SHARE|KEY\s+SHARE)\b/i;
const SKIP_LOCKED = /\.skipLocked\s*\(|\bSKIP\s+LOCKED\b/i;
const DECLARATION =
  /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/;

function tablesOf(body: string): Set<string> {
  const tables = new Set<string>();
  for (const match of body.matchAll(/(?:selectFrom|deleteFrom|updateTable)\(\s*'(\w+)'/g))
    tables.add(match[1] ?? '');
  for (const match of body.matchAll(/\bFROM\s+(\w+)/g)) tables.add(match[1] ?? '');
  return tables;
}

function functionsIn(path: string): Fn[] {
  const file = relative(ROOT, path).split('\\').join('/');
  const lines = withoutComments(readFileSync(path, 'utf8')).split('\n');
  const starts: { index: number; name: string }[] = [];
  lines.forEach((line, index) => {
    const match = DECLARATION.exec(line);
    const name = match?.[1] ?? match?.[2];
    if (name) starts.push({ index, name });
  });
  return starts.map((start, i) => {
    const end = starts[i + 1]?.index ?? lines.length;
    const body = lines.slice(start.index, end).join('\n');
    return {
      file,
      name: start.name,
      body,
      lockTable: LOCK.test(body) && !SKIP_LOCKED.test(body) ? tablesOf(body) : null,
    };
  });
}

const functions = sourceFiles(join(ROOT, 'src')).flatMap(functionsIn);
const byName = new Map<string, Fn[]>();
for (const fn of functions) byName.set(fn.name, [...(byName.get(fn.name) ?? []), fn]);

const placed = (fn: Fn) => PLACED.find((entry) => entry.file === fn.file && entry.fn === fn.name);

/** The kind of lock a query function takes, or null when it is not one (or not this rule's). */
function kindOf(fn: Fn): Kind | null {
  if (!LOCK.test(fn.body) || SKIP_LOCKED.test(fn.body)) return null;
  const entry = placed(fn);
  const tables = fn.lockTable ?? new Set<string>();
  const table =
    entry?.table ??
    (tables.has('users') && !tables.has('requests')
      ? 'users'
      : tables.has('requests') && !tables.has('users')
        ? 'requests'
        : 'other');
  return table === 'users' ? 'user' : table === 'requests' ? 'request' : null;
}

/** A locking function that names users or requests neither alone nor in `PLACED`. */
function unplaced(fn: Fn): boolean {
  if (!LOCK.test(fn.body) || SKIP_LOCKED.test(fn.body) || placed(fn)) return false;
  const tables = fn.lockTable ?? new Set<string>();
  if (tables.size === 0) return true;
  return tables.has('users') && tables.has('requests');
}

function resolve(from: Fn, name: string): Fn | undefined {
  const candidates = byName.get(name) ?? [];
  return candidates.find((fn) => fn.file === from.file) ?? candidates[0];
}

type Event = { kind: Kind; via: string };

/** The locks `fn` takes, in text order, through every call it makes; `seen` stops a cycle. */
function eventsOf(fn: Fn, seen: Set<Fn>): Event[] {
  const own = kindOf(fn);
  if (own) return [{ kind: own, via: fn.name }];
  if (seen.has(fn)) return [];
  seen.add(fn);
  const found: { at: number; events: Event[] }[] = [];
  for (const callee of new Set(
    [...fn.body.matchAll(/\b(\w+)\s*\(/g)].map((match) => match[1] ?? ''),
  )) {
    const target = callee === fn.name ? undefined : resolve(fn, callee);
    if (!target) continue;
    const events = eventsOf(target, seen);
    if (events.length === 0) continue;
    for (const call of fn.body.matchAll(new RegExp(`\\b${callee}\\s*\\(`, 'g')))
      found.push({
        at: call.index,
        events: events.map((e) => ({ ...e, via: `${callee} -> ${e.via}` })),
      });
  }
  seen.delete(fn);
  return found.sort((a, b) => a.at - b.at).flatMap((item) => item.events);
}

type Violation = { file: string; fn: string; request: string; user: string };

function violationOf(fn: Fn): Violation | null {
  if (kindOf(fn)) return null;
  const events = eventsOf(fn, new Set());
  const firstRequest = events.findIndex((event) => event.kind === 'request');
  if (firstRequest === -1) return null;
  const user = events.slice(firstRequest).find((event) => event.kind === 'user');
  const request = events[firstRequest];
  return user && request
    ? { file: fn.file, fn: fn.name, request: request.via, user: user.via }
    : null;
}

/** Where transactions begin: the commands and the sweep. Routes and `buildApp` only chain them. */
const isCommand = (fn: Fn) => /\/commands\/|^src\/sweep\//.test(fn.file);

const violations = functions.filter(isCommand).flatMap((fn) => violationOf(fn) ?? []);
const excepted = (v: Violation) =>
  EXCEPTIONS.some((entry) => entry.file === v.file && entry.fn === v.fn);

describe('lock order: users before requests', () => {
  it('places every locking query on users, requests, or neither', () => {
    expect(
      functions
        .filter(unplaced)
        .map(
          (fn) =>
            `${fn.file}: ${fn.name} takes a row lock but its body does not name users or requests alone. ` +
            'Add it to PLACED in test/lock-order.test.ts with the table it locks.',
        ),
    ).toEqual([]);
  });

  it('has no function that locks a request before a user row', () => {
    expect(
      violations
        .filter((v) => !excepted(v))
        .map(
          (v) =>
            `${v.file}: ${v.fn} locks a request (${v.request}) before a user row (${v.user}). ` +
            'Take the user row first (codebase.md section 7).',
        ),
    ).toEqual([]);
  });

  it('has no exception or placement that matches nothing', () => {
    const staleExceptions = EXCEPTIONS.filter(
      (entry) => !violations.some((v) => v.file === entry.file && v.fn === entry.fn),
    ).map(
      (entry) =>
        `${entry.file}: exception for ${entry.fn} matches no violation any more. Remove it.`,
    );
    const stalePlacements = PLACED.filter(
      (entry) => !functions.some((fn) => fn.file === entry.file && fn.name === entry.fn),
    ).map((entry) => `${entry.file}: placement of ${entry.fn} matches no function. Remove it.`);
    expect([...staleExceptions, ...stalePlacements]).toEqual([]);
  });
});
