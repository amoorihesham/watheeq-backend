import { randomUUID } from 'node:crypto';
import { allAuditEvents } from '../../audit/list-audit-events.ts';
import type { Deps } from '../../deps.ts';
import { putZip, type ZipEntry } from '../../platform/archive/zip.ts';
import { readObject } from '../../platform/storage/read-object.ts';
import { exportedRequests } from '../../requests/request-export.ts';
import { allPeople } from '../../users/all-people.ts';
import { exportRetryMinutes } from '../core/export-retry.ts';
import { readOnlyWindowEndDates, riyadhDate } from '../core/tenant-lifecycle.ts';
import {
  findNextExportDue,
  findTenantExport,
  insertExportDiscard,
  markExportReady,
  startExportAttempt,
} from '../queries.ts';

/** The version marker of the archive layout; a changed layout bumps it (ADR 0017). */
export const EXPORT_FORMAT_VERSION = 1;

/**
 * Where one build stores its file. Each build has its own key, so a late removal of one file can
 * never take a newer one; deletion removes the `exports/<tenantId>/` prefix. Readers take the key
 * from the row and never rebuild it, since older rows hold a key with no build folder.
 */
const newExportKey = (tenantId: string, endsOn: string) =>
  `exports/${tenantId}/${endsOn}/${randomUUID()}/export.zip`;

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
 *
 * A build that does not end with its key on a ready row records the key in
 * `tenant_export_discards`, also after a failure, since the store or the database can have done
 * the work and lost the reply. Removing an object that was never stored succeeds. Only a process
 * that dies, or a database that cannot take the record, leaves a file with neither.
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

  const storageKey = newExportKey(tenantId, endsOn);
  try {
    const sizeBytes = await putZip(storage, storageKey, tenantExportEntries(deps, tenantId));
    const ready = { storageKey, sizeBytes, at: now() };
    // No row to mark: a cancel or the tenant's deletion removed it, or a later attempt owns it.
    // Nothing is marked, no notice follows, and nothing else names this file.
    if (!(await markExportReady(db, tenantId, endsOn, attempt, ready))) {
      await insertExportDiscard(db, tenantId, storageKey, now());
    }
  } catch (error) {
    // The build's own failure is the one worth reporting.
    await discardUnlessReady(deps, { tenantId, endsOn, storageKey }).catch(() => {});
    throw error;
  }
  return true;
}

/** A mark whose reply was lost has committed: the file of a ready row is never discarded. */
async function discardUnlessReady(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  { tenantId, endsOn, storageKey }: { tenantId: string; endsOn: string; storageKey: string },
) {
  const row = await findTenantExport(db, tenantId, endsOn);
  if (row?.storage_key !== storageKey) {
    await insertExportDiscard(db, tenantId, storageKey, now());
  }
}

/** The tenant whose export is due now, if any: one per call, so one build per sweep pass. */
export function findTenantExportDue({ db, now }: Pick<Deps, 'db' | 'now'>) {
  const at = now();
  return findNextExportDue(db, readOnlyWindowEndDates(riyadhDate(at)), at);
}
