import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import {
  ACTION_POLICIES,
  REQUEST_ACTIONS,
  type RequestAction,
} from '../src/requests/core/policies.ts';
import { testDeps } from './support/deps.ts';
import { builtOperations, NOT_BUILT } from './support/operations.ts';

/**
 * The steps of "adding a new endpoint" (codebase.md section 9) that a test can hold us to,
 * so none of them depends on memory: every contract operation has a route unless it is marked
 * `x-status: planned`, every built one has a route test that validates its response against the
 * contract, and `allowedActions` can only offer actions whose endpoint is live.
 */
const contract = loadContract();
const built = builtOperations();
// No test here queries, so the database-less test deps are enough to assemble every route.
const deps = testDeps();
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(deps);
  await app.ready();
});
afterAll(() => app.close());

const hasRoute = (operationId: string) => {
  const { method, url } = contract.operation(operationId);
  return app.hasRoute({
    method,
    url: `/api${url}`,
    constraints: { apiHost: deps.config.API_HOST },
  });
};

const operator = loadContract('operator');
const hasOperatorRoute = (operationId: string) => {
  const { method, url } = operator.operation(operationId);
  return app.hasRoute({
    method,
    url: `/op${url}`,
    constraints: { apiHost: deps.config.OPERATOR_API_HOST },
  });
};

describe('operator routes', () => {
  it.each(operator.operationIds.filter((id) => !operator.operation(id).planned))(
    '%s has a route on the operator host at /op and its contract path',
    (operationId) => {
      expect(hasOperatorRoute(operationId)).toBe(true);
    },
  );

  // Fails the moment a route lands for a planned operation, so the mark comes off as we build.
  it.each(operator.operationIds.filter((id) => operator.operation(id).planned))(
    '%s, marked x-status: planned, has no route yet',
    (operationId) => {
      expect(hasOperatorRoute(operationId)).toBe(false);
    },
  );
});

describe('routes', () => {
  it('hasRoute tells the hosts apart: a tenant operation is not on the operator host', () => {
    const { method, url: path } = contract.operation(built[0] as string);
    const url = `/api${path}`;
    expect(app.hasRoute({ method, url, constraints: { apiHost: deps.config.API_HOST } })).toBe(
      true,
    );
    expect(
      app.hasRoute({ method, url, constraints: { apiHost: deps.config.OPERATOR_API_HOST } }),
    ).toBe(false);
  });

  it.each(built)('%s has a route at /api and its contract path', (operationId) => {
    expect(hasRoute(operationId)).toBe(true);
  });

  // Fails the moment a route lands for a planned operation, so the mark comes off as we build.
  it.each([...NOT_BUILT])('%s, marked x-status: planned, has no route yet', (operationId) => {
    expect(hasRoute(operationId)).toBe(false);
  });
});

/**
 * A browser asks permission (a CORS preflight) before any cross-origin call that is not a plain
 * GET or POST, and blocks the call when the method is missing from the answer. `hasRoute` cannot
 * see that, so every method the contract uses, planned operations included, is checked here.
 */
const contractMethods = [
  ...new Set(contract.operationIds.map((id) => contract.operation(id).method)),
];

describe('CORS', () => {
  it.each(contractMethods)('lets the frontend send %s', async (method) => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/requests',
      headers: { origin: deps.config.APP_BASE_URL, 'access-control-request-method': method },
    });

    expect(String(res.headers['access-control-allow-methods']).split(/,\s*/)).toContain(method);
  });
});

/**
 * Route tests live beside each feature's `routes.ts` or `operator-routes.ts` (codebase.md section 8). Read as text, not
 * run: test files run in separate workers, so no test can watch another file's calls. Only a
 * literal operation ID counts, because a variable one cannot be traced to an endpoint.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const validatedInRouteTests = new Set(
  globSync(['src/**/routes.test.ts', 'src/**/operator-routes.test.ts'], { cwd: ROOT }).flatMap(
    (file) =>
      [
        ...readFileSync(`${ROOT}${file}`, 'utf8').matchAll(/assertMatchesContract\(\s*'(\w+)'/g),
      ].map((match) => match[1]),
  ),
);

const operatorBuilt = operator.operationIds.filter((id) => !operator.operation(id).planned);

describe('route tests', () => {
  // Empty until an operator operation is built, then it bites.
  it.each(operatorBuilt)('%s has a route test that validates its response', (operationId) => {
    expect(validatedInRouteTests).toContain(operationId);
  });

  it.each(built)('%s has a route test that validates its response', (operationId) => {
    expect(validatedInRouteTests).toContain(operationId);
  });
});

/** The endpoint behind each action `allowedActions` can offer. The message kinds share one. */
const ACTION_OPERATIONS: Record<RequestAction, string> = {
  accept: 'acceptRequest',
  reject: 'rejectRequest',
  edit: 'editRequestInTriage',
  reassign: 'reassignRequest',
  move: 'moveRequestStage',
  approve: 'approveRequest',
  send_back: 'sendBackRequest',
  close: 'closeRequest',
  withdraw: 'withdrawRequest',
  court_wait: 'startCourtWait',
  court_resume: 'endCourtWait',
  change_requester: 'changeRequester',
  ask_question: 'postMessage',
  answer: 'postMessage',
  post_message: 'postMessage',
  post_internal_note: 'postMessage',
  delete: 'deleteRequest',
};

describe('the action map', () => {
  it('names a contract operation for every action', () => {
    for (const operationId of Object.values(ACTION_OPERATIONS)) {
      expect(contract.operationIds).toContain(operationId);
    }
  });

  // A listed action without a route is a button the server then refuses (phase 1 decisions).
  it.each(REQUEST_ACTIONS)('%s is offered only once its endpoint has a route', (action) => {
    if (ACTION_POLICIES[action]) expect(hasRoute(ACTION_OPERATIONS[action])).toBe(true);
  });

  // And the other way: an endpoint whose command checks no policy would never show its button.
  it.each(REQUEST_ACTIONS)('%s has a policy once its endpoint has a route', (action) => {
    if (hasRoute(ACTION_OPERATIONS[action])) expect(ACTION_POLICIES[action]).toBeDefined();
  });
});
