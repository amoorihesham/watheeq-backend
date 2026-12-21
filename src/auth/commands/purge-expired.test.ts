import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { purgeOperatorLoginFailures } from '../../operators/commands/purge-expired.ts';
import { ABSOLUTE_MS, IDLE_MS } from '../core/session-expiry.ts';
import { LOGIN_WINDOW_MS } from './login.ts';
import { purgeDeadSessions, purgeLoginFailures } from './purge-expired.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
const ago = (ms: number) => new Date(DEMO_INSTANT.getTime() - ms);

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `purge-${randomUUID()}.sa` });
});

async function session(createdAgoMs: number, seenAgoMs: number) {
  const idHash = randomBytes(32);
  await t.deps.db
    .insertInto('sessions')
    .values({
      id_hash: idHash,
      tenant_id: tenant.tenantId,
      user_id: tenant.gc.id,
      created_at: ago(createdAgoMs),
      last_seen_at: ago(seenAgoMs),
    })
    .execute();
  return idHash;
}

const failure = (agoMs: number) =>
  t.deps.db
    .insertInto('login_failures')
    .values({ email: `f-${randomUUID()}@x.sa`, ip: '10.0.0.1', failed_at: ago(agoMs) })
    .returning('id')
    .executeTakeFirstOrThrow()
    .then((row) => row.id);

const sessionsLeft = async (ids: Buffer[]) =>
  (await t.deps.db.selectFrom('sessions').select('id_hash').where('id_hash', 'in', ids).execute())
    .length;

describe('expired sessions', () => {
  it('deletes idle and too-old sessions and keeps live ones', async () => {
    const idle = await session(IDLE_MS + 1, IDLE_MS);
    const old = await session(ABSOLUTE_MS, 1_000);
    const live = await session(ABSOLUTE_MS - 1, IDLE_MS - 1);

    expect(await purgeDeadSessions(t.deps)).toBeGreaterThanOrEqual(2);

    const left = await t.deps.db
      .selectFrom('sessions')
      .select('id_hash')
      .where('id_hash', 'in', [idle, old, live])
      .execute();
    expect(left.map((row) => row.id_hash)).toEqual([live]);
  });

  it('passes over a row another transaction holds, instead of waiting for it', async () => {
    const held = await session(ABSOLUTE_MS, 0);
    const free = await session(ABSOLUTE_MS, 0);
    const lock = await heldOpen(t.deps.db, (tx) =>
      tx.selectFrom('sessions').select('id_hash').where('id_hash', '=', held).forUpdate().execute(),
    );
    try {
      // Without SKIP LOCKED this waits for the lock, so the race below is lost to the timer.
      const outcome = await Promise.race([
        purgeDeadSessions(t.deps).then(() => 'done'),
        new Promise((resolve) => setTimeout(resolve, 3_000, 'blocked')),
      ]);
      expect(outcome).toBe('done');
      expect(await sessionsLeft([held, free])).toBe(1);
    } finally {
      lock.release();
      await lock.done;
    }
    await purgeDeadSessions(t.deps);
    expect(await sessionsLeft([held])).toBe(0);
  });

  it('deletes operator failures at or past the window and keeps newer ones', async () => {
    const add = (agoMs: number) =>
      t.deps.db
        .insertInto('operator_login_failures')
        .values({ email: `f-${randomUUID()}@x.sa`, ip: '10.0.0.1', failed_at: ago(agoMs) })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((row) => row.id);
    const past = await add(LOGIN_WINDOW_MS);
    const inside = await add(LOGIN_WINDOW_MS - 1_000);

    expect(await purgeOperatorLoginFailures(t.deps)).toBeGreaterThanOrEqual(1);

    const left = await t.deps.db
      .selectFrom('operator_login_failures')
      .select('id')
      .where('id', 'in', [past, inside])
      .execute();
    expect(left.map((row) => row.id)).toEqual([inside]);
  });

  it('two purges at once delete each row exactly once', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => session(ABSOLUTE_MS, 0)));
    const before = await t.deps.db.selectFrom('sessions').select('id_hash').execute();

    const counts = await Promise.all([purgeDeadSessions(t.deps), purgeDeadSessions(t.deps)]);

    expect(counts[0] + counts[1]).toBe(before.length - (await sessionsLeftAll()));
    expect(await sessionsLeft(ids)).toBe(0);
  });
});

const sessionsLeftAll = async () =>
  (await t.deps.db.selectFrom('sessions').select('id_hash').execute()).length;

describe('login counters past their window', () => {
  it('deletes failures at or past the window and keeps newer ones', async () => {
    const past = await failure(LOGIN_WINDOW_MS);
    const inside = await failure(LOGIN_WINDOW_MS - 1_000);

    expect(await purgeLoginFailures(t.deps)).toBeGreaterThanOrEqual(1);

    const left = await t.deps.db
      .selectFrom('login_failures')
      .select('id')
      .where('id', 'in', [past, inside])
      .execute();
    expect(left.map((row) => row.id)).toEqual([inside]);
  });

  it('two purges at once delete each row exactly once', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => failure(LOGIN_WINDOW_MS)));
    const rows = () => t.deps.db.selectFrom('login_failures').select('id').execute();
    const before = (await rows()).length;

    const counts = await Promise.all([purgeLoginFailures(t.deps), purgeLoginFailures(t.deps)]);

    expect(counts[0] + counts[1]).toBe(before - (await rows()).length);
    const left = await t.deps.db
      .selectFrom('login_failures')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    expect(left).toEqual([]);
  });
});
