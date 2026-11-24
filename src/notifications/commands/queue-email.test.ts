import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { insertOutboxEmail } from '../queries.ts';
import { queueEmail } from './queue-email.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `queue-${randomUUID()}.sa` });
});

const outboxOf = () =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['status', 'attempts', 'template', 'link_path', 'next_attempt_at', 'created_at'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute();

describe('queueEmail', () => {
  it('is written with the change that caused it, and is there once that transaction commits', async () => {
    await t.deps.db.transaction().execute(async (tx) => {
      await queueEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          userId: tenant.gc.id,
          template: 'verify_email',
          linkPath: '/verify-email?token=committed',
        },
      );
    });

    expect(await outboxOf()).toEqual([
      {
        status: 'pending',
        attempts: 0,
        template: 'verify_email',
        link_path: '/verify-email?token=committed',
        next_attempt_at: t.deps.now(),
        created_at: t.deps.now(),
      },
    ]);
  });

  it('vanishes with the change when the transaction rolls back', async () => {
    const before = (await outboxOf()).length;

    await expect(
      t.deps.db.transaction().execute(async (tx) => {
        await queueEmail(
          { db: tx, now: t.deps.now },
          {
            tenantId: tenant.tenantId,
            userId: tenant.gc.id,
            template: 'account_exists',
            linkPath: '/login',
          },
        );
        throw new Error('the change failed after the email was queued');
      }),
    ).rejects.toThrow('the change failed');

    expect(await outboxOf()).toHaveLength(before);
  });

  it('refuses a recipient from another tenant, in the database', async () => {
    const other = await makeTenant(t.deps, { domain: `queue-${randomUUID()}.sa` });

    await expect(
      t.deps.db.transaction().execute((tx) =>
        queueEmail(
          { db: tx, now: t.deps.now },
          {
            tenantId: tenant.tenantId,
            userId: other.gc.id,
            template: 'account_exists',
            linkPath: '/login',
          },
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('stores only the ID of the request a request email is about', async () => {
    const request = await submitRequest(t.deps, tenant, 'Sara');

    await t.deps.db.transaction().execute((tx) =>
      queueEmail(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          userId: request.requester.id,
          template: 'request_accepted',
          requestId: request.id,
          linkPath: `/requests/${request.id}`,
        },
      ),
    );

    const row = await t.deps.db
      .selectFrom('outbox_emails')
      .selectAll()
      .where('tenant_id', '=', tenant.tenantId)
      .where('user_id', '=', request.requester.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ template: 'request_accepted', request_id: request.id });
    expect(Object.values(row)).not.toContain(request.reference);
  });

  it('refuses a request email without a request, and an account email with one, in the database', async () => {
    const request = await submitRequest(t.deps, tenant, 'Khalid');
    // Straight to the query: queueEmail's type already refuses both shapes.
    const insert = (
      template: 'request_rejected' | 'request_closed' | 'reset_password',
      requestId: string | null,
    ) =>
      insertOutboxEmail(t.deps.db, {
        tenantId: tenant.tenantId,
        userId: request.requester.id,
        template,
        linkPath: '/login',
        requestId,
        at: t.deps.now(),
      });

    await expect(insert('request_rejected', null)).rejects.toThrow(
      /outbox_emails_request_matches_template/,
    );
    await expect(insert('request_closed', null)).rejects.toThrow(
      /outbox_emails_request_matches_template/,
    );
    await expect(insert('reset_password', request.id)).rejects.toThrow(
      /outbox_emails_request_matches_template/,
    );
  });

  it('does not compile when given the pool, which would commit the email on its own', () => {
    const neverRuns = () =>
      // @ts-expect-error `db` must be a Transaction, not the pool
      queueEmail(t.deps, {
        tenantId: tenant.tenantId,
        userId: tenant.gc.id,
        template: 'verify_email',
        linkPath: '/login',
      });

    expect(neverRuns).toBeTypeOf('function');
  });
});
