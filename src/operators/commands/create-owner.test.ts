import { spawnSync } from 'node:child_process';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, localEnv, useTestDeps } from '../../../test/support/deps.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { lockFirstOwnerCreation } from '../queries.ts';
import { createFirstOwner } from './create-owner.ts';

const t = useTestDeps();

async function counts() {
  const { db } = t.deps;
  const n = async (
    table: 'operators' | 'operator_links' | 'operator_outbox_emails' | 'operator_events',
  ) =>
    Number(
      (await db.selectFrom(table).select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow())
        .n,
    );
  return [
    await n('operators'),
    await n('operator_links'),
    await n('operator_outbox_emails'),
    await n('operator_events'),
  ];
}

/** Each test starts with no operators; the append-only trigger is lifted only for this clean-up. */
async function clearOperators() {
  const { db } = t.deps;
  await db.transaction().execute(async (tx) => {
    await sql`ALTER TABLE operator_events DISABLE TRIGGER operator_events_append_only`.execute(tx);
    await tx.deleteFrom('operator_events').execute();
    await sql`ALTER TABLE operator_events ENABLE TRIGGER operator_events_append_only`.execute(tx);
    await tx.deleteFrom('operator_outbox_emails').execute();
    await tx.deleteFrom('operator_links').execute();
    await tx.deleteFrom('operators').execute();
  });
}

describe('createFirstOwner', () => {
  it('creates an invited Owner with a hashed enrol link, an email, and an event with no actor', async () => {
    await clearOperators();
    const { db } = t.deps;
    const result = await createFirstOwner(t.deps, { email: 'amr@watheeq.sa', name: 'Amr' });
    if (!result.created) throw new Error('expected an Owner');

    const owner = await db.selectFrom('operators').selectAll().executeTakeFirstOrThrow();
    expect(owner).toMatchObject({
      id: result.operatorId,
      email: 'amr@watheeq.sa',
      role: 'owner',
      status: 'invited',
      password_hash: null,
    });

    const link = await db.selectFrom('operator_links').selectAll().executeTakeFirstOrThrow();
    expect(link.purpose).toBe('enrol');
    expect(link.expires_at).toEqual(new Date(DEMO_INSTANT.getTime() + 7 * 24 * 3_600_000));

    const email = await db
      .selectFrom('operator_outbox_emails')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(email).toMatchObject({
      operator_id: result.operatorId,
      template: 'operator_invited',
      status: 'pending',
    });
    const token = new URL(email.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
    expect(new URL(email.link_path ?? '', 'http://x').pathname).toBe('/enrol');
    expect(hashToken(token).equals(link.token_hash)).toBe(true);

    const event = await db.selectFrom('operator_events').selectAll().executeTakeFirstOrThrow();
    expect(event).toMatchObject({
      operator_id: null,
      action: 'operator.created',
      tenant_id: null,
      target_type: 'operator',
      target_id: result.operatorId,
    });
  });

  it('refuses a second run without writing', async () => {
    await clearOperators();
    await createFirstOwner(t.deps, { email: 'amr@watheeq.sa', name: 'Amr' });
    const before = await counts();
    const second = await createFirstOwner(t.deps, { email: 'other@watheeq.sa', name: 'Other' });
    expect(second).toEqual({ created: false, reason: 'owner_exists' });
    expect(await counts()).toEqual(before);
  });

  it('refuses while a deactivated or invited Owner exists, whatever the status', async () => {
    await clearOperators();
    await t.deps.db
      .insertInto('operators')
      .values({
        email: 'old@watheeq.sa',
        name: 'Old',
        role: 'owner',
        status: 'deactivated',
        created_at: DEMO_INSTANT,
        deactivated_at: DEMO_INSTANT,
      })
      .execute();
    const result = await createFirstOwner(t.deps, { email: 'new@watheeq.sa', name: 'New' });
    expect(result).toEqual({ created: false, reason: 'owner_exists' });
  });

  it('says email_taken for an existing non-Owner with that email, and writes nothing', async () => {
    await clearOperators();
    await t.deps.db
      .insertInto('operators')
      .values({ email: 'reem@watheeq.sa', name: 'Reem', role: 'support', created_at: DEMO_INSTANT })
      .execute();
    const before = await counts();
    const result = await createFirstOwner(t.deps, { email: 'reem@watheeq.sa', name: 'Reem' });
    expect(result).toEqual({ created: false, reason: 'email_taken' });
    expect(await counts()).toEqual(before);
  });

  it('waits for a run in progress and then sees its Owner (guard: the creation lock)', async () => {
    await clearOperators();
    const { db } = t.deps;
    let run: Promise<unknown> = Promise.resolve();
    await db.transaction().execute(async (first) => {
      await lockFirstOwnerCreation(first);
      run = createFirstOwner(t.deps, { email: 'b@watheeq.sa', name: 'B' });
      // The second run must be parked on the lock, not past its check; poll until it is.
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        const { rows } = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`.execute(
          first,
        );
        waiting = (rows[0]?.n ?? 0) > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await first
        .insertInto('operators')
        .values({ email: 'a@watheeq.sa', name: 'A', role: 'owner', created_at: DEMO_INSTANT })
        .execute();
    });
    expect(await run).toEqual({ created: false, reason: 'owner_exists' });
    expect((await counts())[0]).toBe(1);
  });

  it('ends with exactly one Owner when two runs start at once', async () => {
    await clearOperators();
    const results = await Promise.all([
      createFirstOwner(t.deps, { email: 'a@watheeq.sa', name: 'A' }),
      createFirstOwner(t.deps, { email: 'b@watheeq.sa', name: 'B' }),
    ]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.filter((r) => !r.created)).toEqual([{ created: false, reason: 'owner_exists' }]);
    expect(await counts()).toEqual([1, 1, 1, 1]);
  });
});

describe('pnpm operator:create-owner', () => {
  function run(...args: string[]) {
    return spawnSync(process.execPath, ['src/scripts/create-owner.ts', ...args], {
      encoding: 'utf8',
      env: { ...localEnv, NODE_ENV: 'test', DATABASE_URL: t.url },
    });
  }

  it('prints the invited email and no token, and refuses a second run', async () => {
    await clearOperators();
    const first = run('Amr@Watheeq.sa', 'Amr Hesham');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('amr@watheeq.sa');

    const email = await t.deps.db
      .selectFrom('operator_outbox_emails')
      .select('link_path')
      .executeTakeFirstOrThrow();
    const token = new URL(email.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
    expect(token).not.toBe('');
    expect(first.stdout + first.stderr).not.toContain(token);

    const second = run('b@watheeq.sa', 'B');
    expect(second.status).toBe(1);
    expect(second.stdout + second.stderr).not.toContain(token);
    expect((await counts())[0]).toBe(1);
  });

  it('rejects an invalid email or name before touching the database', async () => {
    await clearOperators();
    expect(run('not-an-email', 'Amr').status).toBe(2);
    expect(run('amr@watheeq.sa', '').status).toBe(2);
    expect(await counts()).toEqual([0, 0, 0, 0]);
  });
});
