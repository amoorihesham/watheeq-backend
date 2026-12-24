import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { insertAttachment } from '../attachments/queries.ts';
import type { Deps } from '../deps.ts';
import { queueEmail } from '../notifications/commands/queue-email.ts';
import { withAdvisoryLock } from '../platform/db/advisory-lock.ts';
import { createDb } from '../platform/db/db.ts';
import { createMail, type Mail } from '../platform/mail/mail.ts';
import { s3 } from '../platform/storage/s3.ts';
import { randomKey } from '../platform/storage/upload.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createSweep, SWEEP_LOCK_KEY } from './sweep.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const logged: { fields: object; message: string }[] = [];
const warned: { fields: object; message: string }[] = [];
const log = {
  info: () => {},
  warn: (fields: object, message: string) => warned.push({ fields, message }),
  error: (fields: object, message: string) => logged.push({ fields, message }),
};

const minutesAfterStart = (minutes: number) =>
  fixedNow(new Date(DEMO_INSTANT.getTime() + minutes * 60_000));

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `sweep-${randomUUID()}.sa` });
});

beforeEach(async () => {
  logged.length = 0;
  warned.length = 0;
  await t.deps.db.deleteFrom('outbox_emails').execute();
  await Promise.all(
    [tenant.gc, tenant.handlerOne, tenant.handlerTwo].map((user) => clearMailTo(user.email)),
  );
});

function queue(
  userId: string,
  linkPath: string,
  template: 'verify_email' | 'account_exists' = 'verify_email',
) {
  return t.deps.db
    .transaction()
    .execute((tx) =>
      queueEmail(
        { db: tx, now: t.deps.now },
        { tenantId: tenant.tenantId, userId, template, linkPath },
      ),
    );
}

function outbox() {
  return t.deps.db
    .selectFrom('outbox_emails')
    .select(['status', 'attempts', 'next_attempt_at', 'last_error_code', 'link_path', 'sent_at'])
    .orderBy('id')
    .execute();
}

/** An SMTP server that is not there: nothing listens on port 1, so every send is refused. */
const unreachableMail = () =>
  createMail({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: 1,
    MAIL_FROM: 'Watheeq <no-reply@watheeq.test>',
  });

function sweepWith(overrides: Partial<Deps>) {
  return createSweep({ ...t.deps, ...overrides }, { log });
}

describe('the sweep sends each email once', () => {
  it('sends a queued email to Mailpit in the recipient language, and clears its link', async () => {
    await queue(tenant.gc.id, '/verify-email?token=abc');

    expect(await sweepWith({}).tick()).toEqual({ ran: true });

    const [email] = await mailTo(tenant.gc.email);
    expect(email?.text).toContain('http://localhost:5173/verify-email?token=abc');
    // The seeded users read Arabic by default.
    expect(email?.text).toMatch(/[؀-ۿ]/);
    expect(await outbox()).toEqual([
      expect.objectContaining({
        status: 'sent',
        attempts: 1,
        link_path: null,
        sent_at: DEMO_INSTANT,
      }),
    ]);
  });

  it('sends request_accepted with the reference it reads from the request when it sends', async () => {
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

    await sweepWith({}).tick();

    const [email] = await mailTo(request.requester.email);
    expect(email?.subject).toContain(request.reference);
    expect(email?.text).toContain(request.reference);
    expect(email?.text).toContain(`http://localhost:5173/requests/${request.id}`);
    // The requester's subject line and text are not in it (NFR-2).
    expect(`${email?.subject}\n${email?.text}`).not.toContain('Overtime');
    expect(await outbox()).toEqual([expect.objectContaining({ status: 'sent', link_path: null })]);
  });

  it('two loops running at once send every email exactly once', async () => {
    const otherInstance = createDb({ DATABASE_URL: t.url });
    try {
      const links = Array.from({ length: 10 }, (_, n) => `/verify-email?token=once-${n}`);
      for (const link of links) await queue(tenant.gc.id, link);
      // The first loop is held inside its first send, so the second certainly starts while it runs.
      const real = createMail(t.deps.config);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstSend: () => void = () => {};
      const sending = new Promise<void>((resolve) => {
        firstSend = resolve;
      });
      const heldMail: Mail = {
        close: () => real.close(),
        send: async (message) => {
          firstSend();
          await gate;
          return real.send(message);
        },
      };

      const first = sweepWith({ mail: heldMail }).tick();
      await sending;
      const second = await sweepWith({ db: otherInstance }).tick();
      release();

      expect(second).toEqual({ ran: false });
      expect(await first).toEqual({ ran: true });
      real.close();
      const sent = (await mailTo(tenant.gc.email)).map((email) => email.text);
      for (const link of links) {
        expect(
          sent.filter((text) => text.includes(link)),
          link,
        ).toHaveLength(1);
      }
      expect(sent).toHaveLength(links.length);
    } finally {
      await otherInstance.destroy();
    }
  });

  it('a loop that finds the lock taken does nothing', async () => {
    await queue(tenant.gc.id, '/verify-email?token=locked');

    const result = await withAdvisoryLock(t.deps.db, SWEEP_LOCK_KEY, async () => {
      expect(await sweepWith({}).tick()).toEqual({ ran: false });
    });

    expect(result).toEqual({ ran: true });
    expect(await mailTo(tenant.gc.email)).toHaveLength(0);
    expect((await outbox())[0]?.status).toBe('pending');
  });
});

