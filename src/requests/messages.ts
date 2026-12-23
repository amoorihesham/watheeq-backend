import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import { findManagerOfStamp } from '../legal-team/section-membership.ts';
import type { Db } from '../platform/db/db.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { canReadInternalNotes } from './core/policies.ts';
import { findMessage, findMessageAttachments, findMessages, findPeople } from './queries.ts';
import type { PersonRef } from './request-detail.ts';
import { visibleRequests } from './visibility.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'messages';

export type ListMessagesQuery = { limit?: number; cursor?: string };

type MessageRow = Awaited<ReturnType<typeof findMessages>>[number];

/** The request, if the actor sees it, with what the policies need; `undefined` is a 404. */
async function findVisibleRequest(db: Db, actor: Actor, requestId: string) {
  return visibleRequests(db, actor)
    .where('requests.id', '=', requestId)
    .select([
      'requests.requester_id',
      'requests.section_id',
      'requests.handler_id',
      'requests.state',
      'requests.stage_key',
    ])
    .executeTakeFirst();
}

/** Builds the contract's `Message` for each row: author, files, and `sendBack`. Shared with the tenant export. */
export async function messageReplies(db: Db, tenantId: string, rows: MessageRow[]) {
  const people = new Map(
    (await findPeople(db, tenantId, [...new Set(rows.map((row) => row.author_id))])).map(
      (person) => [person.id, person],
    ),
  );
  const files = await findMessageAttachments(
    db,
    tenantId,
    rows.map((row) => row.id),
  );
  const authorOf = (id: string): PersonRef => {
    const person = people.get(id);
    if (!person) throw new Error(`Message author ${id} is missing`);
    const erased = person.erased_at !== null;
    return { id, name: erased ? null : person.name, erased };
  };

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    author: authorOf(row.author_id),
    body: row.body,
    attachments: files
      .filter((file) => file.message_id === row.id)
      .map((file) => ({
        id: file.id,
        filename: file.filename,
        contentType: file.content_type,
        sizeBytes: file.size_bytes,
        uploadedAt: file.uploaded_at.toISOString(),
      })),
    answersMessageId: row.answers_message_id,
    sendBack:
      row.send_back_from_stage_key !== null && row.send_back_to_stage_key !== null
        ? { fromStageKey: row.send_back_from_stage_key, toStageKey: row.send_back_to_stage_key }
        : null,
    createdAt: row.created_at.toISOString(),
  }));
}

/**
 * A request's messages, oldest first (FR-5.4, FR-5.8). Notes are filtered in the SQL for a caller who
 * may not read them (`canReadInternalNotes`, a relationship check, so a handler who filed
 * the request is treated as its requester), before the page is cut.
 */
export async function listMessages(
  { db }: { db: Db },
  actor: Actor,
  requestId: string,
  query: ListMessagesQuery,
) {
  const request = await findVisibleRequest(db, actor, requestId);
  if (!request) throw new Refusal('not_found', 'not_found');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findMessages(db, {
    tenantId: actor.tenantId,
    requestId,
    includeInternalNotes: canReadInternalNotes(actor, {
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(db, actor.tenantId, request.section_id),
      handlerId: request.handler_id,
      state: request.state,
      stageKey: request.stage_key,
    }),
    after,
    limit: limit + 1,
  });

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await messageReplies(db, actor.tenantId, page),
    nextCursor:
      rows.length > limit && last
        ? encodeTimeCursor(LIST, { at: last.created_at, id: last.id })
        : null,
  };
}

/** One message just posted on a request, shaped like a list item. */
export async function getMessage(
  { db }: { db: Db },
  actor: Actor,
  requestId: string,
  messageId: string,
) {
  const row = await findMessage(db, actor.tenantId, requestId, messageId);
  if (!row) throw new Error(`Message ${messageId} is missing`);
  const [reply] = await messageReplies(db, actor.tenantId, [row]);
  if (!reply) throw new Error(`Message ${messageId} has no reply`);
  return reply;
}
