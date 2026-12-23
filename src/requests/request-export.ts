import type { Db } from '../platform/db/db.ts';
import { historyItems } from './history.ts';
import { messageReplies } from './messages.ts';
import {
  findMessageAttachments,
  findMessages,
  findPeople,
  findRequestAttachments,
  findRequestHistory,
  findRequestsAfter,
} from './queries.ts';
import type { PersonRef } from './request-detail.ts';

const REQUESTS_PER_PAGE = 100;
const ROWS_PER_PAGE = 500;

/** A stored file of a request: where it sits in the archive (below the request's folder) and where it is stored. */
export type ExportedFile = { path: string; storageKey: string };

export type ExportedRequest = {
  reference: string;
  /** The contents of `request.json`. */
  record: object;
  files: ExportedFile[];
};

const MAX_NAME_BYTES = 200;
const MAX_EXTENSION_BYTES = 20;
const SAFE_NAME = 'file';
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const utf8Length = (text: string) => Buffer.byteLength(text, 'utf8');

/** The first characters of `text` that fit in `bytes` UTF-8 bytes, never splitting a character. */
function withinBytes(text: string, bytes: number): string {
  let used = 0;
  let kept = '';
  for (const character of text) {
    used += utf8Length(character);
    if (used > bytes) break;
    kept += character;
  }
  return kept;
}

/**
 * A file name that is safe as one path part on every system that opens a ZIP: no separators,
 * control characters, or `<>:"|?*` (each becomes `_`); no trailing dots or spaces; a Windows
 * device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, with or without an extension) gets a `_` in
 * front; at most 200 UTF-8 bytes, cut between characters, with a short extension kept; never empty.
 */
