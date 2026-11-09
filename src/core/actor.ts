import type { Permission, Role } from './permissions.ts';

export type Actor = {
  tenantId: string;
  userId: string;
  roles: Role[];
  permissions: Permission[];
};
