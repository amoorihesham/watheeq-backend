import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { createSweep } from './sweep.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const log = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `due-${randomUUID()}.sa` });
});

describe('the sweep sends no email to a deactivated user (T4)', () => {
  it('leaves a pending email to a deactivated user unsent, and still sends the active user their own', async () => {
    await Promise.all([clearMailTo(tenant.handlerOne.email), clearMailTo(tenant.handlerTwo.email)]);
    const queue = (userId: string) =>
      t.deps.db.transaction().execute((tx) =>
        queueEmail(
          { db: tx, now: t.deps.now },
          {
            tenantId: tenant.tenantId,
            userId,
            template: 'verify_email',
            linkPath: '/x?token=due',
          },
        ),
      );
    await queue(tenant.handlerOne.id);
    await queue(tenant.handlerTwo.id);
    // Deactivated after the email was queued, as a deactivation that missed it would leave it.
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', tenant.handlerOne.id)
      .execute();

    await createSweep(t.deps, { log }).tick();

    const rows = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'status', 'last_error_code', 'link_path'])
      .where('tenant_id', '=', tenant.tenantId)
      .execute();
    expect(rows.find((r) => r.user_id === tenant.handlerOne.id)).toMatchObject({
      status: 'failed',
      last_error_code: 'recipient_deactivated',
      link_path: null,
    });
    expect(rows.find((r) => r.user_id === tenant.handlerTwo.id)?.status).toBe('sent');
    expect(await mailTo(tenant.handlerOne.email)).toHaveLength(0);
    expect(await mailTo(tenant.handlerTwo.email)).toHaveLength(1);
  });
});
