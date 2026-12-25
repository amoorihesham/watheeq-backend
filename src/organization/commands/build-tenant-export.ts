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
  findTenantRow,
  insertExportDiscard,
  lockTenantRowShared,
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
 * claimed first, with the build's key and the time of the next try, so a failure anywhere (the
 * store, a file, a crash) leaves a building row that the sweep retries, and a notice is queued
 * only for a ready export. A failure propagates to the sweep, which logs it. Returns false, having
 * built nothing, when the export is already ready, or the tenant no longer ends on `endsOn` or is
 * deleted. The claim judges that under the tenant row lock `FOR SHARE`.
 *
 * The file of a failed or died build stays named by its row: the next claim discards it, or else
 * the tenant's deletion removes it with the folder. A build that fails after its row let go of the
 * key records the discard itself.
 */
export async function buildTenantExport(
  deps: Pick<Deps, 'db' | 'now' | 'config' | 'storage'>,
  { tenantId, endsOn }: { tenantId: string; endsOn: string },
): Promise<boolean> {
  const { db, now, storage } = deps;
  const started = now();
  const storageKey = newExportKey(tenantId, endsOn);
  const claimed = await db.transaction().execute(async (tx) => {
    // A cancel, a changed date, or the deletion may have committed since the tenant was chosen.
    // The lock makes one still in flight finish first, and holds back a later one.
    await lockTenantRowShared(tx, tenantId);
    const tenant = await findTenantRow(tx, tenantId);
    if (tenant?.ends_on !== endsOn || tenant.deleted_at !== null) return false;
    return startExportAttempt(
      tx,
      tenantId,
      endsOn,
      storageKey,
      started,
      (attempts) => new Date(started.getTime() + exportRetryMinutes(attempts) * 60_000),
    );
  });
  if (!claimed) return false;

  let sizeBytes: number;
  try {
    sizeBytes = await putZip(storage, storageKey, tenantExportEntries(deps, tenantId));
  } catch (error) {
    // The store may have stored the file all the same. A row that still holds the key names it;
    // after a cancel, a takeover, or the deletion, only a new discard does.
    const row = await findTenantExport(db, tenantId, endsOn);
    if (row?.storage_key !== storageKey) {
      await insertExportDiscard(db, tenantId, storageKey, now());
    }
    throw error;
  }
  const ready = { storageKey, sizeBytes, at: now() };
  // The row no longer holds this key: a cancel or the tenant's deletion removed it, or a later
  // build claimed it. A discard of the key may already be done with, from before the file was
  // stored, so it is recorded again.
  if (!(await markExportReady(db, tenantId, endsOn, ready))) {
    await insertExportDiscard(db, tenantId, storageKey, now());
  }
  return true;
}

/** The tenant whose export is due now, if any: one per call, so one build per sweep pass. */
export function findTenantExportDue({ db, now }: Pick<Deps, 'db' | 'now'>) {
  const at = now();
  return findNextExportDue(db, readOnlyWindowEndDates(riyadhDate(at)), at);
}
