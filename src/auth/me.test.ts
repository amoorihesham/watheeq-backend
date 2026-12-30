import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import { signup } from './commands/signup.ts';
import { getMe } from './me.ts';

const t = useTestDeps();
let acme: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let other: Awaited<ReturnType<typeof makeTenantWithoutSection>>;

beforeAll(async () => {
  acme = await makeTenantWithoutSection(t.deps, { domain: `me-${randomUUID()}.sa` });
  other = await makeTenantWithoutSection(t.deps, { domain: `me-other-${randomUUID()}.sa` });
});

/** Checks a `Me` against the contract the way a `GET /me` reply would be checked. */
function assertIsContractMe(me: unknown) {
  assertMatchesContract('getMe', {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(me),
  });
}

describe('getMe', () => {
  it('gives a requester their account, tenant, role, and permissions', async () => {
    const email = `sara-${randomUUID()}@${acme.domain}`;
    await signup(t.deps, { email, name: 'Sara', locale: 'en' });
    const { id } = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();

    const me = await getMe(t.deps.db, DEMO_INSTANT, { tenantId: acme.tenantId, userId: id });

    expect(me).toEqual({
      user: { id, name: 'Sara', email, locale: 'en', timezone: 'Asia/Riyadh' },
      tenant: { id: acme.tenantId, name: expect.any(String), state: 'active', deletesOn: null },
      roles: ['requester'],
      permissions: ['request.submit', 'request.withdraw_own'],
      sectionId: null,
    });
    assertIsContractMe(me);
  });

  it('gives the GC the GC permissions', async () => {
    const me = await getMe(t.deps.db, DEMO_INSTANT, {
      tenantId: acme.tenantId,
      userId: acme.gc.id,
    });

    expect(me?.roles).toEqual(['gc']);
    expect(me?.permissions).toContain('request.triage');
    expect(me?.user.timezone).toBe('Asia/Riyadh');
    assertIsContractMe(me);
  });

  it('counts an outgoing-GC grant until its end and not from that instant', async () => {
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: acme.handlerOne.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: DEMO_INSTANT,
      })
      .execute();
    const at = (ms: number) =>
      getMe(t.deps.db, new Date(DEMO_INSTANT.getTime() + ms), {
        tenantId: acme.tenantId,
        userId: acme.handlerOne.id,
      });

    expect((await at(-1))?.roles).toEqual(['handler', 'outgoing_gc']);
    expect((await at(-1))?.permissions).toContain('request.read_all');
    expect((await at(0))?.roles).toEqual(['handler']);
    expect((await at(0))?.permissions).not.toContain('request.read_all');
  });

  it("gives a section member the section's ID, and a manager too", async () => {
    const manager = await addUser(t.deps, acme, 'Mona', 'section_manager');
    const sectionId = await seedSection(t.deps, acme.tenantId, 'Commercial', {
      managerId: manager.id,
      handlerIds: [acme.handlerTwo.id],
    });

    for (const userId of [manager.id, acme.handlerTwo.id]) {
      const me = await getMe(t.deps.db, DEMO_INSTANT, { tenantId: acme.tenantId, userId });
      expect(me?.sectionId).toBe(sectionId);
      assertIsContractMe(me);
    }
    const sectionless = await getMe(t.deps.db, DEMO_INSTANT, {
      tenantId: acme.tenantId,
      userId: acme.gc.id,
    });
    expect(sectionless?.sectionId).toBeNull();
  });

  it("finds nothing for another tenant's user", async () => {
    const me = await getMe(t.deps.db, DEMO_INSTANT, {
      tenantId: acme.tenantId,
      userId: other.gc.id,
    });

    expect(me).toBeNull();
  });
});
