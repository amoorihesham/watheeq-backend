import { type Permission, permissionsOf, type Role } from '../core/permissions.ts';
import { findSectionIdOf } from '../legal-team/section-membership.ts';
import { deriveTenantLifecycle } from '../organization/core/tenant-lifecycle.ts';
import { accessOfRow } from '../organization/tenant-access.ts';
import type { Db } from '../platform/db/db.ts';
import type { Locale } from '../platform/db/schema.ts';
import { activeRolesOf, findUserWithTenant } from './queries.ts';

/** The contract's `Me`: who is calling, in which tenant, and what they may do. */
export type Me = {
  user: { id: string; name: string; email: string; locale: Locale; timezone: string };
  tenant: {
    id: string;
    name: string;
    /** `active`, `suspended`, or `read_only`; a closed tenant has no sessions, so none is shown. */
    state: 'active' | 'suspended' | 'read_only';
    /** The deletion day (`tenant-lifecycle.ts`), or null when no end is set. */
    deletesOn: string | null;
  };
  roles: Role[];
  permissions: Permission[];
  /** The section the person manages or belongs to now; null when they are in none (FR-1.8). */
  sectionId: string | null;
};

/**
 * The one read behind every `Me` reply (login, `GET /me`, `PATCH /me`).
 * Null when the tenant has no such user, the user was erased and so has no name or email, or the
 * tenant is closed (the deletion day on); none of them can hold a session, so a caller treats null
 * as "not logged in".
 */
export async function getMe(
  db: Db,
  now: Date,
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<Me | null> {
  const user = await findUserWithTenant(db, tenantId, userId);
  if (!user || user.name === null || user.email === null) return null;
  const access = accessOfRow(user, now);
  if (access === 'closed') return null;
  const roles = await activeRolesOf(db, tenantId, userId, now);
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      locale: user.locale,
      timezone: user.time_zone,
    },
    tenant: {
      id: user.tenant_id,
      name: user.tenant_name,
      state: access === 'open' ? 'active' : access,
      deletesOn: deriveTenantLifecycle(
        {
          ready: true,
          suspended: user.suspended,
          endsOn: user.ends_on,
          deletedAt: user.deleted_at,
        },
        now,
      ).deletesOn,
    },
    roles,
    permissions: permissionsOf(roles),
    sectionId: await findSectionIdOf(db, tenantId, userId),
  };
}
