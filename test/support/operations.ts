import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { loadContract } from '../../src/platform/contract/contract.ts';

/**
 * Contract operations with no route yet: those marked `x-status: planned` in the contract, which
 * is where the frontend reads build status too. Building an operation means removing that line,
 * and `test/contract-coverage.test.ts` fails until that is done, because it checks this set
 * against the app's routes in both directions.
 * Everything not planned is "built", and must then have a route, a route test that validates its
 * response, and a cross-tenant case in `test/tenant-isolation.test.ts`.
 */
export const NOT_BUILT: ReadonlySet<string> = (() => {
  const contract = loadContract();
  return new Set(contract.operationIds.filter((id) => contract.operation(id).planned));
})();

/** Every contract operation that is not planned, in the contract's order. */
export function builtOperations(): string[] {
  return loadContract().operationIds.filter((id) => !NOT_BUILT.has(id));
}

/** A request's file is a request operation under a tag that says "no": the one such operation. */
export const REQUEST_OPERATIONS_UNDER_OTHER_TAGS: ReadonlySet<string> = new Set([
  'downloadAttachment',
]);

/** The tags of every operation, read from the contract file (the loaded contract keeps none). */
export const tagsOf: ReadonlyMap<string, string[]> = (() => {
  const doc = parse(readFileSync(new URL('../../contracts/openapi.yaml', import.meta.url), 'utf8'));
  const map = new Map<string, string[]>();
  for (const item of Object.values<Record<string, { operationId?: string; tags?: string[] }>>(
    doc.paths,
  ))
    for (const op of Object.values(item))
      if (op && typeof op === 'object' && op.operationId) map.set(op.operationId, op.tags ?? []);
  return map;
})();

/**
 * The built operations that read or change a request, given a verdict per tag (`true`: the tag's
 * operations touch requests), plus a request's file. Each test file keeps its own verdicts, since
 * they differ for a tag such as `notifications`. A tag with no verdict, or an operation with no
 * tag, throws, so a request operation under a new tag is never skipped silently.
 */
export function requestOperationsBy(touchesRequests: Readonly<Record<string, boolean>>): string[] {
  return builtOperations().filter((id) => {
    const tags = tagsOf.get(id) ?? [];
    if (tags.length === 0) throw new Error(`${id} has no tag: classify it`);
    for (const tag of tags)
      if (!(tag in touchesRequests))
        throw new Error(`${id} has the unclassified tag "${tag}": add it to TAG_TOUCHES_REQUESTS`);
    return tags.some((tag) => touchesRequests[tag]) || REQUEST_OPERATIONS_UNDER_OTHER_TAGS.has(id);
  });
}
