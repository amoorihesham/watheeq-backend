import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import type { Deps } from '../deps.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import type { OperatorTemplate } from '../notifications/core/operator-email-templates.ts';
import { createMail, type Mail } from '../platform/mail/mail.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createSweep } from './sweep.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const logged: { fields: object; message: string }[] = [];
const log = {
  info: () => {},
  warn: () => {},
  error: (fields: object, message: string) => logged.push({ fields, message }),
};

const minutesAfterStart = (minutes: number) =>
  fixedNow(new Date(DEMO_INSTANT.getTime() + minutes * 60_000));

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `sweep-op-${randomUUID()}.sa` });
});

beforeEach(async () => {
  logged.length = 0;
  await t.deps.db.deleteFrom('outbox_emails').execute();
  await t.deps.db.deleteFrom('operator_outbox_emails').execute();
  await clearMailTo(tenant.gc.email);
});

const unreachableMail = () =>
  createMail({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: 1,
    MAIL_FROM: 'Watheeq <no-reply@watheeq.test>',
  });

function sweepWith(overrides: Partial<Deps>) {
  return createSweep({ ...t.deps, ...overrides }, { log });
}

async function addOperator(status: 'invited' | 'deactivated' = 'invited') {
  const email = `op-${randomUUID()}@watheeq.test`;
  await t.deps.db
    .insertInto('operators')
    .values({
      email,
      name: 'Operator',
      role: 'support',
      status,
      created_at: DEMO_INSTANT,
      deactivated_at: status === 'deactivated' ? DEMO_INSTANT : null,
    })
    .execute();
  const row = await t.deps.db
    .selectFrom('operators')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow();
  await clearMailTo(email);
  return { id: row.id, email };
}

async function queueOperatorEmail(
  operatorId: string,
  template: OperatorTemplate,
  linkPath: string,
) {
  await t.deps.db
    .insertInto('operator_outbox_emails')
    .values({
      operator_id: operatorId,
      template,
      link_path: linkPath,
      next_attempt_at: DEMO_INSTANT,
      created_at: DEMO_INSTANT,
    })
    .execute();
}

function operatorOutbox() {
  return t.deps.db
    .selectFrom('operator_outbox_emails')
    .select(['status', 'attempts', 'next_attempt_at', 'last_error_code', 'link_path', 'sent_at'])
    .orderBy('id')
    .execute();
}

function queueTenantEmail() {
  return t.deps.db.transaction().execute((tx) =>
    queueEmail(
      { db: tx, now: t.deps.now },
      {
        tenantId: tenant.tenantId,
        userId: tenant.gc.id,
        template: 'verify_email',
        linkPath: '/verify-email?token=tenant',
      },
    ),
  );
}

