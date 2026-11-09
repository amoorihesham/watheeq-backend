import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { hashPassword } from '../password.ts';
import { findSessionByHash } from '../queries.ts';
import { hashToken, newToken } from '../verification-token.ts';
import { login } from './login.ts';
import { logout } from './logout.ts';

const t = useTestDeps();
const PASSWORD = 'correct-horse-battery';
let email: string;

beforeAll(async () => {
  const tenant = await makeTenant(t.deps, { domain: `logout-${randomUUID()}.sa` });
  email = tenant.gc.email;
  await t.deps.db
    .updateTable('users')
    .set({ password_hash: await hashPassword(PASSWORD) })
    .where('tenant_id', '=', tenant.tenantId)
    .where('id', '=', tenant.gc.id)
    .execute();
});

/** A real session, started through the login command. */
const loggedIn = async () => (await login(t.deps, { email, password: PASSWORD })).sessionId;
const sessionOf = (sessionId: string) => findSessionByHash(t.deps.db, hashToken(sessionId));

describe('logout', () => {
  it('ends the session', async () => {
    const sessionId = await loggedIn();

    await logout(t.deps, { sessionId });

    expect(await sessionOf(sessionId)).toBeNull();
  });

  it("leaves the same user's other sessions running, so one device logs out alone", async () => {
    const laptop = await loggedIn();
    const phone = await loggedIn();

    await logout(t.deps, { sessionId: laptop });

    expect(await sessionOf(laptop)).toBeNull();
    expect(await sessionOf(phone)).not.toBeNull();
  });

  it('accepts an ID that never had a session', async () => {
    await expect(logout(t.deps, { sessionId: newToken().token })).resolves.toBeUndefined();
  });

  it('accepts the same session twice, as two tabs logging out at once would', async () => {
    const sessionId = await loggedIn();

    await logout(t.deps, { sessionId });
    await expect(logout(t.deps, { sessionId })).resolves.toBeUndefined();
  });
});
