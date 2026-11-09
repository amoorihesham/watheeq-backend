import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { verifyNothing, verifyPassword } from '../password.ts';
import { findLoginAccount, insertSession } from '../queries.ts';
import { newToken } from '../verification-token.ts';

export type LoginInput = { email: string; password: string };

export async function login(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: { email: string; password: string },
): Promise<{ sessionId: string; tenantId: string; userId: string }> {
  const lowerEmail = input.email.toLowerCase();
  const account = await findLoginAccount(db, lowerEmail);
  if (!account || account.passwordHash == null) {
    await verifyNothing();
    throw new Refusal('unauthenticated', 'invalid_credentials');
  }

  const passwordOk = await verifyPassword(input.password, account.passwordHash);
  if (!passwordOk) throw new Refusal('unauthenticated', 'invalid_credentials');

  if (account.status === 'pending_verification')
    throw new Refusal('forbidden', 'email_not_verified');
  if (account.status !== 'active') throw new Refusal('unauthenticated', 'invalid_credentials');

  const { hash, token } = newToken();
  await insertSession(db, {
    idHash: hash,
    userId: account.userId,
    tenantId: account.tenantId,
    at: now(),
  });

  return { sessionId: token, tenantId: account.tenantId, userId: account.userId };
}
