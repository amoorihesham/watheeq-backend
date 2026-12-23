import { join, relative } from 'node:path';
import type {
  CallExpression,
  Identifier,
  Node,
  PropertyAccessExpression,
  VariableDeclaration,
} from 'typescript/unstable/ast';
import { SyntaxKind } from 'typescript/unstable/ast';
import { API, SymbolFlags } from 'typescript/unstable/sync';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The rules from codebase.md section 7: tenant row, then user rows, then requests.
 * A function that locks a request row and then, later in the same transaction, a user row can meet
 * another command that holds that user row and waits for the request: a circle (40P01). It broke
 * three times before this test. The same holds for a user row locked before a tenant row, which the
 * operator commands that take the tenant row (suspend, resume, rename, the invite fixes) rely on.
 *
 * How it reads the code (a static scan of the syntax tree, no database; it uses the compiler's
 * parser and symbol resolver from the `typescript` dev dependency, its "unstable" API):
 * 1. Every function in src/ that has a name (a `function` declaration, or a function or arrow bound
 *    to a `const`, at any depth) gets an ordered list of events, by source position: each row lock
 *    it takes itself (`.forUpdate()`, `.forNoKeyUpdate()`, `.forShare()`, `.forKeyShare()`, or raw
 *    `FOR ...` in a string), and each call to another function of src/, which stands for that
 *    function's own events, followed through every call. Calls are resolved by the compiler, so an
 *    import alias, a local closure, and any declaration form resolve to the right function.
 * 2. A lock is judged on its own: the table is the one its query chain selects from (else the one
 *    its function selects from): `users` makes a user lock, `requests` a request lock, any other
 *    table is not this rule's business. A lock with `SKIP LOCKED` never waits, so it cannot join a
 *    circle and is not counted.
 * 3. Each top-level function in a `commands/` folder (and the sweep) fails when a request lock comes
 *    before a user lock. Routes only chain commands, each in its own transaction, so they are not
 *    checked.
 *
 * What it cannot see: a lock taken through a callback or a function passed as a value, a call
 * through an object or class method, and a `skipLocked()` set on a builder in another statement.
 * The source order stands in for the run order, so a lock in a branch counts as taken.
 * A lock it cannot place (no table in its query chain or function, or both tables, such as one
 * built from another function's query) must be listed in `PLACED` with its table, and the test
 * fails until it is. A `PLACED` entry must still contain a lock, or the test fails.
 *
 * To fix a failure: take the user row first (codebase.md section 7). List an exception only when
 * the circle truly cannot form, and say why in `reason`.
 */

type Kind = 'user' | 'request' | 'tenant';

type Placed = {
  file: string;
  fn: string;
  table: 'users' | 'requests' | 'tenants' | 'other';
  reason: string;
};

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
  {
    file: 'src/requests/commands/reassign-request.ts',
    fn: 'reassignRequest',
    reason:
      'its local `judge` runs twice, before and after the request lock; the first pass already holds ' +
      'the new handler user row FOR SHARE (same transaction, same row), so the second pass takes no ' +
      'new wait on a user row after the request (codebase.md section 7)',
  },
];

const ROOT = join(import.meta.dirname, '..');

type Site = { at: number; kind: Kind | null; unplaced: boolean };
type Item =
  | { at: number; type: 'lock'; site: Site }
  | { at: number; type: 'call'; node: Node; target?: string };
type Fn = {
  key: string;
  file: string;
  name: string;
  topLevel: boolean;
  items: Item[];
  hasLock: boolean;
};

const LOCK_METHODS = new Set(['forUpdate', 'forNoKeyUpdate', 'forShare', 'forKeyShare']);
const TABLE_METHODS = new Set(['selectFrom', 'deleteFrom', 'updateTable']);
const RAW_LOCK = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|SHARE|KEY\s+SHARE)\b/i;
const RAW_SKIP = /\bSKIP\s+LOCKED\b/i;

const keyOf = (node: Node) => `${node.getSourceFile().fileName}:${node.pos}`;

function methodName(call: CallExpression): string | undefined {
  const callee = call.expression;
  return callee.kind === SyntaxKind.PropertyAccessExpression
    ? (callee as PropertyAccessExpression).name.getText()
    : undefined;
}

