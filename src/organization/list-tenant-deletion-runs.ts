import type { Deps } from '../deps.ts';
import { findTenantDeletionRuns, findTenantRow } from './queries.ts';

/**
 * The deletion runs of one tenant (`GET /tenants/{id}/deletion-runs`), or null when no such tenant
 * exists; a deleted tenant keeps its records. Open to every operator role, as `getTenant` is
 * (FR-O1.6), so it checks no permission. Not paged: the runs stop after `DELETION_MAX_ATTEMPTS`
 * until an engineer clears the stop.
 */
export async function listTenantDeletionRuns({ db }: Pick<Deps, 'db'>, tenantId: string) {
  if (!(await findTenantRow(db, tenantId))) return null;
  const runs = await findTenantDeletionRuns(db, tenantId);
  return {
    items: runs.map((run) => ({
      id: run.id,
      startedAt: run.started_at.toISOString(),
      finishedAt: run.finished_at?.toISOString() ?? null,
      result: run.result,
    })),
  };
}
