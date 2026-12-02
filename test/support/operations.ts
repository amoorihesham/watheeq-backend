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