function stringArg(call: CallExpression): string | undefined {
  const first = call.arguments[0];
  return first?.kind === SyntaxKind.StringLiteral ? first.getText().slice(1, -1) : undefined;
}

/** The tables a query chain selects from, reading down the receivers of `call`. */
function chainTables(call: CallExpression): Set<string> {
  const tables = new Set<string>();
  let node: Node = call;
  for (;;) {
    if (node.kind === SyntaxKind.CallExpression) {
      const current = node as CallExpression;
      const name = methodName(current) ?? '';
      const table = TABLE_METHODS.has(name) ? stringArg(current) : undefined;
      if (table) tables.add(table);
      node = current.expression;
    } else if (
      node.kind === SyntaxKind.PropertyAccessExpression ||
      node.kind === SyntaxKind.AwaitExpression ||
      node.kind === SyntaxKind.ParenthesizedExpression ||
      node.kind === SyntaxKind.NonNullExpression
    ) {
      node = (node as PropertyAccessExpression).expression;
    } else return tables;
  }
}

/** True when `.skipLocked()` is chained right after the lock call. */
function skipsLocked(lock: CallExpression): boolean {
  let current: Node = lock;
  for (;;) {
    const access = current.parent;
    const call = access?.parent;
    if (
      access?.kind !== SyntaxKind.PropertyAccessExpression ||
      (access as PropertyAccessExpression).expression !== current ||
      call?.kind !== SyntaxKind.CallExpression ||
      (call as CallExpression).expression !== access
    )
      return false;
    if ((access as PropertyAccessExpression).name.getText() === 'skipLocked') return true;
    current = call;
  }
}

function unwrapParent(node: Node): Node {
  let parent = node.parent;
  while (
    parent.kind === SyntaxKind.ParenthesizedExpression ||
    parent.kind === SyntaxKind.AsExpression ||
    parent.kind === SyntaxKind.SatisfiesExpression ||
    parent.kind === SyntaxKind.NonNullExpression
  )
    parent = parent.parent;
  return parent;
}

const isFunctionNode = (node: Node) =>
  node.kind === SyntaxKind.FunctionDeclaration ||
  node.kind === SyntaxKind.FunctionExpression ||
  node.kind === SyntaxKind.ArrowFunction;

/** The name and declaration node of a function that has a name to be called by, else undefined. */
function declarationOf(node: Node): { name: string; decl: Node } | undefined {
  if (node.kind === SyntaxKind.FunctionDeclaration) {
    const name = (node as { name?: Identifier }).name;
    return name ? { name: name.text, decl: node } : undefined;
  }
  if (node.kind !== SyntaxKind.FunctionExpression && node.kind !== SyntaxKind.ArrowFunction)
    return undefined;
  const parent = unwrapParent(node);
  if (parent.kind !== SyntaxKind.VariableDeclaration) return undefined;
  const name = (parent as VariableDeclaration).name;
  return name.kind === SyntaxKind.Identifier
    ? { name: (name as Identifier).text, decl: parent }
    : undefined;
}

const KIND_OF_TABLE: Record<string, Kind> = {
  users: 'user',
  requests: 'request',
  tenants: 'tenant',
};

function tableKind(tables: Set<string>): { kind: Kind | null; unplaced: boolean } {
  const kinds = new Set([...tables].flatMap((table) => KIND_OF_TABLE[table] ?? []));
  if (tables.size === 0 || kinds.size > 1) return { kind: null, unplaced: true };
  return { kind: [...kinds][0] ?? null, unplaced: false };
}

type RawSite = { at: number; skip: boolean; tables: Set<string> | null };

