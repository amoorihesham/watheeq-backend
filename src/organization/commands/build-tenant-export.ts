import { allAuditEvents } from '../../audit/list-audit-events.ts';
import type { Deps } from '../../deps.ts';
import { putZip, type ZipEntry } from '../../platform/archive/zip.ts';
import { readObject } from '../../platform/storage/read-object.ts';
import { exportedRequests } from '../../requests/request-export.ts';
import { allPeople } from '../../users/all-people.ts';
import { exportRetryMinutes } from '../core/export-retry.ts';
import { readOnlyWindowEndDates, riyadhDate } from '../core/tenant-lifecycle.ts';
import { findNextExportDue, markExportReady, startExportAttempt } from '../queries.ts';

/** The version marker of the archive layout; a changed layout bumps it (ADR 0017). */
export const EXPORT_FORMAT_VERSION = 1;

/** Where a tenant's export for an end date is stored; deletion removes the `exports/<tenantId>/` prefix. */
export const exportKeyOf = (tenantId: string, endsOn: string) =>
  `exports/${tenantId}/${endsOn}/export.zip`;

const json = (name: string, value: unknown): ZipEntry => ({
  name,
  content: Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'),
});

/**
 * The entries of one tenant's export (FR-8.12b, ADR 0017), read from that tenant's rows only:
 *
 *   export.json                              { "formatVersion": 1 }
 *   people.json                              every person; an erased one has no name or email
 *   record-of-changes.json                   the tenant-level record of changes
 *   requests/<reference>/request.json        the request, history, thread, notes, questions, answers
 *   requests/<reference>/files/<id>/<name>   each file, byte for byte
 *
 * Each stored file is opened only when its turn comes, and its whole read must end within
 * `S3_EXPORT_TIMEOUT_MS`.
 */
export async function* tenantExportEntries(
  deps: Pick<Deps, 'db' | 'now' | 'config' | 'storage'>,
  tenantId: string,
): AsyncGenerator<ZipEntry> {
  yield json('export.json', { formatVersion: EXPORT_FORMAT_VERSION });
  yield json('people.json', await allPeople(deps, tenantId));
  yield json('record-of-changes.json', await allAuditEvents(deps, tenantId));
  for await (const request of exportedRequests(deps.db, tenantId)) {
    const folder = `requests/${request.reference}`;
    yield json(`${folder}/request.json`, request.record);
    for (const file of request.files) {
      yield {
        name: `${folder}/${file.path}`,
        content: () => readObject(deps.storage, file.storageKey, deps.config.S3_EXPORT_TIMEOUT_MS),
        // Uploads are mostly PDFs, images, and Office files, which are compressed already.
        compress: false,
      };
    }
  }
}

/**
 * Builds and stores the export of one tenant for its end date, then marks it ready. The attempt is
 * recorded first with the time of the next try, so a failure anywhere (the store, a file, a crash)
 * leaves a building row that the sweep retries, and a notice is queued only for a ready export.
 * A failure propagates to the sweep, which logs it. Returns false when it was already ready.
 */
export async function buildTenantExport(
  deps: Pick<Deps, 'db' | 'now' | 'config' | 'storage'>,
  { tenantId, endsOn }: { tenantId: string; endsOn: string },
): Promise<boolean> {
  const { db, now, storage } = deps;
  const started = now();
  const attempt = await startExportAttempt(
    db,
    tenantId,
    endsOn,
    started,
    (attempts) => new Date(started.getTime() + exportRetryMinutes(attempts) * 60_000),
  );
  if (attempt === null) return false;

  const storageKey = exportKeyOf(tenantId, endsOn);
  const sizeBytes = await putZip(storage, storageKey, tenantExportEntries(deps, tenantId));
  // A cancel that landed during the build deleted the row: nothing is marked and no notice follows.
  await markExportReady(db, tenantId, endsOn, attempt, { storageKey, sizeBytes, at: now() });
  return true;
}

/** The tenant whose export is due now, if any: one per call, so one build per sweep pass. */
export function findTenantExportDue({ db, now }: Pick<Deps, 'db' | 'now'>) {
  const at = now();
  return findNextExportDue(db, readOnlyWindowEndDates(riyadhDate(at)), at);
}
