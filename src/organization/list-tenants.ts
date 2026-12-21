import type { Deps } from '../deps.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { findTenantRowsPage } from './queries.ts';
import { buildTenantViews } from './tenant-view.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'tenants';

export type ListTenantsQuery = { limit?: number; cursor?: string };

/**
 * The tenants, newest first (`GET /tenants`), open to every operator role (FR-O1.6), so it checks
 * no permission. One page is the tenant rows plus four queries over the page's IDs, never one
 * query per tenant.
 */
export async function listTenants(deps: Pick<Deps, 'db' | 'now'>, query: ListTenantsQuery) {
  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findTenantRowsPage(deps.db, { after, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await buildTenantViews(deps, page),
    nextCursor:
      rows.length > limit && last
        ? encodeTimeCursor(LIST, { at: last.created_at, id: last.id })
        : null,
  };
}
