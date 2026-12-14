import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { DOWNLOAD_LINK_SECONDS, signDownloadLink } from '../../platform/storage/download-link.ts';
import { canReadInternalNotes } from '../../requests/core/policies.ts';
import { findVisibleAttachment } from '../queries.ts';

/**
 * A short-lived download link for one file. The file is found through its request's visibility,
 * so a request the caller cannot see, another tenant, and an upload linked to nothing are all
 * 404; a file of an internal note is also 404 unless the caller may read internal notes on that
 * request (the requester of it never may). Every refusal is the same 404, so none says the file exists.
 */
export async function downloadAttachment(
  { db, now, storage }: Pick<Deps, 'db' | 'now' | 'storage'>,
  actor: Actor,
  attachmentId: string,
) {
  const file = await findVisibleAttachment(db, actor, attachmentId);
  if (!file) throw new Refusal('not_found', 'not_found');
  if (
    file.message_kind === 'internal_note' &&
    !canReadInternalNotes(actor, {
      requesterId: file.requester_id,
      sectionManagerId: await findManagerOfStamp(db, actor.tenantId, file.section_id),
      handlerId: file.handler_id,
      state: file.state,
      stageKey: file.stage_key,
    })
  )
    throw new Refusal('not_found', 'not_found');

  const issuedAt = now();
  const url = await signDownloadLink(storage, file.storage_key, file.filename, issuedAt);
  return {
    url,
    expiresAt: new Date(issuedAt.getTime() + DOWNLOAD_LINK_SECONDS * 1000).toISOString(),
  };
}
