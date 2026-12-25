import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let request: Awaited<ReturnType<typeof submitRequest>>;

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  const session = login.cookies[0];
  return `${session?.name}=${session?.value}`;
}

const list = async (query: string, email: string | null) =>
  app.inject({
    method: 'GET',
    url: `/api/notifications${query}`,
    headers: email ? { cookie: await cookieFor(email) } : {},
  });

const markRead = async (id: string, email: string | null) =>
  app.inject({
    method: 'POST',
    url: `/api/notifications/${id}/read`,
    headers: {
      origin: t.deps.config.APP_BASE_URL,
      ...(email ? { cookie: await cookieFor(email) } : {}),
    },
  });

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `notifications-${randomUUID()}.sa` });
  request = await submitRequest(t.deps, tenant, 'Sara');
  // The GC accepts Sara's request for Handler One through the API, as the triage screen does.
  const accept = await app.inject({
    method: 'POST',
    url: `/api/requests/${request.id}/accept`,
    payload: { handlerId: tenant.handlerOne.id },
    headers: { origin: t.deps.config.APP_BASE_URL, cookie: await cookieFor(tenant.gc.email) },
  });
  if (accept.statusCode !== 200) throw new Error(`Accept: ${accept.statusCode}`);
});
afterAll(() => app.close());

describe('GET /notifications and POST /notifications/{id}/read', () => {
  it('shows the handler the assigned notification from the accept, and the count drops once read', async () => {
    const before = await list('', tenant.handlerOne.email);

    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({
      items: [
        {
          id: expect.any(String),
          kind: 'assigned',
          requestId: request.id,
          reference: request.reference,
          createdAt: t.deps.now().toISOString(),
          readAt: null,
        },
      ],
      unreadCount: 1,
      nextCursor: null,
    });
    assertMatchesContract('listNotifications', before);

    const marked = await markRead(before.json().items[0].id, tenant.handlerOne.email);
    expect(marked.statusCode).toBe(204);
    assertMatchesContract('markNotificationRead', marked);

    const after = await list('?unreadOnly=true', tenant.handlerOne.email);
    expect(after.json()).toEqual({ items: [], unreadCount: 0, nextCursor: null });
    assertMatchesContract('listNotifications', after);
  });

  it("answers 404 when someone marks another user's notification, and leaves it unread", async () => {
    const theirs = (await list('', tenant.handlerOne.email)).json().items[0];
    await t.deps.db
      .updateTable('notifications')
      .set({ read_at: null })
      .where('id', '=', theirs.id)
      .execute();

    const res = await markRead(theirs.id, tenant.handlerTwo.email);

    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
    assertMatchesContract('markNotificationRead', res);
    expect((await list('', tenant.handlerOne.email)).json().unreadCount).toBe(1);
  });

  it('answers 422 for a cursor this list did not write', async () => {
    const res = await list('?cursor=nonsense', tenant.handlerOne.email);

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'cursor', code: 'invalid_value' }]);
    assertMatchesContract('listNotifications', res);
  });

  it('answers 401 with no session', async () => {
    expect((await list('', null)).statusCode).toBe(401);
    expect((await markRead(randomUUID(), null)).statusCode).toBe(401);
  });
});
