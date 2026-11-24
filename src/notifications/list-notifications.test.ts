import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import type { NotificationKind } from '../platform/db/schema.ts';
import { fixedNow } from '../platform/time/now.ts';
import { markNotificationRead } from './commands/mark-notification-read.ts';
import { notifyUser } from './commands/notify-user.ts';
import { listNotifications } from './list-notifications.ts';

const t = useTestDeps();
const MINUTE = 60_000;

let tenant: Awaited<ReturnType<typeof makeTenant>>;
let request: Awaited<ReturnType<typeof submitRequest>>;
let handler: Actor;

/** Writes one notification for this user, `minutesAgo` before the pinned instant. */
async function notify(
  userId: string,
  kind: NotificationKind,
  requestId: string | null,
  minutesAgo: number,
) {
  const now = fixedNow(new Date(DEMO_INSTANT.getTime() - minutesAgo * MINUTE));
  await t.deps.db
    .transaction()
    .execute((tx) =>
      notifyUser({ db: tx, now }, { tenantId: tenant.tenantId, userId, kind, requestId }),
    );
}

const kindsOf = async (query: Parameters<typeof listNotifications>[2], actor = handler) =>
  (await listNotifications(t.deps, actor, query)).items.map((item) => item.kind);

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `notifications-${randomUUID()}.sa` });
  request = await submitRequest(t.deps, tenant, 'Sara');
  handler = {
    tenantId: tenant.tenantId,
    userId: tenant.handlerOne.id,
    roles: ['handler'],
    permissions: permissionsOf(['handler']),
  };
  // Handler One's list, oldest to newest; the other handler's one is never theirs to see.
  await notify(tenant.handlerOne.id, 'role_granted_by_other', null, 30);
  await notify(tenant.handlerOne.id, 'assigned', request.id, 20);
  await notify(tenant.handlerOne.id, 'sla_at_risk', request.id, 10);
  await notify(tenant.handlerTwo.id, 'assigned', request.id, 5);
});

describe('listNotifications', () => {
  it("lists only the caller's own, newest first, with the request's reference read now", async () => {
    const page = await listNotifications(t.deps, handler, {});

    expect(page.items.map((item) => item.kind)).toEqual([
      'sla_at_risk',
      'assigned',
      'role_granted_by_other',
    ]);
    expect(page.items[1]).toEqual({
      id: expect.any(String),
      kind: 'assigned',
      requestId: request.id,
      reference: request.reference,
      createdAt: new Date(DEMO_INSTANT.getTime() - 20 * MINUTE).toISOString(),
      readAt: null,
    });
    expect(page.items[2]).toMatchObject({ requestId: null, reference: null });
    expect(page.unreadCount).toBe(3);
    expect(page.nextCursor).toBeNull();
  });

  it('pages with a keyset cursor and counts every unread one on each page', async () => {
    const first = await listNotifications(t.deps, handler, { limit: 2 });
    const second = await listNotifications(t.deps, handler, {
      limit: 2,
      cursor: first.nextCursor ?? '',
    });

    expect(first.items.map((item) => item.kind)).toEqual(['sla_at_risk', 'assigned']);
    expect(second.items.map((item) => item.kind)).toEqual(['role_granted_by_other']);
    expect(second.nextCursor).toBeNull();
    expect([first.unreadCount, second.unreadCount]).toEqual([3, 3]);
  });

  it('never splits or repeats notifications written at the same instant across pages', async () => {
    const gc: Actor = {
      tenantId: tenant.tenantId,
      userId: tenant.gc.id,
      roles: ['gc'],
      permissions: permissionsOf(['gc']),
    };
    for (let i = 0; i < 5; i++) await notify(tenant.gc.id, 'sla_breached', request.id, 0);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listNotifications(t.deps, gc, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('shows only unread ones with unreadOnly, and the count drops once one is read', async () => {
    const [newest] = (await listNotifications(t.deps, handler, {})).items;
    await markNotificationRead(t.deps, handler, { notificationId: newest?.id ?? '' });

    const unread = await listNotifications(t.deps, handler, { unreadOnly: true });

    expect(unread.items.map((item) => item.kind)).toEqual(['assigned', 'role_granted_by_other']);
    expect(unread.unreadCount).toBe(2);
    expect(await kindsOf({})).toEqual(['sla_at_risk', 'assigned', 'role_granted_by_other']);
  });

  it('gives an empty list to someone with no notifications, such as a requester', async () => {
    const sara: Actor = {
      tenantId: tenant.tenantId,
      userId: request.requester.id,
      roles: ['requester'],
      permissions: permissionsOf(['requester']),
    };

    expect(await listNotifications(t.deps, sara, {})).toEqual({
      items: [],
      unreadCount: 0,
      nextCursor: null,
    });
  });

  it.each([
    ['not base64 JSON', 'not-a-cursor'],
    [
      "another list's cursor",
      Buffer.from(JSON.stringify({ o: 'users', n: 'A', id: randomUUID() })).toString('base64url'),
    ],
    [
      'a bad instant',
      Buffer.from(JSON.stringify({ o: 'notifications', at: 'soon', id: randomUUID() })).toString(
        'base64url',
      ),
    ],
  ])('refuses a cursor that is %s with cursor: invalid_value', async (_, cursor) => {
    const refusal = await listNotifications(t.deps, handler, { cursor }).catch((e) => e);

    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'cursor', code: 'invalid_value' }],
    });
  });
});
