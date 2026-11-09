import { type Permission, permissionsOf, type Role } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type { Locale } from '../platform/db/schema.ts';
import { activeRolesOf, findUserWithTenant } from './queries.ts';

/** The contract's `Me`: who is calling, in which tenant, and what they may do. */
export type Me = {
  user: { id: string; name: string; email: string; locale: Locale };
  tenant: { id: string; name: string };
  roles: Role[];
  permissions: Permission[];
  /** Null until sections exist (FR-1.8); see the phase 1 notes. */
  sectionId: string | null;
};

/**
 * The one read behind every `Me` reply (login, `GET /me`, `PATCH /me`).
 * Null when the tenant has no such user, or the user was erased and so has no name or email;
 * neither can hold a session, so a caller treats null as "not logged in".
 */
export async function getMe(
  db: Db,
  now: Date,
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<Me | null> {
  const user = await findUserWithTenant(db, tenantId, userId);
  if (!user || user.name === null || user.email === null) return null;
  const roles = await activeRolesOf(db, tenantId, userId, now);
  return {
    user: { id: user.id, name: user.name, email: user.email, locale: user.locale },
    tenant: { id: user.tenant_id, name: user.tenant_name },
    roles,
    permissions: permissionsOf(roles),
    sectionId: null,
  };
}
