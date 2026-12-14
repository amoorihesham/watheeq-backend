import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import {
  findManagerOfStamp,
  findSectionIdOf,
  findSectionIdsOf,
  findSectionManagerId,
} from './section-membership.ts';

const t = useTestDeps();

let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let other: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let mona: { id: string };
let sara: { id: string };
let lina: { id: string };
let commercial: string;
let disputes: string;

beforeAll(async () => {
  tenant = await makeTenantWithoutSection(t.deps, { domain: `membership-${randomUUID()}.sa` });
  other = await makeTenantWithoutSection(t.deps, { domain: `membership-other-${randomUUID()}.sa` });
  mona = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  sara = await addUser(t.deps, tenant, 'Sara', 'handler');
  lina = await addUser(t.deps, tenant, 'Lina', 'handler');
  commercial = await seedSection(t.deps, tenant.tenantId, 'Commercial', {
    managerId: mona.id,
    handlerIds: [sara.id],
  });
  // A managerless section: its manager lost the role (Q1 (c)).
  disputes = await seedSection(t.deps, tenant.tenantId, 'Disputes', {
    handlerIds: [tenant.handlerOne.id],
  });
});

describe('findSectionIdOf', () => {
  it('gives the section a manager manages', async () => {
    expect(await findSectionIdOf(t.deps.db, tenant.tenantId, mona.id)).toBe(commercial);
  });

  it('gives the section a handler belongs to', async () => {
    expect(await findSectionIdOf(t.deps.db, tenant.tenantId, sara.id)).toBe(commercial);
  });

  it('gives null to a user in no section', async () => {
    expect(await findSectionIdOf(t.deps.db, tenant.tenantId, lina.id)).toBeNull();
  });

  it("gives null for another tenant's view of a member", async () => {
    expect(await findSectionIdOf(t.deps.db, other.tenantId, sara.id)).toBeNull();
  });
});

describe('findSectionIdsOf', () => {
  it('maps each member to their section and leaves out the section-less', async () => {
    const ids = await findSectionIdsOf(t.deps.db, tenant.tenantId, [
      mona.id,
      sara.id,
      lina.id,
      tenant.handlerOne.id,
    ]);

    expect(Object.fromEntries(ids)).toEqual({
      [mona.id]: commercial,
      [sara.id]: commercial,
      [tenant.handlerOne.id]: disputes,
    });
  });

  it('reads nothing for an empty list', async () => {
    expect((await findSectionIdsOf(t.deps.db, tenant.tenantId, [])).size).toBe(0);
  });

  it("finds nothing under another tenant's ID", async () => {
    expect((await findSectionIdsOf(t.deps.db, other.tenantId, [sara.id])).size).toBe(0);
  });
});

describe('findSectionManagerId', () => {
  it("gives the section's manager", async () => {
    expect(await findSectionManagerId(t.deps.db, tenant.tenantId, commercial)).toBe(mona.id);
  });

  it('gives null for a managerless section', async () => {
    expect(await findSectionManagerId(t.deps.db, tenant.tenantId, disputes)).toBeNull();
  });

  it('gives null for an unknown section and for another tenant', async () => {
    expect(await findSectionManagerId(t.deps.db, tenant.tenantId, randomUUID())).toBeNull();
    expect(await findSectionManagerId(t.deps.db, other.tenantId, commercial)).toBeNull();
  });
});

describe('findManagerOfStamp (RequestFacts.sectionManagerId)', () => {
  it("gives the stamped section's current manager", async () => {
    expect(await findManagerOfStamp(t.deps.db, tenant.tenantId, commercial)).toBe(mona.id);
  });

  it('gives null for no stamp, a managerless section, and another tenant', async () => {
    expect(await findManagerOfStamp(t.deps.db, tenant.tenantId, null)).toBeNull();
    expect(await findManagerOfStamp(t.deps.db, tenant.tenantId, disputes)).toBeNull();
    expect(await findManagerOfStamp(t.deps.db, other.tenantId, commercial)).toBeNull();
  });
});
