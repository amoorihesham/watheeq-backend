import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Node version is set in one place: `engines.node` in package.json (ADR 0010).
 * CI reads it from there with `node-version-file`. A Dockerfile cannot read package.json, so its
 * `FROM` holds the major as a literal, and this test is what keeps the two in step.
 */

const ROOT = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** The one major an `engines.node` range of the form `>=N <N+1` allows, or null for any other form. */
function engineMajor(range: string): number | null {
  const match = /^>=(\d+) <(\d+)$/.exec(range.trim());
  if (!match) return null;
  const [low, high] = [Number(match[1]), Number(match[2])];
  return high === low + 1 ? low : null;
}

describe('Node version', () => {
  const engines: string = JSON.parse(read('package.json')).engines.node;

  it('package.json allows exactly one Node major, so CI cannot move to a new one by itself', () => {
    expect(engineMajor(engines), `engines.node is "${engines}"`).not.toBeNull();
  });

  it('the Dockerfile runs the same Node major as package.json', () => {
    const from = /^FROM node:(\d+)[^\s]*/m.exec(read('Dockerfile'));
    expect(from, 'Dockerfile has no `FROM node:<major>` line').not.toBeNull();
    expect(Number(from?.[1])).toBe(engineMajor(engines));
  });

  it('no CI workflow sets its own Node version', () => {
    const folder = '.github/workflows';
    const texts = readdirSync(join(ROOT, folder)).map((file) => ({
      file,
      text: read(join(folder, file)),
    }));
    // Proves the scan read real workflows: at least one sets Node up from package.json.
    expect(texts.some(({ text }) => /^\s*node-version-file: package\.json$/m.test(text))).toBe(
      true,
    );
    for (const { file, text } of texts) {
      expect(text, `${file} sets node-version; use node-version-file: package.json`).not.toMatch(
        /^\s*node-version:/m,
      );
    }
  });
});
