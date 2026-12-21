import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The operator record has one writer (FR-O0.3). Only `insertOperatorEvent` in
 * src/operators/queries.ts may insert into `operator_events`, and only `recordOperatorEvent`
 * (src/operators/commands/record-operator-event.ts) may call it. A command that records an action
 * calls `recordOperatorEvent`; it never writes the table itself.
 */

const ROOT = join(import.meta.dirname, '..');
const QUERY_FILE = 'src/operators/queries.ts';
const WRITER_FILE = 'src/operators/commands/record-operator-event.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

const files = sourceFiles(join(ROOT, 'src')).map((path) => ({
  path: relative(ROOT, path),
  text: readFileSync(path, 'utf8'),
}));

const TABLE_NAME = /(?<![A-Za-z_])operator_events(?![A-Za-z_])/;
/**
 * The files that may name the table: the one query, the generated schema, and the erasure ledger,
 * which classifies the table's columns and runs no SQL. Anything else naming it could be writing it.
 */
const MAY_NAME_TABLE = [
  QUERY_FILE,
  'src/platform/db/schema.ts',
  'src/users/core/erasure-columns.ts',
];

describe('the operator record has one writer', () => {
  it('names operator_events only in the one query, the schema, and the erasure ledger', () => {
    const named = files.filter((f) => TABLE_NAME.test(f.text)).map((f) => f.path);
    expect(named.toSorted()).toEqual(MAY_NAME_TABLE.toSorted());
  });

  it('inserts into it only in the one query', () => {
    const inserts = files
      .filter((f) =>
        /insertInto\(\s*['"`]operator_events['"`]|insert\s+into\s+"?operator_events/i.test(f.text),
      )
      .map((f) => f.path);
    expect(inserts).toEqual([QUERY_FILE]);
  });

  it('calls that query only from recordOperatorEvent', () => {
    const callers = files
      .filter((f) => f.text.includes('insertOperatorEvent'))
      .map((f) => f.path)
      .sort();
    expect(callers).toEqual([WRITER_FILE, QUERY_FILE].sort());
  });
});