describe('operator emails', () => {
  it.each([
    ['operator_invited', '/enrol?token=abc'],
    ['operator_relink', '/relink?token=abc'],
    ['tenant_deletion_failed', '/tenants/0f8b0f4e-3c1a-4a55-9a2e-1d6f3b2c7a10'],
    ['tenant_deletion_stopped', '/tenants/0f8b0f4e-3c1a-4a55-9a2e-1d6f3b2c7a10'],
  ] as const)(
    '%s is delivered with the link under /operator, in both languages',
    async (template, path) => {
      const operator = await addOperator();
      await queueOperatorEmail(operator.id, template, path);

      await sweepWith({}).tick();

      const [mail, ...rest] = await mailTo(operator.email);
      expect(rest).toEqual([]);
      expect(mail?.text).toContain(`http://localhost:5173/operator${path}`);
      expect(mail?.text).toMatch(/[؀-ۿ]/);
      expect(mail?.text).toMatch(/[A-Za-z]/);
      expect(mail?.subject).toMatch(/[؀-ۿ]/);
      expect(await operatorOutbox()).toEqual([
        expect.objectContaining({ status: 'sent', attempts: 1, link_path: null }),
      ]);
    },
  );

  it('builds the link on the origin of APP_BASE_URL, ignoring a path in it', async () => {
    const operator = await addOperator();
    await queueOperatorEmail(operator.id, 'operator_invited', '/enrol?token=path');

    await sweepWith({
      config: { ...t.deps.config, APP_BASE_URL: 'http://localhost:5173/app/' },
    }).tick();

    const [mail] = await mailTo(operator.email);
    expect(mail?.text).toContain('http://localhost:5173/operator/enrol?token=path');
  });

  it('is retried after a failure and delivered once the server is back', async () => {
    const operator = await addOperator();
    await queueOperatorEmail(operator.id, 'operator_invited', '/enrol?token=back');
    const down = unreachableMail();

    await sweepWith({ mail: down, now: minutesAfterStart(0) }).tick();
    down.close();
    expect(await mailTo(operator.email)).toHaveLength(0);
    expect(await operatorOutbox()).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempts: 1,
        last_error_code: 'ESOCKET',
        next_attempt_at: minutesAfterStart(1)(),
      }),
    ]);

    await sweepWith({ now: minutesAfterStart(1) }).tick();
    await sweepWith({ now: minutesAfterStart(2) }).tick();

    expect(await mailTo(operator.email)).toHaveLength(1);
    expect(await operatorOutbox()).toEqual([
      expect.objectContaining({ status: 'sent', attempts: 2, last_error_code: null }),
    ]);
  });

  it('gives up after 8 attempts like the tenant outbox', async () => {
    const operator = await addOperator();
    await queueOperatorEmail(operator.id, 'operator_relink', '/relink?token=down');
    const down = unreachableMail();
    // Far enough apart that every pass finds the row due.
    for (let pass = 0; pass < 9; pass++) {
      await sweepWith({ mail: down, now: minutesAfterStart(pass * 1000) }).tick();
    }
    down.close();
    expect(await operatorOutbox()).toEqual([
      expect.objectContaining({ status: 'failed', attempts: 8, link_path: null }),
    ]);
  });

  it('is never sent to a deactivated operator', async () => {
    const operator = await addOperator('deactivated');
    await queueOperatorEmail(operator.id, 'operator_relink', '/relink?token=gone');

    await sweepWith({}).tick();

    expect(await mailTo(operator.email)).toHaveLength(0);
    expect(await operatorOutbox()).toEqual([
      expect.objectContaining({
        status: 'failed',
        last_error_code: 'recipient_deactivated',
        link_path: null,
      }),
    ]);
  });
});

describe('the two outboxes are apart', () => {
  it('a throwing operator send does not stop tenant emails, and the reverse', async () => {
    const operator = await addOperator();
    await queueOperatorEmail(operator.id, 'operator_invited', '/enrol?token=iso');
    await queueTenantEmail();
    const real = createMail(t.deps.config);
    const failingFor = (address: string): Mail => ({
      close: () => real.close(),
      send: (message) =>
        message.to === address ? Promise.reject(new Error('boom')) : real.send(message),
    });

    await sweepWith({ mail: failingFor(operator.email) }).tick();
    expect(await mailTo(tenant.gc.email)).toHaveLength(1);
    expect(await mailTo(operator.email)).toHaveLength(0);

    await clearMailTo(tenant.gc.email);
    await t.deps.db.deleteFrom('outbox_emails').execute();
    await queueTenantEmail();
    await sweepWith({ mail: failingFor(tenant.gc.email) }).tick();
    real.close();
    expect(await mailTo(operator.email)).toHaveLength(1);
    expect(await mailTo(tenant.gc.email)).toHaveLength(0);
  });

  describe.each([['operator_outbox_emails'], ['outbox_emails']] as const)(
    'when the %s table cannot be read',
    (broken) => {
      const hidden = `${broken}_hidden`;
      afterAll(async () => {
        await sql`alter table if exists ${sql.table(hidden)} rename to ${sql.table(broken)}`.execute(
          t.ownerDb,
        );
      });

      it('the other outbox is still sent', async () => {
        const operator = await addOperator();
        await queueOperatorEmail(operator.id, 'operator_invited', '/enrol?token=iso2');
        await queueTenantEmail();
        await sql`alter table ${sql.table(broken)} rename to ${sql.table(hidden)}`.execute(
          t.ownerDb,
        );
        try {
          await sweepWith({}).tick();
        } finally {
          await sql`alter table ${sql.table(hidden)} rename to ${sql.table(broken)}`.execute(
            t.ownerDb,
          );
        }
        const tenantCount = (await mailTo(tenant.gc.email)).length;
        const operatorCount = (await mailTo(operator.email)).length;
        expect(
          broken === 'outbox_emails' ? [operatorCount, tenantCount] : [tenantCount, operatorCount],
        ).toEqual([1, 0]);
        expect(logged.map((entry) => entry.message)).toHaveLength(1);
      });
    },
  );
});
