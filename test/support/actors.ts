import type { Actor } from '../../src/core/actor.ts';
import { permissionsOf, type Role } from '../../src/core/permissions.ts';

/** The actor a command receives for this person, with the permissions of the roles given. */
export function testActor(tenantId: string, userId: string, roles: Role[]): Actor {
  return { tenantId, userId, roles, permissions: permissionsOf(roles) };
}