/** Reads one function body: its locks (not those of nested named functions) and its calls. */
function readBody(fnNode: Node, placed: Placed | undefined) {
  const raw: RawSite[] = [];
  const calls: Item[] = [];
  const fnTables = new Set<string>();
  const visit = (node: Node) => {
    if (node !== fnNode && isFunctionNode(node) && declarationOf(node)) return;
    if (node.kind === SyntaxKind.CallExpression) {
      const call = node as CallExpression;
      const method = methodName(call);
      if (method && LOCK_METHODS.has(method)) {
        raw.push({ at: call.end, skip: skipsLocked(call), tables: chainTables(call) });
      } else {
        if (method && TABLE_METHODS.has(method)) {
          const table = stringArg(call);
          if (table) fnTables.add(table);
        }
        const callee = call.expression;
        const target =
          callee.kind === SyntaxKind.PropertyAccessExpression
            ? (callee as PropertyAccessExpression).name
            : callee;
        calls.push({ at: call.end, type: 'call', node: target });
      }
    } else if (
      node.kind === SyntaxKind.StringLiteral ||
      node.kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
      node.kind === SyntaxKind.TemplateExpression
    ) {
      const text = node.getText();
      for (const match of text.matchAll(/\bFROM\s+(\w+)/g)) fnTables.add(match[1] ?? '');
      if (RAW_LOCK.test(text)) {
        const tables = new Set<string>();
        for (const match of text.matchAll(/\bFROM\s+(\w+)/g)) tables.add(match[1] ?? '');
        raw.push({ at: node.end, skip: RAW_SKIP.test(text), tables });
      }
    }
    node.forEachChild(visit);
  };
  fnNode.forEachChild(visit);
  const sites: Item[] = raw.map((entry) => {
    const own = entry.tables && entry.tables.size > 0 ? entry.tables : fnTables;
    const judged = placed
      ? {
          kind: KIND_OF_TABLE[placed.table] ?? null,
          unplaced: false,
        }
      : tableKind(own);
    return {
      at: entry.at,
      type: 'lock' as const,
      site: entry.skip
        ? { at: entry.at, kind: null, unplaced: false }
        : { at: entry.at, ...judged },
    };
  });
  return { items: [...sites, ...calls].sort((x, y) => x.at - y.at), hasLock: raw.length > 0 };
}

const api = new API({ cwd: ROOT });
afterAll(() => api.close());
const snapshot = api.updateSnapshot({ openProjects: [join(ROOT, 'tsconfig.json')] });
const project = snapshot.getProjects()[0];
if (!project) throw new Error('lock-order: tsconfig.json opened no project');
const srcRoot = `${join(ROOT, 'src')}/`;
const sourcePaths = project.program
  .getSourceFileNames()
  .filter((name) => name.startsWith(srcRoot) && !name.endsWith('.test.ts'));

const functions: Fn[] = [];
for (const path of sourcePaths) {
  const sourceFile = project.program.getSourceFile(path);
  if (!sourceFile) continue;
  const file = relative(ROOT, path).split('\\').join('/');
  const walk = (node: Node) => {
    const declared = declarationOf(node);
    if (declared) {
      const entry = PLACED.find((item) => item.file === file && item.fn === declared.name);
      const { items, hasLock } = readBody(node, entry);
      functions.push({
        key: keyOf(declared.decl),
        file,
        name: declared.name,
        topLevel:
          declared.decl.kind === SyntaxKind.FunctionDeclaration
            ? declared.decl.parent.kind === SyntaxKind.SourceFile
            : declared.decl.parent.parent.parent.kind === SyntaxKind.SourceFile,
        items,
        hasLock,
      });
    }
    node.forEachChild(walk);
  };
  walk(sourceFile);
}

/** Resolves every call to the function it names, through import aliases. */
const byKey = new Map(functions.map((fn) => [fn.key, fn]));
const calls = functions.flatMap((fn) =>
  fn.items.filter((item): item is Item & { type: 'call' } => item.type === 'call'),
);
const symbols =
  calls.length > 0 ? project.checker.getSymbolAtLocation(calls.map((c) => c.node)) : [];
calls.forEach((call, index) => {
  let symbol = symbols[index];
  if (symbol && symbol.flags & SymbolFlags.Alias) symbol = project.checker.getAliasedSymbol(symbol);
  for (const handle of symbol?.declarations ?? []) {
    const declaration = handle.resolve(project);
    const key = declaration ? keyOf(declaration) : undefined;
    if (key && byKey.has(key)) {
      call.target = key;
      return;
    }
  }
});