export function pathPartOf(filename: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const cleaned = filename.replace(/[/\\<>:"|?*\u0000-\u001f\u007f]/g, '_').trim();
  const trimmed = cleaned.replace(/[. ]+$/, '');
  if (trimmed === '') return SAFE_NAME;

  const stem = trimmed.split('.')[0]?.trimEnd() ?? '';
  const named = RESERVED_WINDOWS_NAME.test(stem) ? `_${trimmed}` : trimmed;
  if (utf8Length(named) <= MAX_NAME_BYTES) return named;

  const dot = named.lastIndexOf('.');
  const extension =
    dot > 0 && utf8Length(named.slice(dot)) <= MAX_EXTENSION_BYTES ? named.slice(dot) : '';
  const base = named.slice(0, named.length - extension.length);
  const cut = withinBytes(base, MAX_NAME_BYTES - utf8Length(extension)).replace(/[. ]+$/, '');
  return cut === '' ? SAFE_NAME + extension : cut + extension;
}

/** `files/<attachment id>/<name>`: the ID keeps two files of one name apart, the name stays the person's own. */
const filePathOf = (attachmentId: string, filename: string) =>
  `files/${attachmentId}/${pathPartOf(filename)}`;

/**
 * Every request of the tenant, one at a time, with everything FR-8.12b names: the request as the
 * team saw it, its whole history, its thread with internal notes, questions and answers, and its
 * files. Only requests that exist are listed, and only files still linked to them: a deleted
 * request has no row and its files are discarded (FR-8.12a), so neither appears. People are shown
 * as every other read shows them, an erased person with no name. Built from one tenant's rows only.
 */
export async function* exportedRequests(db: Db, tenantId: string): AsyncGenerator<ExportedRequest> {
  let afterId: string | null = null;
  for (;;) {
    const page = await findRequestsAfter(db, tenantId, afterId, REQUESTS_PER_PAGE);
    for (const request of page) yield await exportRequest(db, tenantId, request);
    const last = page.at(-1);
    if (page.length < REQUESTS_PER_PAGE || !last) return;
    afterId = last.id;
  }
}

async function exportRequest(
  db: Db,
  tenantId: string,
  request: Awaited<ReturnType<typeof findRequestsAfter>>[number],
): Promise<ExportedRequest> {
  const reference = request.reference;
  if (reference === null) throw new Error(`Request ${request.id} has no reference`);

  const people = new Map(
    (
      await findPeople(db, tenantId, [
        ...new Set(
          [request.requester_id, request.handler_id, request.logged_by].filter(
            (id): id is string => id !== null,
          ),
        ),
      ])
    ).map((person) => [person.id, person]),
  );
  const personRef = (id: string): PersonRef => {
    const person = people.get(id);
    if (!person) throw new Error(`Request ${request.id} points at a missing user`);
    const erased = person.erased_at !== null;
    return { id, name: erased ? null : person.name, erased };
  };

  const history = [];
  for (let after: { at: Date; id: string } | null = null; ; ) {
    const rows = await findRequestHistory(db, {
      tenantId,
      requestId: request.id,
      after,
      limit: ROWS_PER_PAGE,
    });
    history.push(...(await historyItems(db, tenantId, rows)));
    const last = rows.at(-1);
    if (rows.length < ROWS_PER_PAGE || !last) break;
    after = { at: last.at, id: last.id };
  }

  const messageRows = [];
  for (let after: { at: Date; id: string } | null = null; ; ) {
    const rows = await findMessages(db, {
      tenantId,
      requestId: request.id,
      includeInternalNotes: true,
      after,
      limit: ROWS_PER_PAGE,
    });
    messageRows.push(...rows);
    const last = rows.at(-1);
    if (rows.length < ROWS_PER_PAGE || !last) break;
    after = { at: last.created_at, id: last.id };
  }
  const messages = await messageReplies(db, tenantId, messageRows);

  const requestFiles = await findRequestAttachments(db, tenantId, request.id);
  const messageFiles = await findMessageAttachments(
    db,
    tenantId,
    messageRows.map((row) => row.id),
  );
  const files: ExportedFile[] = [...requestFiles, ...messageFiles].map((file) => ({
    path: filePathOf(file.id, file.filename),
    storageKey: file.storage_key,
  }));
  const pathOf = new Map(
    [...requestFiles, ...messageFiles].map((file) => [file.id, filePathOf(file.id, file.filename)]),
  );
  const withPath = <F extends { id: string }>(file: F) => ({
    ...file,
    path: pathOf.get(file.id) ?? null,
  });

  return {
    reference,
    files,
    record: {
      id: request.id,
      reference,
      serviceType: request.service_type,
      definitionVersion: request.definition_version,
      stageKey: request.stage_key,
      state: request.state,
      priority: request.confirmed_priority,
      subject: request.confirmed_subject,
      description: request.confirmed_description,
      urgentReason: request.confirmed_urgent_reason,
      requested: {
        serviceType: request.requested_service_type,
        priority: request.requested_priority,
        urgentReason: request.requested_urgent_reason,
        subject: request.requested_subject,
        description: request.requested_description,
      },
      channel: request.channel,
      requester: personRef(request.requester_id),
      handler: request.handler_id ? personRef(request.handler_id) : null,
      loggedBy: request.logged_by ? personRef(request.logged_by) : null,
      submittedAt: request.submitted_at.toISOString(),
      acceptedAt: request.accepted_at?.toISOString() ?? null,
      closedAt: request.closed_at?.toISOString() ?? null,
      outcome: request.outcome,
      rejectedAt: request.rejected_at?.toISOString() ?? null,
      rejectionReason: request.rejection_reason,
      attachments: requestFiles.map((file) =>
        withPath({
          id: file.id,
          filename: file.filename,
          contentType: file.content_type,
          sizeBytes: file.size_bytes,
          uploadedAt: file.uploaded_at.toISOString(),
        }),
      ),
      messages: messages.map((message) => ({
        ...message,
        attachments: message.attachments.map(withPath),
      })),
      history,
    },
  };
}
