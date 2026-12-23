/**
 * The event for a tenant-level change by Watheeq, written to the tenant's record of changes and
 * to the operator record with the same keys. A tenant's name and domain are not personal data
 * (ADR 0005), so they may sit in `data`; no person's name or address may.
 */
export type TenantEvent = {
  action: string;
  targetType: 'tenant';
  targetId: string;
  data: { [key: string]: string | number | null };
};

/** `domain` is the first domain, null when the tenant was created without one. */
export function tenantCreated(tenant: {
  id: string;
  name: string;
  domain: string | null;
}): TenantEvent {
  return {
    action: 'tenant.created',
    targetType: 'tenant',
    targetId: tenant.id,
    data: { name: tenant.name, domain: tenant.domain },
  };
}

export function tenantRenamed(tenant: {
  id: string;
  fromName: string;
  toName: string;
}): TenantEvent {
  return {
    action: 'tenant.renamed',
    targetType: 'tenant',
    targetId: tenant.id,
    data: { fromName: tenant.fromName, toName: tenant.toName },
  };
}

export function tenantSuspended(tenant: { id: string }): TenantEvent {
  return { action: 'tenant.suspended', targetType: 'tenant', targetId: tenant.id, data: {} };
}

export function tenantResumed(tenant: { id: string }): TenantEvent {
  return { action: 'tenant.resumed', targetType: 'tenant', targetId: tenant.id, data: {} };
}

/** `count` only: a contact's name and address are in neither record (ADR 0005). */
export function tenantContactsSet(tenant: { id: string; count: number }): TenantEvent {
  return {
    action: 'tenant.contacts_set',
    targetType: 'tenant',
    targetId: tenant.id,
    data: { count: tenant.count },
  };
}

/** `endsOn` is a `YYYY-MM-DD` date, not personal data. */
export function tenantEndSet(tenant: { id: string; endsOn: string }): TenantEvent {
  return {
    action: 'tenant.end_set',
    targetType: 'tenant',
    targetId: tenant.id,
    data: { endsOn: tenant.endsOn },
  };
}

export function tenantEndCancelled(tenant: { id: string }): TenantEvent {
  return { action: 'tenant.end_cancelled', targetType: 'tenant', targetId: tenant.id, data: {} };
}