type Event = { kind: Kind; via: string };

/** The locks `fn` takes, in source order, through every call it makes; `seen` stops a cycle. */
function eventsOf(fn: Fn, seen: Set<string>): Event[] {
  if (seen.has(fn.key)) return [];
  seen.add(fn.key);
  const events: Event[] = [];
  for (const item of fn.items) {
    if (item.type === 'lock') {
      if (item.site.kind) events.push({ kind: item.site.kind, via: fn.name });
      continue;
    }
    const target = item.target ? byKey.get(item.target) : undefined;
    if (!target) continue;
    for (const event of eventsOf(target, seen))
      events.push({ ...event, via: `${target.name} -> ${event.via}` });
  }
  seen.delete(fn.key);
  return events;
}

type Violation = { file: string; fn: string; first: string; later: string; rule: Rule };

/** `before` is locked first: a function that locks `after` and then `before` breaks the order. */
type Rule = { before: Kind; after: Kind };
const RULES: Rule[] = [
  { before: 'user', after: 'request' },
  { before: 'tenant', after: 'user' },
];

function violationsOf(fn: Fn): Violation[] {
  const events = eventsOf(fn, new Set());
  return RULES.flatMap((rule) => {
    const firstAfter = events.findIndex((event) => event.kind === rule.after);
    if (firstAfter === -1) return [];
    const later = events.slice(firstAfter).find((event) => event.kind === rule.before);
    const first = events[firstAfter];
    return later && first
      ? [{ file: fn.file, fn: fn.name, first: first.via, later: later.via, rule }]
      : [];
  });
}

/** Where transactions begin: the commands and the sweep. Routes and `buildApp` only chain them. */
const isCommand = (fn: Fn) => fn.topLevel && /\/commands\/|^src\/sweep\//.test(fn.file);

const commands = functions.filter(isCommand);
const violations = commands.flatMap(violationsOf);
const excepted = (v: Violation) =>
  EXCEPTIONS.some((entry) => entry.file === v.file && entry.fn === v.fn);

describe('lock order: tenants before users before requests', () => {
  it('reads the source it is meant to check', () => {
    expect(sourcePaths.length).toBeGreaterThan(50);
    expect(commands.length).toBeGreaterThan(20);
    expect(calls.filter((call) => call.target).length).toBeGreaterThan(100);
    expect(
      functions.filter((fn) => fn.items.some((i) => i.type === 'lock')).length,
    ).toBeGreaterThan(10);
    const lockingTenant = commands
      .filter((fn) => eventsOf(fn, new Set()).some((event) => event.kind === 'tenant'))
      .map((fn) => fn.name);
    expect(lockingTenant).toEqual(
      expect.arrayContaining([
        'suspendTenant',
        'resumeTenant',
        'renameTenant',
        'resendTenantAdminInvite',
        'changeTenantAdminInvite',
        'setTenantContacts',
        'setTenantEndDate',
        'cancelTenantEnd',
      ]),
    );
  });

  it('places every locking query on users, requests, tenants, or none', () => {
    expect(
      functions
        .filter((fn) => fn.items.some((item) => item.type === 'lock' && item.site.unplaced))
        .map(
          (fn) =>
            `${fn.file}: ${fn.name} takes a row lock but its query does not name one of users, requests, tenants alone. ` +
            'Add it to PLACED in test/lock-order.test.ts with the table it locks.',
        ),
    ).toEqual([]);
  });

  it('has no function that locks a request before a user row, or a user row before a tenant row', () => {
    expect(
      violations
        .filter((v) => !excepted(v))
        .map(
          (v) =>
            `${v.file}: ${v.fn} locks a ${v.rule.after} (${v.first}) before a ${v.rule.before} row (${v.later}). ` +
            `Take the ${v.rule.before} row first (codebase.md section 7).`,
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
      (entry) =>
        !functions.some((fn) => fn.file === entry.file && fn.name === entry.fn && fn.hasLock),
    ).map(
      (entry) =>
        `${entry.file}: placement of ${entry.fn} matches no function with a lock. Remove it.`,
    );
    expect([...staleExceptions, ...stalePlacements]).toEqual([]);
  });
});
