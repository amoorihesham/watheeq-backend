import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadContract } from '../src/platform/contract/contract.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import {
  addActiveOperator,
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  operatorSnapshot,
  secretOfUri,
} from './support/operators.ts';
import { makeBareTenant, TEST_PASSWORD } from './support/tenant.ts';
import { makeInvitedTenant } from './support/tenant-admin-invite.ts';
import { addCustomerContact } from './support/tenant-lifecycle.ts';

/**
 * FR-O1.6 as a table, one real HTTP call per cell, on the operator host. The rows are keyed by the
 * operator contract's operation IDs and must cover every operation that is not `x-status: planned`
 * and nothing else: an operation that goes live without a row fails "has a row for every live
 * operation", so a new endpoint cannot ship without its role cells.
 */
const t = useTestDeps();
const contract = loadContract('operator');
const ROLES = ['owner', 'support', 'billing'] as const;
type Role = (typeof ROLES)[number];
type Caller = Role | 'nobody';
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.ownerUrl));
afterAll(() => app.close());

type Call = { method: 'GET' | 'POST' | 'PUT'; url: string; payload?: object };
type Row = {
  /** Who may call: `public` needs no session, `any` every signed-in role, else the roles named. */
  allowed: 'public' | 'any' | readonly Role[];
  /** The call, built after the caller exists. `targetId` is another active Support operator. */
  call: (targetId: string) => Promise<Call> | Call;
};

const ownerOnly = ['owner'] as const;

async function startedLink(purpose: 'enrol' | 'relink') {
  const link = await addOperatorWithLink(t.deps.db, { purpose, at: DEMO_INSTANT });
  const res = await app.inject({
    method: 'POST',
    url: '/op/auth/enrol/start',
    payload: { token: link.token },
    headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
  });
  const secret = secretOfUri(String((JSON.parse(res.body) as { otpauthUri: string }).otpauthUri));
  return { token: link.token, secret };
}

const ROWS: Record<string, Row> = {
  startOperatorEnrolment: {
    allowed: 'public',
    call: async () => {
      const { token } = await addOperatorWithLink(t.deps.db, {
        purpose: 'enrol',
        at: DEMO_INSTANT,
      });
      return { method: 'POST', url: '/auth/enrol/start', payload: { token } };
    },
  },
  finishOperatorEnrolment: {
    allowed: 'public',
    call: async () => {
      const { token, secret } = await startedLink('enrol');
      return {
        method: 'POST',
        url: '/auth/enrol/finish',
        payload: {
          token,
          password: 'a-brand-new-passphrase',
          code: authenticatorCode(secret, DEMO_INSTANT),
        },
      };
    },
  },
  operatorLogin: {
    allowed: 'public',
    call: async () => {
      const other = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
      return {
        method: 'POST',
        url: '/auth/login',
        payload: {
          email: other.email,
          password: TEST_PASSWORD,
          code: authenticatorCode(other.secret, DEMO_INSTANT),
        },
      };
    },
  },
  operatorLogout: { allowed: 'any', call: () => ({ method: 'POST', url: '/auth/logout' }) },
  getOperatorMe: { allowed: 'any', call: () => ({ method: 'GET', url: '/me' }) },
  listOperators: { allowed: ownerOnly, call: () => ({ method: 'GET', url: '/operators' }) },
  inviteOperator: {
    allowed: ownerOnly,
    call: () => ({
      method: 'POST',
      url: '/operators',
      payload: { email: 'new-operator@watheeq.sa', name: 'Nora', role: 'support' },
    }),
  },
  changeOperatorRole: {
    allowed: ownerOnly,
    call: (targetId) => ({
      method: 'POST',
      url: `/operators/${targetId}/change-role`,
      payload: { role: 'billing' },
    }),
  },
  deactivateOperator: {
    allowed: ownerOnly,
    call: (targetId) => ({ method: 'POST', url: `/operators/${targetId}/deactivate` }),
  },
  resetOperatorFactor: {
    allowed: ownerOnly,
    call: (targetId) => ({ method: 'POST', url: `/operators/${targetId}/reset-factor` }),
  },
  createTenant: {
    allowed: ['owner', 'support'],
    call: () => ({
      method: 'POST',
      url: '/tenants',
      payload: {
        name: 'Role Table Tenant',
        adminEmail: `admin-${randomUUID()}@role-table.sa`,
        adminName: 'Layla',
        domain: null,
      },
    }),
  },
  listTenants: {
    allowed: 'any',
    call: () => ({ method: 'GET', url: '/tenants' }),
  },
  getTenant: {
    allowed: 'any',
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'GET', url: `/tenants/${tenantId}` };
    },
  },
  listTenantDeletionRuns: {
    allowed: 'any',
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'GET', url: `/tenants/${tenantId}/deletion-runs` };
    },
  },
  renameTenant: {
    allowed: ['owner', 'support'],
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'POST', url: `/tenants/${tenantId}/rename`, payload: { name: 'Renamed' } };
    },
  },
  resendTenantAdminInvite: {
    allowed: ['owner', 'support'],
    call: async () => {
      const { tenantId } = await makeInvitedTenant(t.deps);
      return { method: 'POST', url: `/tenants/${tenantId}/admin-invite/resend` };
    },
  },
  changeTenantAdminInvite: {
    allowed: ['owner', 'support'],
    call: async () => {
      const { tenantId } = await makeInvitedTenant(t.deps);
      return {
        method: 'POST',
        url: `/tenants/${tenantId}/admin-invite/change`,
        payload: { adminEmail: `moved-${randomUUID()}@role-table.sa` },
      };
    },
  },
  suspendTenant: {
    allowed: ['owner', 'billing'],
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'POST', url: `/tenants/${tenantId}/suspend` };
    },
  },
  resumeTenant: {
    allowed: ['owner', 'billing'],
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'POST', url: `/tenants/${tenantId}/resume` };
    },
  },
  setTenantContacts: {
    allowed: ['owner', 'billing'],
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return {
        method: 'PUT',
        url: `/tenants/${tenantId}/contacts`,
        payload: {
          contacts: [
            { name: 'Alpha', email: `alpha-${randomUUID()}@customer.example`, locale: 'ar' },
          ],
        },
      };
    },
  },
  setTenantEndDate: {
    allowed: ownerOnly,
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      await addCustomerContact(t.deps.db, tenantId, DEMO_INSTANT);
      return {
        method: 'POST',
        url: `/tenants/${tenantId}/end`,
        payload: { endsOn: '2027-03-31' },
      };
    },
  },
  cancelTenantEnd: {
    allowed: ownerOnly,
    call: async () => {
      const { tenantId } = await makeBareTenant(t.deps);
      return { method: 'POST', url: `/tenants/${tenantId}/end/cancel` };
    },
  },
  listOperatorEvents: {
    allowed: ownerOnly,
    call: () => ({ method: 'GET', url: '/operator-events' }),
  },
};

