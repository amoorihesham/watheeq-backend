import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * The rules the database itself enforces for the request section stamp (phase 8 T8, Q3): each
 * must hold even when application code gets it wrong.
 */

const t = useTestDeps();
const CHECK_VIOLATION = { code: '23514' };
const FOREIGN_KEY_VIOLATION = { code: '23503' };

let tenant: Awaited<ReturnType<typeof makeTenant>>;
let other: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
  other = await makeTenant(t.deps);
});

function insertSection(tenantId: string, name: string) {
  return t.deps.db
    .insertInto('sections')
    .values({ tenant_id: tenantId, name, created_at: DEMO_INSTANT })
    .returning('id')
    .executeTakeFirstOrThrow();
}

let counter = 0;
function insertRequest(
  tenantId: string,
  requesterId: string,
  serviceType: 'legal_opinion' | 'investigation',
  sectionId?: string,
) {
  return t.deps.db
    .insertInto('requests')
    .values({
      tenant_id: tenantId,
      reference_year: 2999,
      reference_number: ++counter,
      requester_id: requesterId,
      state: 'waiting_triage',
      service_type: serviceType,
      definition_version: 1,
      stage_key: 'new',
      notice_minutes: 60,
      requested_service_type: serviceType,
      requested_priority: 'normal',
      requested_subject: 's',
      requested_description: 'd',
      confirmed_priority: 'normal',
      confirmed_subject: 's',
      confirmed_description: 'd',
      submitted_at: DEMO_INSTANT,
      ...(sectionId !== undefined && { section_id: sectionId }),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

describe('requests.section_id', () => {
  // The column is added with no default and no backfill: a request written without a stamp, as
  // every row was before migration 0026, reads null, and the plan needs nothing more because no
  // section existed then.
  it('is null on a request written without a stamp', async () => {
    const { id } = await insertRequest(tenant.tenantId, tenant.handlerOne.id, 'legal_opinion');

    const row = await t.deps.db
      .selectFrom('requests')
      .select('section_id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.section_id).toBeNull();
  });

  it('is allowed on an ordinary request of the tenant', async () => {
    const section = await insertSection(tenant.tenantId, 'Schema commercial');

    await expect(
      insertRequest(tenant.tenantId, tenant.handlerOne.id, 'legal_opinion', section.id),
    ).resolves.toBeDefined();
  });

  // Guard: `requests_investigation_has_no_section` (migration 0026). A scratch copy of the table
  // without the check accepts the same row, so the check alone is what refuses it.
  it('refuses a stamped investigation', async () => {
    const section = await insertSection(tenant.tenantId, 'Schema investigation');

    await expect(
      insertRequest(tenant.tenantId, tenant.handlerOne.id, 'investigation', section.id),
    ).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it("refuses another tenant's section by the composite key", async () => {
    const theirs = await insertSection(other.tenantId, 'Schema theirs');

    await expect(
      insertRequest(tenant.tenantId, tenant.handlerOne.id, 'legal_opinion', theirs.id),
    ).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
  });

  it('is set to null, and the request kept, when its section row goes', async () => {
    const section = await insertSection(tenant.tenantId, 'Schema set null');
    const { id } = await insertRequest(
      tenant.tenantId,
      tenant.handlerOne.id,
      'legal_opinion',
      section.id,
    );

    await t.deps.db
      .deleteFrom('sections')
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', section.id)
      .execute();

    const row = await t.deps.db
      .selectFrom('requests')
      .select(['tenant_id', 'section_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ tenant_id: tenant.tenantId, section_id: null });
  });
});