describe('a pass that loses its lock', () => {
  /** Ends the backend that holds the sweep's lock, as a database restart or a network drop does. */
  async function dropLockConnection() {
    const { rows } = await sql<{ ended: boolean }>`
      SELECT pg_terminate_backend(l.pid, 5000) AS ended FROM pg_locks l
       WHERE l.locktype = 'advisory' AND l.granted AND l.objid = ${SWEEP_LOCK_KEY}
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `.execute(t.deps.db);
    expect(rows).toEqual([{ ended: true }]);
  }

  it('finishes the email in progress, leaves the rest, and the next pass does them', async () => {
    await queue(tenant.gc.id, '/verify-email?token=lost-1');
    await queue(tenant.gc.id, '/verify-email?token=lost-2');
    // Work of the last step, so a pass that only left the email step early would still do it.
    const failure = await t.deps.db
      .insertInto('login_failures')
      .values({
        email: 'lost@x.sa',
        ip: '10.9.9.8',
        failed_at: new Date(DEMO_INSTANT.getTime() - 16 * 60_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const oldFailures = () =>
      t.deps.db.selectFrom('login_failures').select('id').where('id', '=', failure.id).execute();
    const real = createMail(t.deps.config);
    let sends = 0;
    const mail: Mail = {
      close: () => real.close(),
      send: async (message) => {
        sends += 1;
        if (sends === 1) await dropLockConnection();
        return real.send(message);
      },
    };

    expect(await sweepWith({ mail }).tick()).toEqual({ ran: true });

    expect((await outbox()).map((email) => email.status)).toEqual(['sent', 'pending']);
    expect(await oldFailures()).toHaveLength(1);
    expect(warned.map((entry) => entry.message)).toEqual([
      'sweep: the pass lost its lock and stopped; the next pass does the rest',
    ]);
    expect(logged).toEqual([]);

    expect(await sweepWith({ mail }).tick()).toEqual({ ran: true });

    expect((await outbox()).map((email) => email.status)).toEqual(['sent', 'sent']);
    expect(sends).toBe(2);
    expect(await oldFailures()).toHaveLength(0);
    real.close();
  });
});

describe('a failing SMTP server', () => {
  // Written out by hand: the waits after attempts 1 to 7 are 1, 5, 15, 60, 180, 360, 720 minutes.
  const waits = [1, 5, 15, 60, 180, 360, 720];

  it('is retried on the growing schedule and given up on after 8 attempts', async () => {
    await queue(tenant.gc.id, '/verify-email?token=down');
    const mail = unreachableMail();
    let minute = 0;

    for (const [index, wait] of waits.entries()) {
      await sweepWith({ mail, now: minutesAfterStart(minute) }).tick();
      expect(await outbox(), `after attempt ${index + 1}`).toEqual([
        expect.objectContaining({
          status: 'pending',
          attempts: index + 1,
          last_error_code: 'ESOCKET',
          next_attempt_at: minutesAfterStart(minute + wait)(),
        }),
      ]);

      // One minute before it is due, a pass leaves it alone.
      await sweepWith({ mail, now: minutesAfterStart(minute + wait - 1) }).tick();
      expect((await outbox())[0]?.attempts).toBe(index + 1);
      minute += wait;
    }

    await sweepWith({ mail, now: minutesAfterStart(minute) }).tick();
    mail.close();

    expect(await outbox()).toEqual([
      expect.objectContaining({
        status: 'failed',
        attempts: 8,
        last_error_code: 'ESOCKET',
        link_path: null,
      }),
    ]);
    // Failed is final: later passes never touch it.
    await sweepWith({ now: minutesAfterStart(minute + 10_000) }).tick();
    expect((await outbox())[0]?.attempts).toBe(8);
  });

  it('delivers on the retry once the server is back, and only once', async () => {
    await queue(tenant.gc.id, '/verify-email?token=back');
    const down = unreachableMail();

    await sweepWith({ mail: down, now: minutesAfterStart(0) }).tick();
    down.close();
    expect(await mailTo(tenant.gc.email)).toHaveLength(0);

    await sweepWith({ now: minutesAfterStart(1) }).tick();
    await sweepWith({ now: minutesAfterStart(2) }).tick();

    expect(await mailTo(tenant.gc.email)).toHaveLength(1);
    expect(await outbox()).toEqual([
      expect.objectContaining({ status: 'sent', attempts: 2, last_error_code: null }),
    ]);
  });
});

describe('one failing email', () => {
  it('does not stop the others, and is logged and tried again next pass', async () => {
    await queue(tenant.gc.id, '/verify-email?token=poison');
    await queue(tenant.handlerOne.id, '/verify-email?token=fine-1');
    await queue(tenant.handlerTwo.id, '/verify-email?token=fine-2');
    const real = createMail(t.deps.config);
    // A defect in our own code, not an SMTP refusal: only the sweep's per-item catch can contain it.
    const mail: Mail = {
      close: () => real.close(),
      send: (message) =>
        message.to === tenant.gc.email ? Promise.reject(new Error('boom')) : real.send(message),
    };

    await sweepWith({ mail }).tick();
    real.close();

    expect(await mailTo(tenant.handlerOne.email)).toHaveLength(1);
    expect(await mailTo(tenant.handlerTwo.email)).toHaveLength(1);
    expect(await mailTo(tenant.gc.email)).toHaveLength(0);
    expect(await outbox()).toEqual([
      expect.objectContaining({ status: 'pending', attempts: 0 }),
      expect.objectContaining({ status: 'sent' }),
      expect.objectContaining({ status: 'sent' }),
    ]);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.message).toBe('sweep: sending an email failed');
    expect(JSON.stringify(logged)).not.toContain(tenant.gc.email);
  });

  it('is marked failed, not retried, when its recipient was erased', async () => {
    await queue(tenant.handlerTwo.id, '/verify-email?token=erased');
    await t.deps.db
      .updateTable('users')
      .set({ email: null, name: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('id', '=', tenant.handlerTwo.id)
      .execute();

    await sweepWith({}).tick();

    expect(await outbox()).toEqual([
      expect.objectContaining({ status: 'failed', last_error_code: 'recipient_erased' }),
    ]);
  });
});

describe('the sweep cleans up', () => {
  it('removes each kind in one pass, and a storage outage leaves the upload for the next pass', async () => {
    const aged = (ms: number) => new Date(DEMO_INSTANT.getTime() - ms);
    const dead = await t.deps.db
      .insertInto('sessions')
      .values({
        id_hash: randomBytes(32),
        tenant_id: tenant.tenantId,
        user_id: tenant.gc.id,
        created_at: aged(13 * 3_600_000),
        last_seen_at: aged(13 * 3_600_000),
      })
      .returning('id_hash')
      .executeTakeFirstOrThrow();
    const failure = await t.deps.db
      .insertInto('login_failures')
      .values({ email: 'old@x.sa', ip: '10.9.9.9', failed_at: aged(16 * 60_000) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const storageKey = randomKey(`attachments/${tenant.tenantId}`);
    const stale = await insertAttachment(t.deps.db, {
      tenantId: tenant.tenantId,
      uploadedBy: tenant.gc.id,
      filename: 'a.pdf',
      contentType: 'application/pdf',
      sizeBytes: 8,
      storageKey,
      uploadedAt: aged(25 * 3_600_000),
    });
    const uploadLeft = async () =>
      (await t.deps.db.selectFrom('attachments').select('id').where('id', '=', stale.id).execute())
        .length;

    // Nothing listens on port 1, so every delete is refused.
    await sweepWith({
      storage: s3({ ...t.deps.config, S3_ENDPOINT: 'http://127.0.0.1:1' }),
    }).tick();

    expect(await uploadLeft()).toBe(1);
    expect(logged.map((entry) => entry.message)).toEqual(['sweep: removing a stale upload failed']);
    expect(JSON.stringify(logged)).not.toContain(storageKey);
    const gone = await Promise.all([
      t.deps.db
        .selectFrom('sessions')
        .select('id_hash')
        .where('id_hash', '=', dead.id_hash)
        .execute(),
      t.deps.db.selectFrom('login_failures').select('id').where('id', '=', failure.id).execute(),
    ]);
    expect(gone).toEqual([[], []]);

    await sweepWith({}).tick();
    expect(await uploadLeft()).toBe(0);
  });
});

describe('start and stop', () => {
  let sweep: ReturnType<typeof sweepWith>;
  afterAll(() => sweep?.stop());

  it('start runs a pass at once, and stop waits for it to finish', async () => {
    await queue(tenant.gc.id, '/verify-email?token=timer');
    sweep = sweepWith({});

    sweep.start();
    await sweep.stop();

    expect(await mailTo(tenant.gc.email)).toHaveLength(1);
  });

  it('runs the next pass after SWEEP_INTERVAL_MS, so a short interval delivers within seconds', async () => {
    const delivered = (count: number) =>
      vi.waitFor(async () => expect(await mailTo(tenant.gc.email)).toHaveLength(count), {
        timeout: 3_000,
        interval: 100,
      });
    await queue(tenant.gc.id, '/verify-email?token=first-pass');
    sweep = sweepWith({ config: { ...t.deps.config, SWEEP_INTERVAL_MS: 100 } });

    sweep.start();
    // Once the first pass has sent its email, it has already read the due emails, so the one
    // queued now can only be sent by a later pass: with the 60-second default, not within 3 s.
    await delivered(1);
    await queue(tenant.gc.id, '/verify-email?token=next-pass');

    await delivered(2);
    await sweep.stop();
  });
});

describe('the sweep fires escalations', () => {
  it('fires due levels before the emails, so the breach email goes out in the same pass, and logs the duration', async () => {
    // Its own tenant, so its GC's mailbox and notifications hold only what this pass sent.
    const own = await makeTenant(t.deps, { domain: `sweep-esc-${randomUUID()}.sa` });
    const request = await submitRequest(t.deps, own, 'Noura');
    const infos: { fields: object; message: string }[] = [];
    const sweep = createSweep(
      // Three days after submission: past 70% and past the notice deadline (Monday 09:00 Riyadh).
      { ...t.deps, now: minutesAfterStart(3 * 24 * 60) },
      { log: { ...log, info: (fields, message) => infos.push({ fields, message }) } },
    );

    expect(await sweep.tick()).toEqual({ ran: true });

    const notifications = await t.deps.db
      .selectFrom('notifications')
      .select(['user_id', 'kind'])
      .where('tenant_id', '=', own.tenantId)
      .where('request_id', '=', request.id)
      .orderBy('kind')
      .execute();
    expect(notifications).toEqual([
      { user_id: own.gc.id, kind: 'notice_at_risk' },
      { user_id: own.gc.id, kind: 'notice_breached' },
    ]);
    const [email] = await mailTo(own.gc.email);
    expect(email?.subject).toContain(request.reference);
    expect(email?.text).toContain(`http://localhost:5173/requests/${request.id}`);

    expect(logged).toEqual([]);
    expect(infos).toContainEqual({
      fields: expect.objectContaining({
        fired: expect.any(Number),
        durationMs: expect.any(Number),
      }),
      message: 'sweep: escalations',
    });
    await clearMailTo(own.gc.email);
  });

  it('does not stop the others when one request fails, and logs it', async () => {
    const failing = await makeTenant(t.deps, { domain: `sweep-esc-${randomUUID()}.sa` });
    const fine = await makeTenant(t.deps, { domain: `sweep-esc-${randomUUID()}.sa` });
    const failingRequest = await submitRequest(t.deps, failing, 'Layla');
    const fineRequest = await submitRequest(t.deps, fine, 'Salma');
    const notificationsOf = (tenantId: string) =>
      t.deps.db
        .selectFrom('notifications')
        .select('kind')
        .where('tenant_id', '=', tenantId)
        .orderBy('kind')
        .execute();

    // A defect in one tenant's write, as the rollback test does it: only the per-request catch
    // can contain it. The trigger is keyed on the tenant, so the other tenant's write is untouched.
    await sql`
      create function fail_escalation_notification() returns trigger language plpgsql as
      $$ begin
        if new.tenant_id::text = ${sql.lit(failing.tenantId)} then
          raise exception 'notification refused for the test';
        end if;
        return new;
      end $$
    `.execute(t.ownerDb);
    await sql`
      create trigger fail_escalation_notification before insert on notifications
      for each row execute function fail_escalation_notification()
    `.execute(t.ownerDb);
    try {
      await createSweep({ ...t.deps, now: minutesAfterStart(3 * 24 * 60) }, { log }).tick();
    } finally {
      await sql`drop trigger fail_escalation_notification on notifications`.execute(t.ownerDb);
      await sql`drop function fail_escalation_notification()`.execute(t.ownerDb);
    }

    expect(await notificationsOf(fine.tenantId)).toEqual([
      { kind: 'notice_at_risk' },
      { kind: 'notice_breached' },
    ]);
    expect(await notificationsOf(failing.tenantId)).toEqual([]);
    expect(logged).toContainEqual({
      fields: expect.objectContaining({
        requestId: failingRequest.id,
        tenantId: failing.tenantId,
      }),
      message: 'sweep: firing escalations failed',
    });
    expect(logged.map((entry) => entry.fields)).not.toContainEqual(
      expect.objectContaining({ requestId: fineRequest.id }),
    );
    await clearMailTo(fine.gc.email);
  });

  it('logs the pass at warn when it takes over one second, at info otherwise', async () => {
    const warns: { fields: object; message: string }[] = [];
    const infos: { fields: object; message: string }[] = [];
    // The pass reads the clock twice: when it starts and when it ends. The test owns this clock,
    // so nothing else reading `performance.now` can take a value and a loaded CI machine cannot
    // make the first pass slow.
    const readings: number[] = [];
    const sweep = createSweep(t.deps, {
      log: {
        ...log,
        info: (fields, message) => infos.push({ fields, message }),
        warn: (fields, message) => warns.push({ fields, message }),
      },
      elapsedClock: () => readings.shift() ?? Number.NaN,
    });
    const escalations = (entries: { message: string }[]) =>
      entries.filter((entry) => entry.message === 'sweep: escalations');

    readings.push(1_000, 1_010);
    await sweep.tick();
    expect(escalations(infos)).toHaveLength(1);
    expect(escalations(warns)).toHaveLength(0);

    readings.push(1_000, 2_001);
    await sweep.tick();
    expect(escalations(infos)).toHaveLength(1);
    expect(escalations(warns)).toEqual([
      { fields: expect.objectContaining({ durationMs: 1_001 }), message: 'sweep: escalations' },
    ]);
  });
});
