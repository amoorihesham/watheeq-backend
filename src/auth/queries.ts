import type { Db } from '../platform/db/db.ts';
import type { Locale } from '../platform/db/schema.ts';

/**
 * Sign-up and verification start from an email or a token, before anyone knows the tenant, so
 * three functions here search system-wide instead of taking `tenantId` (codebase.md section 7).
 * Each one searches a value the schema makes unique system-wide (a domain, an email, a token hash),
 * so it finds at most one tenant's row, and every query after it is scoped to that tenant.
 */

/** The tenant a domain belongs to, if any. System-wide: domains are unique across tenants. */
export async function findTenantIdByDomain(db: Db, domain: string): Promise<string | null> {
  const row = await db
    .selectFrom('email_domains')
    .select('tenant_id')
    .where('domain', '=', domain)
    .executeTakeFirst();
  return row?.tenant_id ?? null;
}

/** The account holding an email, if any. System-wide: emails are unique across tenants. */
export async function findUserByEmail(db: Db, email: string) {
  const row = await db
    .selectFrom('users')
    .select(['tenant_id', 'id'])
    .where('email', '=', email)
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.id } : null;
}

/**
 * A new requester waiting for email verification, with the requester role granted by the system.
 * Returns null when the email already has an account, including one created by a sign-up
 * running at the same instant: the unique index decides, so two sign-ups can never both win.
 */
export async function insertPendingRequester(
  db: Db,
  tenantId: string,
  user: { email: string; name: string; locale: Locale; passwordHash: string },
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: user.email,
      name: user.name,
      locale: user.locale,
      password_hash: user.passwordHash,
      status: 'pending_verification',
      created_at: at,
    })
    .onConflict((conflict) => conflict.column('email').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  await db
    .insertInto('role_grants')
    .values({ tenant_id: tenantId, user_id: row.id, role: 'requester', granted_at: at })
    .execute();
  return row.id;
}

export async function insertEmailVerification(
  db: Db,
  verification: {
    tenantId: string;
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    at: Date;
  },
) {
  await db
    .insertInto('email_verifications')
    .values({
      tenant_id: verification.tenantId,
      user_id: verification.userId,
      token_hash: verification.tokenHash,
      expires_at: verification.expiresAt,
      created_at: verification.at,
    })
    .execute();
}

/**
 * Deletes the verification a token belongs to, if it has not expired, and says whose it was.
 * System-wide: the token is what identifies the tenant. Deleting in the same statement that finds
 * it is what makes a link work once: of two uses at the same instant, only one gets the row back.
 */
export async function takeEmailVerification(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .deleteFrom('email_verifications')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .returning(['tenant_id', 'user_id'])
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/** Activates an account still waiting for verification; false when it is in any other state. */
export async function activatePendingUser(
  db: Db,
  tenantId: string,
  userId: string,
): Promise<boolean> {
  const result = await db
    .updateTable('users')
    .set({ status: 'active' })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'pending_verification')
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}
