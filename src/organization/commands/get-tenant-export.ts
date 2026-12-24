import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { EXPORT_LINK_SECONDS, signDownloadLink } from '../../platform/storage/download-link.ts';
import { deriveTenantLifecycle } from '../core/tenant-lifecycle.ts';
import { findTenantExport, findTenantRow } from '../queries.ts';

/**
 * A one-hour link to the tenant's export file (FR-8.12b). Refusals come in this order: 403 without
 * `tenant.export`; 404 unless the tenant is in its read-only window, day 1 through the last
 * read-only day (`tenant-lifecycle.ts`) of its current end date (a suspension does not change that:
 * the gate lets a read through, the window decides); 409 `export_not_ready` while the file for that
 * end date is not stored. The file is looked up by the current `ends_on`, so the file of a
 * cancelled end is never served.
 */
export async function getTenantExport(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  actor: Actor,
) {
  if (!actor.permissions.includes('tenant.export')) throw new Refusal('forbidden', 'forbidden');

  const issuedAt = now();
  const tenant = await findTenantRow(db, actor.tenantId);
  const lifecycle =
    tenant &&
    deriveTenantLifecycle(
      { ready: true, suspended: false, endsOn: tenant.ends_on, deletedAt: tenant.deleted_at },
      issuedAt,
    );
  if (!tenant || !lifecycle || lifecycle.state !== 'read_only' || tenant.ends_on === null)
    throw new Refusal('not_found', 'not_found');

  const file = await findTenantExport(db, actor.tenantId, tenant.ends_on);
  if (file?.status !== 'ready' || file.storage_key === null || lifecycle.deletesOn === null)
    throw new Refusal('conflict', 'export_not_ready');

  const url = await signDownloadLink(
    storage,
    file.storage_key,
    `watheeq-export-${tenant.ends_on}.zip`,
    issuedAt,
    EXPORT_LINK_SECONDS,
  );
  return {
    url,
    expiresAt: new Date(issuedAt.getTime() + EXPORT_LINK_SECONDS * 1000).toISOString(),
    sizeBytes: Number(file.size_bytes),
    deletesOn: lifecycle.deletesOn,
  };
}
