import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { notifyUser } from './notify-user.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let request: Awaited<ReturnType<typeof submitRequest>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `notify-${randomUUID()}.sa` });
  request = await submitRequest(t.deps, tenant, 'Sara');
});

const notificationsOf = (userId: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['kind', 'request_id', 'created_at', 'read_at'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('user_id', '=', userId)
    .execute();

const notify = (
  tenantId: string,
  userId: string,
  kind: Parameters<typeof notifyUser>[1]['kind'],
  requestId: string | null,
) =>
  t.deps.db
    .transaction()
    .execute((tx) =>
      notifyUser({ db: tx, now: t.deps.now }, { tenantId, userId, kind, requestId }),
    );

describe('notifyUser', () => {
  it('is written with the change that caused it, unread, at the pinned instant', async () => {
    await notify(tenant.tenantId, tenant.handlerOne.id, 'assigned', request.id);

    expect(await notificationsOf(tenant.handlerOne.id)).toEqual([
      { kind: 'assigned', request_id: request.id, created_at: t.deps.now(), read_at: null },
    ]);
  });

  it('vanishes with the change when the transaction rolls back', async () => {
    await expect(
      t.deps.db.transaction().execute(async (tx) => {
        await notifyUser(
          { db: tx, now: t.deps.now },
          {
            tenantId: tenant.tenantId,
            userId: tenant.handlerTwo.id,
            kind: 'assigned',
            requestId: request.id,
          },
        );
        throw new Error('the change failed after the notification was written');
      }),
    ).rejects.toThrow('the change failed');

    expect(await notificationsOf(tenant.handlerTwo.id)).toEqual([]);
  });

  it('may stand alone for an event about no single request', async () => {
    await notify(tenant.tenantId, tenant.gc.id, 'role_granted_by_other', null);

    expect(await notificationsOf(tenant.gc.id)).toEqual([
      expect.objectContaining({ kind: 'role_granted_by_other', request_id: null }),
    ]);
  });

  it('refuses a request event without its request, in the database', async () => {
    await expect(notify(tenant.tenantId, tenant.gc.id, 'sla_breached', null)).rejects.toThrow(
      /notifications_request_needed/,
    );
  });

  it('refuses a recipient or a request from another tenant, in the database', async () => {
    const other = await makeTenant(t.deps, { domain: `notify-${randomUUID()}.sa` });
    const theirs = await submitRequest(t.deps, other, 'Khalid');

    await expect(notify(tenant.tenantId, other.gc.id, 'assigned', request.id)).rejects.toThrow(
      /foreign key/,
    );
    await expect(notify(tenant.tenantId, tenant.gc.id, 'assigned', theirs.id)).rejects.toThrow(
      /foreign key/,
    );
  });

  it('does not compile when given the pool, which would commit the notification on its own', () => {
    const neverRuns = () =>
      // @ts-expect-error `db` must be a Transaction, not the pool
      notifyUser(t.deps, {
        tenantId: tenant.tenantId,
        userId: tenant.gc.id,
        kind: 'assigned',
        requestId: request.id,
      });

    expect(neverRuns).toBeTypeOf('function');
  });
});
