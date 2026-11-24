import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { markNotificationRead } from './mark-notification-read.ts';
import { notifyUser } from './notify-user.ts';

const t = useTestDeps();
const MINUTE = 60_000;

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;

const handlerOf = (tenant: Tenant, userId: string): Actor => ({
  tenantId: tenant.tenantId,
  userId,
  roles: ['handler'],
  permissions: permissionsOf(['handler']),
});

/** A new unread `assigned` notification for this user, written ten minutes before the pin. */
async function assignedTo(tenant: Tenant, userId: string): Promise<string> {
  const request = await submitRequest(t.deps, tenant, `Requester${randomUUID().slice(0, 8)}`);
  const now = fixedNow(new Date(DEMO_INSTANT.getTime() - 10 * MINUTE));
  await t.deps.db
    .transaction()
    .execute((tx) =>
      notifyUser(
        { db: tx, now },
        { tenantId: tenant.tenantId, userId, kind: 'assigned', requestId: request.id },
      ),
    );
  const row = await t.deps.db
    .selectFrom('notifications')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .where('request_id', '=', request.id)
    .executeTakeFirstOrThrow();
  return row.id;
}

const readAtOf = async (tenant: Tenant, id: string) =>
  (
    await t.deps.db
      .selectFrom('notifications')
      .select('read_at')
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).read_at;

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `mark-${randomUUID()}.sa` });
  globex = await makeTenant(t.deps, { domain: `mark-${randomUUID()}.sa` });
});

describe('markNotificationRead', () => {
  it("marks the caller's own notification read at the pinned instant", async () => {
    const id = await assignedTo(acme, acme.handlerOne.id);

    await markNotificationRead(t.deps, handlerOf(acme, acme.handlerOne.id), {
      notificationId: id,
    });

    expect(await readAtOf(acme, id)).toEqual(DEMO_INSTANT);
  });

  it('keeps the first read time when marked again, and still succeeds', async () => {
    const id = await assignedTo(acme, acme.handlerOne.id);
    const actor = handlerOf(acme, acme.handlerOne.id);
    await markNotificationRead(t.deps, actor, { notificationId: id });

    const later = { ...t.deps, now: fixedNow(new Date(DEMO_INSTANT.getTime() + 5 * MINUTE)) };
    await markNotificationRead(later, actor, { notificationId: id });

    expect(await readAtOf(acme, id)).toEqual(DEMO_INSTANT);
  });

  it('never stamps the read before the notification, when this clock runs behind the writer', async () => {
    const id = await assignedTo(acme, acme.handlerOne.id);
    const created = new Date(DEMO_INSTANT.getTime() - 10 * MINUTE);
    const behind = { ...t.deps, now: fixedNow(new Date(created.getTime() - 300)) };

    await markNotificationRead(behind, handlerOf(acme, acme.handlerOne.id), {
      notificationId: id,
    });

    expect(await readAtOf(acme, id)).toEqual(created);
  });

  it("refuses a colleague's notification with not_found and leaves it unread", async () => {
    const id = await assignedTo(acme, acme.handlerTwo.id);

    const refusal = await markNotificationRead(t.deps, handlerOf(acme, acme.handlerOne.id), {
      notificationId: id,
    }).catch((e) => e);

    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await readAtOf(acme, id)).toBeNull();
  });

  it("refuses another tenant's notification with not_found and leaves it unread", async () => {
    const id = await assignedTo(globex, globex.handlerOne.id);

    const refusal = await markNotificationRead(t.deps, handlerOf(acme, acme.handlerOne.id), {
      notificationId: id,
    }).catch((e) => e);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await readAtOf(globex, id)).toBeNull();
  });

  it('refuses an ID that does not exist with not_found', async () => {
    await expect(
      markNotificationRead(t.deps, handlerOf(acme, acme.handlerOne.id), {
        notificationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ kind: 'not_found', code: 'not_found' });
  });
});
