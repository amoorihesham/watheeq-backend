import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/platform/db/db.ts';
import { DEMO_INSTANT, useTestDeps } from './support/deps.ts';

/**
 * The section rules the database itself enforces (FR-1.8, FR-1.9, phase 8 T2), proven against a
 * real Postgres: each must hold even when application code gets it wrong.
 */

const t = useTestDeps();
const at = DEMO_INSTANT;

const UNIQUE_VIOLATION = { code: '23505' };
const FOREIGN_KEY_VIOLATION = { code: '23503' };
const CHECK_VIOLATION = { code: '23514' };

async function tenantWithPeople(db: Db, name: string) {
  const tenant = await db
    .insertInto('tenants')
    .values({ name, created_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  const users = await db
    .insertInto('users')
    .values(
      ['one', 'two', 'three', 'four'].map((who) => ({
        tenant_id: tenant.id,
        email: `${who}@${name.toLowerCase()}.sa`,
        name: who,
        status: 'active' as const,
        created_at: at,
      })),
    )
    .returning('id')
    .execute();
  const [one, two, three, four] = users.map((u) => u.id) as [string, string, string, string];
  return { tenantId: tenant.id, one, two, three, four };
}

function addSection(db: Db, tenantId: string, name: string) {
  return db
    .insertInto('sections')
    .values({ tenant_id: tenantId, name, created_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
}

function addMember(
  db: Db,
  m: { tenantId: string; userId: string; sectionId: string; isManager?: boolean },
) {
  return db
    .insertInto('section_members')
    .values({
      tenant_id: m.tenantId,
      user_id: m.userId,
      section_id: m.sectionId,
      is_manager: m.isManager ?? false,
    })
    .execute();
}

let acme: Awaited<ReturnType<typeof tenantWithPeople>>;
let globex: Awaited<ReturnType<typeof tenantWithPeople>>;

beforeAll(async () => {
  acme = await tenantWithPeople(t.deps.db, 'Acme');
  globex = await tenantWithPeople(t.deps.db, 'Globex');
});

describe('sections schema', () => {
  it('refuses a second membership row for one user (FR-1.9)', async () => {
    const commercial = await addSection(t.deps.db, acme.tenantId, 'Commercial');
    const disputes = await addSection(t.deps.db, acme.tenantId, 'Disputes');
    await addMember(t.deps.db, {
      tenantId: acme.tenantId,
      userId: acme.one,
      sectionId: commercial.id,
    });

    await expect(
      addMember(t.deps.db, { tenantId: acme.tenantId, userId: acme.one, sectionId: disputes.id }),
    ).rejects.toMatchObject(UNIQUE_VIOLATION);
    await expect(
      addMember(t.deps.db, {
        tenantId: acme.tenantId,
        userId: acme.one,
        sectionId: disputes.id,
        isManager: true,
      }),
    ).rejects.toMatchObject(UNIQUE_VIOLATION);
  });

  it('refuses a second manager row for one section', async () => {
    const section = await addSection(t.deps.db, acme.tenantId, 'Litigation');
    await addMember(t.deps.db, {
      tenantId: acme.tenantId,
      userId: acme.two,
      sectionId: section.id,
      isManager: true,
    });

    await expect(
      addMember(t.deps.db, {
        tenantId: acme.tenantId,
        userId: acme.three,
        sectionId: section.id,
        isManager: true,
      }),
    ).rejects.toMatchObject(UNIQUE_VIOLATION);

    // Handlers are not limited: only the manager flag is unique.
    await addMember(t.deps.db, {
      tenantId: acme.tenantId,
      userId: acme.three,
      sectionId: section.id,
    });
  });

  it('refuses a member in another tenant section, and another tenant user', async () => {
    const globexSection = await addSection(t.deps.db, globex.tenantId, 'Commercial');

    // Acme's user, Globex's section: no row (acme, globexSection) exists in sections.
    await expect(
      addMember(t.deps.db, {
        tenantId: acme.tenantId,
        userId: acme.four,
        sectionId: globexSection.id,
      }),
    ).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
    // Globex's user named under Acme's tenant: no row (acme, globex user) exists in users.
    const acmeSection = await addSection(t.deps.db, acme.tenantId, 'Advisory');
    await expect(
      addMember(t.deps.db, {
        tenantId: acme.tenantId,
        userId: globex.one,
        sectionId: acmeSection.id,
      }),
    ).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
  });

  it('deletes the members with their section and leaves the users', async () => {
    const section = await addSection(t.deps.db, globex.tenantId, 'Doomed');
    await addMember(t.deps.db, {
      tenantId: globex.tenantId,
      userId: globex.two,
      sectionId: section.id,
      isManager: true,
    });
    await addMember(t.deps.db, {
      tenantId: globex.tenantId,
      userId: globex.three,
      sectionId: section.id,
    });

    await t.deps.db
      .deleteFrom('sections')
      .where('tenant_id', '=', globex.tenantId)
      .where('id', '=', section.id)
      .execute();

    const members = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('tenant_id', '=', globex.tenantId)
      .where('section_id', '=', section.id)
      .execute();
    expect(members).toEqual([]);
    const users = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('id', 'in', [globex.two, globex.three])
      .execute();
    expect(users).toHaveLength(2);
  });

  it('refuses a repeated name in one tenant, ignoring case, and allows it in another', async () => {
    await addSection(t.deps.db, acme.tenantId, 'Contracts');
    await expect(addSection(t.deps.db, acme.tenantId, 'CONTRACTS')).rejects.toMatchObject(
      UNIQUE_VIOLATION,
    );
    await addSection(t.deps.db, globex.tenantId, 'Contracts');
  });

  it('refuses a name that is empty or not trimmed', async () => {
    await expect(addSection(t.deps.db, acme.tenantId, '')).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(addSection(t.deps.db, acme.tenantId, ' Padded ')).rejects.toMatchObject(
      CHECK_VIOLATION,
    );
  });

  // Guards: `sections_name_length` and `sections_name_no_control_characters` (migration 0025),
  // the contract's bounds on `SectionInput.name` held by the database as well.
  it.each([
    ['101 characters', 'a'.repeat(101)],
    ['101 Arabic letters', '\u0628'.repeat(101)],
    ['a tab', 'Comm\terce'],
    ['a newline', 'Comm\nerce'],
    ['the delete character U+007F', 'Comm\u007ferce'],
    ['a C1 control U+0085', 'Comm\u0085erce'],
    ['a line separator U+2028', 'Comm\u2028erce'],
    ['a paragraph separator U+2029', 'Comm\u2029erce'],
    ['an embedding mark U+202A', 'Comm\u202aerce'],
    ['an override mark U+202E', 'Comm\u202eerce'],
    ['an isolate mark U+2066', 'Comm\u2066erce'],
    ['an isolate mark U+2069', 'Comm\u2069erce'],
  ])('refuses a section name with %s', async (_what, name) => {
    await expect(addSection(t.deps.db, acme.tenantId, name)).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it.each([
    ['100 characters', 'b'.repeat(100)],
    ['100 Arabic letters', '\u0628'.repeat(100)],
    ['a left-to-right mark U+200E', 'Okay\u200eone'],
    ['a right-to-left mark U+200F', 'Okay\u200ftwo'],
    ['a no-break space U+00A0', 'Okay\u00a0three'],
    ['a narrow no-break space U+202F', 'Okay\u202ffour'],
    ['U+2065, just below the isolates', 'Okay\u2065five'],
    ['U+206A, just above the isolates', 'Okay\u206asix'],
    ['Arabic text', '\u0627\u0644\u062a\u062c\u0627\u0631\u064a'],
  ])('accepts a section name with %s', async (_what, name) => {
    await addSection(t.deps.db, acme.tenantId, name);
  });
});
