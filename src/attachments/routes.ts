import { basename } from 'node:path';
import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import { actorOf } from '../auth/session-hook.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { registerOperation } from '../platform/contract/register-operation.ts';
import { downloadAttachment } from './commands/download-attachment.ts';
import { uploadAttachment } from './commands/upload-attachment.ts';
import { MAX_FILE_BYTES } from './core/file-types.ts';

/** The attachments operations. */
export function registerAttachmentsRoutes(app: FastifyInstance, deps: Deps) {
  // The plugin's own cap is one byte above ours, so only the command's count decides "too large"
  // and the answer is always our Refusal; the plugin's limit is the backstop for a stream we stop reading.
  app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 0 } });

  registerOperation(app, 'uploadAttachment', async (request, reply) => {
    const actor = actorOf(request);
    const part = await request.file();
    if (!part) {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'file', code: 'required' }],
      });
    }
    // The name is shown back to people, so drop control characters (Postgres refuses NUL in text),
    // then keep only its last path segment and a sane length.
    const filename = basename(part.filename.replace(/\p{Cc}/gu, '').replaceAll('\\', '/')).slice(
      -255,
    );
    if (filename === '') {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'file', code: 'required' }],
      });
    }
    try {
      const attachment = await uploadAttachment(deps, actor, { filename, content: part.file });
      return reply.code(201).send(attachment);
    } catch (error) {
      // The plugin's own 413 would otherwise reach the error handler as a generic 400.
      if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
        throw new Refusal('too_large', 'file_too_large');
      }
      throw error;
    }
  });

  registerOperation(app, 'downloadAttachment', async (request) => {
    const { id } = request.params as { id: string };
    return downloadAttachment(deps, actorOf(request), id);
  });
}
