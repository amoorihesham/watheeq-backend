import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let requester: Awaited<ReturnType<typeof addRequester>>;
let mona: Awaited<ReturnType<typeof addUser>>;
let ali: Awaited<ReturnType<typeof addUser>>;
let sara: Awaited<ReturnType<typeof addUser>>;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `legal-team-${randomUUID()}.sa` });
  requester = await addRequester(t.deps, tenant, 'Rana');
  mona = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  ali = await addUser(t.deps, tenant, 'Ali', 'section_manager');
  sara = await addUser(t.deps, tenant, 'Sara', 'handler');
});
afterAll(() => app.close());

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const sectionRows = () =>
  t.deps.db.selectFrom('sections').select('id').where('tenant_id', '=', tenant.tenantId).execute();
const eventRows = () =>
  t.deps.db
    .selectFrom('audit_events')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', 'like', 'section.%')
    .execute();

describe('POST /sections', () => {
  const create = async (payload: object, email: string | null) =>
    app.inject({
      method: 'POST',
      url: '/sections',
      payload,
      headers: {
        origin: t.deps.config.APP_BASE_URL,
        ...(email ? { cookie: await cookieFor(email) } : {}),
      },
    });

  it('answers 201 with the section in the contract shape', async () => {
    const res = await create(
      { name: ' Route made ', managerId: mona.id, handlerIds: [sara.id] },
      tenant.gc.email,
    );

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      id: expect.any(String),
      name: 'Route made',
      manager: { id: mona.id, name: 'Mona', erased: false },
      handlers: [{ id: sara.id, name: 'Sara', erased: false }],
    });
    assertMatchesContract('createSection', res);
  });

  it('answers 422 too_short for "" and required for "   ", and writes nothing', async () => {
    const sections = await sectionRows();
    const events = await eventRows();

    const empty = await create({ name: '', managerId: ali.id, handlerIds: [] }, tenant.gc.email);
    const spaces = await create(
      { name: '   ', managerId: ali.id, handlerIds: [] },
      tenant.gc.email,
    );

    expect(empty.statusCode).toBe(422);
    // The schema's pattern also refuses "", so `invalid_format` comes with `too_short`.
    expect(empty.json().errors).toContainEqual({ field: 'name', code: 'too_short' });
    expect(spaces.statusCode).toBe(422);
    expect(spaces.json().errors).toEqual([{ field: 'name', code: 'required' }]);
    assertMatchesContract('createSection', empty);
    assertMatchesContract('createSection', spaces);
    expect(await sectionRows()).toEqual(sections);
    expect(await eventRows()).toEqual(events);
  });

  it('answers 422 too_many for 101 handlers and invalid_value for a repeated one', async () => {
    const many = await create(
      {
        name: 'Too many',
        managerId: ali.id,
        handlerIds: Array.from({ length: 101 }, () => randomUUID()).map((id) => id),
      },
      tenant.gc.email,
    );
    const repeated = await create(
      { name: 'Repeated', managerId: ali.id, handlerIds: [sara.id, sara.id] },
      tenant.gc.email,
    );

    expect(many.statusCode).toBe(422);
    expect(many.json().errors).toEqual([{ field: 'handlerIds', code: 'too_many' }]);
    expect(repeated.json().errors).toEqual([{ field: 'handlerIds', code: 'invalid_value' }]);
    assertMatchesContract('createSection', many);
    assertMatchesContract('createSection', repeated);
  });

  it('answers 422 invalid_format for a name with a control character', async () => {
    const res = await create(
      { name: 'Bad\u0007name', managerId: ali.id, handlerIds: [] },
      tenant.gc.email,
    );

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'name', code: 'invalid_format' }]);
  });

  it('answers 422 handler_not_eligible for a requester as a handler', async () => {
    const res = await create(
      { name: 'Ineligible', managerId: ali.id, handlerIds: [requester.id] },
      tenant.gc.email,
    );

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'handlerIds.0', code: 'handler_not_eligible' }]);
    assertMatchesContract('createSection', res);
  });

  it('answers 409 section_name_taken and 409 handler_in_other_section', async () => {
    const taken = await create(
      { name: 'ROUTE MADE', managerId: ali.id, handlerIds: [] },
      tenant.gc.email,
    );
    const inOther = await create(
      { name: 'Another', managerId: ali.id, handlerIds: [sara.id] },
      tenant.gc.email,
    );

    expect(taken.statusCode).toBe(409);
    expect(taken.json().code).toBe('section_name_taken');
    expect(inOther.statusCode).toBe(409);
    expect(inOther.json().code).toBe('handler_in_other_section');
    assertMatchesContract('createSection', taken);
    assertMatchesContract('createSection', inOther);
  });

  it.each([
    ['a handler', () => tenant.handlerOne.email],
    ['a requester', () => requester.email],
  ])('answers 403 to %s, and writes nothing', async (_name, email) => {
    const sections = await sectionRows();

    const res = await create({ name: 'Nope', managerId: ali.id, handlerIds: [] }, email());

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('forbidden');
    assertMatchesContract('createSection', res);
    expect(await sectionRows()).toEqual(sections);
  });

  it('answers 401 with no session', async () => {
    const res = await create({ name: 'Nope', managerId: ali.id, handlerIds: [] }, null);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('createSection', res);
  });
});

describe('GET /sections', () => {
  const list = async (email: string | null) =>
    app.inject({
      method: 'GET',
      url: '/sections',
      headers: email ? { cookie: await cookieFor(email) } : {},
    });

  it('gives the GC every section in the contract shape', async () => {
    const lone = await seedSection(t.deps, tenant.tenantId, 'Managerless route', {});

    const res = await list(tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toContainEqual({
      id: lone,
      name: 'Managerless route',
      manager: null,
      handlers: [],
    });
    assertMatchesContract('listSections', res);
  });

  it('gives a section manager only their own section', async () => {
    const res = await list(mona.email);

    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((s: { name: string }) => s.name)).toEqual(['Route made']);
    assertMatchesContract('listSections', res);
  });

  it('answers 403 to a handler and a requester, and 401 with no session', async () => {
    for (const email of [tenant.handlerOne.email, requester.email]) {
      const res = await list(email);
      expect(res.statusCode).toBe(403);
      assertMatchesContract('listSections', res);
    }
    expect((await list(null)).statusCode).toBe(401);
  });
});
