import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { insertNotification, insertOutboxEmail } from '../src/notifications/queries.ts';
import { useTestDeps } from './support/deps.ts';
import { submitRequest } from './support/requests.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * Migration 0022 adds three account emails. They are about a person, not a request, so the outbox
 * check of 0021 must keep storing them with no request and refuse them with one.
 */

const t = useTestDeps();

let acme: Awaited<ReturnType<typeof makeTenant>>;
let request: Awaited<ReturnType<typeof submitRequest>>;

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `setup-${randomUUID()}.sa` });
  request = await submitRequest(t.deps, acme, 'Khalid');
});

describe('tenant setup schema', () => {
  it.each(['user_invited', 'role_granted_by_other', 'work_reassigned_to_gc'] as const)(
    'stores the %s email with no request and refuses it with one',
    async (template) => {
      const insert = (requestId: string | null) =>
        insertOutboxEmail(t.deps.db, {
          tenantId: acme.tenantId,
          userId: acme.gc.id,
          template,
          linkPath: '/team',
          requestId,
          at: t.deps.now(),
        });

      await insert(null);
      await expect(insert(request.id)).rejects.toThrow(/outbox_emails_request_matches_template/);
    },
  );

  it('stores a role_granted_by_other notification with no request', async () => {
    await insertNotification(t.deps.db, {
      tenantId: acme.tenantId,
      userId: acme.gc.id,
      kind: 'role_granted_by_other',
      requestId: null,
      at: t.deps.now(),
    });
    const rows = await t.deps.db
      .selectFrom('notifications')
      .select('request_id')
      .where('tenant_id', '=', acme.tenantId)
      .where('kind', '=', 'role_granted_by_other')
      .execute();
    expect(rows).toEqual([{ request_id: null }]);
  });
});
