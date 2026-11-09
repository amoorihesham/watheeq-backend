import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { permissionsOf } from '../core/permissions.ts';
import { login } from './commands/login.ts';
import { hashPassword } from './password.ts';
import { findSessionByHash } from './queries.ts';
import { resumeSession } from './session.ts';
import { hashToken, newToken } from './verification-token.ts';

// A clock the test moves, so idle time can pass without waiting.
let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
const minutesLater = (minutes: number) => new Date(DEMO_INSTANT.getTime() + minutes * 60_000);

const PASSWORD = 'correct-horse-battery';
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `session-${randomUUID()}.sa` });
  const passwordHash = await hashPassword(PASSWORD);
  for (const user of [tenant.gc, tenant.handlerOne]) {
    await t.deps.db
      .updateTable('users')
      .set({ password_hash: passwordHash })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', user.id)
      .execute();
  }
});
beforeEach(() => {
  current = DEMO_INSTANT;
});

const loggedIn = async (email: string) =>
  (await login(t.deps, { email, password: PASSWORD })).sessionId;
const lastSeenOf = async (sessionId: string) =>
  (await findSessionByHash(t.deps.db, hashToken(sessionId)))?.lastSeenAt;

describe('resumeSession', () => {
  it("returns the GC's actor and records the use", async () => {
    const sessionId = await loggedIn(tenant.gc.email);
    current = minutesLater(10);

    const actor = await resumeSession(t.deps, sessionId);

    expect(actor).toEqual({
      tenantId: tenant.tenantId,
      userId: tenant.gc.id,
      roles: ['gc'],
      permissions: permissionsOf(['gc']),
    });
    expect(await lastSeenOf(sessionId)).toEqual(minutesLater(10));
  });

  it('keeps a session alive while it is used, past 30 minutes from login', async () => {
    const sessionId = await loggedIn(tenant.gc.email);

    for (const minute of [20, 40, 60]) {
      current = minutesLater(minute);
      expect(await resumeSession(t.deps, sessionId)).not.toBeNull();
    }
  });

  it('ends a session at minute 31 idle, without recording the late use', async () => {
    const sessionId = await loggedIn(tenant.gc.email);
    current = minutesLater(31);

    expect(await resumeSession(t.deps, sessionId)).toBeNull();
    // Checked before the touch: a touch first would have revived the dead session.
    expect(await lastSeenOf(sessionId)).toEqual(DEMO_INSTANT);
  });

  it('ends a session once its user is deactivated (FR-8.4)', async () => {
    const sessionId = await loggedIn(tenant.handlerOne.email);
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', tenant.handlerOne.id)
      .execute();

    expect(await resumeSession(t.deps, sessionId)).toBeNull();
  });

  it('finds nothing for an ID that never had a session', async () => {
    expect(await resumeSession(t.deps, newToken().token)).toBeNull();
  });

  it("leaves out an outgoing GC's grant once it has ended (FR-8.10)", async () => {
    const sessionId = await loggedIn(tenant.gc.email);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: tenant.gc.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: minutesLater(5),
      })
      .execute();

    current = minutesLater(4);
    expect((await resumeSession(t.deps, sessionId))?.roles).toEqual(['gc', 'outgoing_gc']);
    current = minutesLater(6);
    expect((await resumeSession(t.deps, sessionId))?.roles).toEqual(['gc']);
  });
});
