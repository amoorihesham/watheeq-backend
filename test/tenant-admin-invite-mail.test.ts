import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { changeTenantAdminInvite } from '../src/organization/commands/change-tenant-admin-invite.ts';
import { resendTenantAdminInvite } from '../src/organization/commands/resend-tenant-admin-invite.ts';
import { createSweep } from '../src/sweep/sweep.ts';
import { useTestDeps } from './support/deps.ts';
import { mailTo } from './support/mailpit.ts';
import { clearOperators } from './support/operators.ts';
import { ACCEPT_PASSWORD, makeInvitedTenant } from './support/tenant-admin-invite.ts';

/**
 * FR-O2.3 as the Tenant-Admin lives it: the sweep sends the invitation, Watheeq fixes the invite,
 * and the email in Mailpit holds the link that works while the first one no longer does.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(() => {
  app = buildApp(t.deps);
});
beforeEach(() => clearOperators(t.ownerUrl));
afterAll(() => app.close());

const accept = (token: string | null) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/accept-invite',
    payload: { token, name: 'Layla', password: ACCEPT_PASSWORD, locale: 'en' },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
const tokenIn = (text = '') =>
  new URL(text.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('token');
const send = () => createSweep(t.deps, { log: silent }).tick();

describe('the Tenant-Admin invite fixes, through the sweep and Mailpit', () => {
  it('a change sends the new address a working link and the old link fails', async () => {
    const made = await makeInvitedTenant(t.deps);
    const owner = { operatorId: made.operator.operatorId, role: 'owner' as const };
    const newAddress = `fixed-${randomUUID()}@${made.domain}`;
    await send();
    const [first, ...none] = await mailTo(made.adminEmail);
    expect(none).toEqual([]);
    const oldToken = tokenIn(first?.text);

    await changeTenantAdminInvite(t.deps, owner, made.tenantId, { adminEmail: newAddress });
    await send();

    const [message, ...others] = await mailTo(newAddress);
    expect(others).toEqual([]);
    const newToken = tokenIn(message?.text);
    expect(newToken).not.toBe(oldToken);
    expect((await mailTo(made.adminEmail)).length).toBe(1);
    const old = await accept(oldToken);
    expect([old.statusCode, old.json().code]).toEqual([400, 'token_invalid']);
    expect((await accept(newToken)).statusCode).toBe(204);
    const second = await accept(newToken);
    expect(second.statusCode).toBe(400);
  });

  it('a change before the first email is sent mails only the new address, with the working link', async () => {
    const made = await makeInvitedTenant(t.deps);
    const owner = { operatorId: made.operator.operatorId, role: 'owner' as const };
    const newAddress = `early-${randomUUID()}@${made.domain}`;

    await changeTenantAdminInvite(t.deps, owner, made.tenantId, { adminEmail: newAddress });
    await send();

    expect(await mailTo(made.adminEmail)).toEqual([]);
    const [message, ...others] = await mailTo(newAddress);
    expect(others).toEqual([]);
    expect((await accept(tokenIn(message?.text))).statusCode).toBe(204);
  });

  it('a resend before the first email is sent leaves one email, with the working link', async () => {
    const made = await makeInvitedTenant(t.deps);
    const owner = { operatorId: made.operator.operatorId, role: 'owner' as const };

    await resendTenantAdminInvite(t.deps, owner, made.tenantId);
    await send();

    const [message, ...others] = await mailTo(made.adminEmail);
    expect(others).toEqual([]);
    expect((await accept(tokenIn(message?.text))).statusCode).toBe(204);
  });

  it('a resend after the first email was sent mails a second link and kills the first', async () => {
    const made = await makeInvitedTenant(t.deps);
    const owner = { operatorId: made.operator.operatorId, role: 'owner' as const };
    await send();
    const [first] = await mailTo(made.adminEmail);

    await resendTenantAdminInvite(t.deps, owner, made.tenantId);
    await send();

    const messages = await mailTo(made.adminEmail);
    expect(messages).toHaveLength(2);
    const oldToken = tokenIn(first?.text);
    const newToken = messages.map((m) => tokenIn(m.text)).find((x) => x !== oldToken);
    expect((await accept(oldToken)).statusCode).toBe(400);
    expect((await accept(newToken ?? null)).statusCode).toBe(204);
  });
});