const liveOperations = contract.operationIds.filter((id) => !contract.operation(id).planned);

async function signIn(role: Role) {
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
  const res = await send({
    method: 'POST',
    url: '/auth/login',
    payload: {
      email: operator.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(operator.secret, DEMO_INSTANT),
    },
  });
  const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value ?? '';
  return { ...operator, cookie: `watheeq_ops_session=${cookie}` };
}

function send(call: Call, cookie?: string) {
  const headers: Record<string, string> = { host: 'ops.localhost' };
  if (call.method !== 'GET') headers.origin = t.deps.config.OPERATOR_APP_BASE_URL;
  if (cookie) headers.cookie = cookie;
  return app.inject({
    method: call.method,
    url: `/op${call.url}`,
    headers,
    ...(call.payload ? { payload: call.payload } : {}),
  });
}

const mayCall = (row: Row, caller: Caller) =>
  row.allowed === 'public' ||
  (caller !== 'nobody' && (row.allowed === 'any' || row.allowed.includes(caller)));

describe('the operator role table covers the contract', () => {
  it('has a row for every live operation', () => {
    expect(Object.keys(ROWS).sort()).toEqual([...liveOperations].sort());
  });

  it('has no row for an operation the contract does not have or has not built', () => {
    const planned = contract.operationIds.filter((id) => contract.operation(id).planned);
    const stray = Object.keys(ROWS).filter((id) => !liveOperations.includes(id));
    expect(stray).toEqual([]);
    expect(planned.filter((id) => id in ROWS)).toEqual([]);
  });
});

describe.each(liveOperations.filter((id) => id in ROWS))('%s', (operationId) => {
  const row = ROWS[operationId] as Row;
  const callers: Caller[] = ['nobody', ...ROLES];

  it.each(callers)('as %s', async (caller) => {
    const session = caller === 'nobody' ? undefined : await signIn(caller);
    const target = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const call = await row.call(target.operatorId);
    const before = await operatorSnapshot(t.deps.db);

    const res = await send(call, session?.cookie);

    const body = JSON.parse(res.body || '{}') as { code?: string };
    if (mayCall(row, caller)) {
      expect(res.statusCode).toBeGreaterThanOrEqual(200);
      expect(res.statusCode).toBeLessThan(300);
      return;
    }
    if (caller === 'nobody') {
      expect([res.statusCode, body.code]).toEqual([401, 'unauthenticated']);
    } else {
      expect([res.statusCode, body.code]).toEqual([403, 'forbidden']);
    }
    // A refusal writes nothing: no operator row, link, session, email, operator event, or tenant
    // audit event changes.
    expect(await operatorSnapshot(t.deps.db)).toBe(before);
  });
});

describe('a role change applies from the target next call', () => {
  const get = (cookie: string) => send({ method: 'GET', url: '/operators' }, cookie);

  it('flips an Owner-only call both ways without signing in again', async () => {
    const owner = await signIn('owner');
    const target = await signIn('support');
    const change = (role: Role) =>
      send(
        { method: 'POST', url: `/operators/${target.operatorId}/change-role`, payload: { role } },
        owner.cookie,
      );

    expect((await get(target.cookie)).statusCode).toBe(403);
    expect((await change('owner')).statusCode).toBe(200);
    expect((await get(target.cookie)).statusCode).toBe(200);
    expect((await change('billing')).statusCode).toBe(200);
    expect((await get(target.cookie)).statusCode).toBe(403);
  });
});
