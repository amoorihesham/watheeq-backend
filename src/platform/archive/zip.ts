import { Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import type { S3Settings } from '../storage/s3.ts';
import { putStream } from '../storage/upload.ts';

/**
 * One file in the archive. `content` is read only when the file's turn comes, so a file in the
 * store is not opened before the entries ahead of it are written. Names are UTF-8 and use `/`.
 */
export type ZipEntry = {
  name: string;
  content: Uint8Array | (() => Promise<Readable> | Readable);
  /** Deflate the content. Off for files that are already compressed. Default on. */
  compress?: boolean;
};

/**
 * Turns entries of unknown size into the bytes of one ZIP file, one entry at a time, pulling the
 * next chunk only when the reader asks (backpressure). Sizes and checksums go after each entry
 * (data descriptors), and ZIP64 records are written where an entry or the whole file needs them.
 * An entry that fails to open or read, or an entries list that throws, fails the returned stream.
 * This module and `putZip` are the only place that knows which ZIP library is used.
 */
export async function* zipChunks(entries: AsyncIterable<ZipEntry>): AsyncGenerator<Uint8Array> {
  const zip = new ZipFile();
  // yazl's types say NodeJS.ReadableStream; it is a node Readable.
  const out = zip.outputStream as Readable;
  let stopped = false;
  let reading: Readable | null = null;
  const iterator = entries[Symbol.asyncIterator]();
  const fail = (error: unknown) =>
    out.destroy(error instanceof Error ? error : new Error(String(error)));
  zip.on('error', fail);

  const feed = async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      if (stopped) return;
      const entry = next.value;
      const { content } = entry;
      const open = async () =>
        content instanceof Uint8Array ? Readable.from([content]) : await content();
      await new Promise<void>((resolve, reject) => {
        zip.addReadStreamLazy(entry.name, { compress: entry.compress ?? true }, (cb) => {
          open().then(
            (stream) => {
              reading = stream;
              stream.once('end', resolve);
              stream.once('error', reject);
              // Destroyed before its end (the reader stopped): stop waiting for it.
              stream.once('close', () => reject(new Error('The entry stream was closed')));
              cb(null, stream);
            },
            (error: unknown) => {
              cb(error instanceof Error ? error : new Error(String(error)), null as never);
              reject(error);
            },
          );
        });
      });
    }
    zip.end();
  };
  feed().catch(fail);

  try {
    for await (const chunk of out) yield chunk as Uint8Array;
  } finally {
    // The reader stopped early (a failed store call): stop pulling entries too, close the entry
    // being read, and let the entries list release what it holds (an open store read).
    stopped = true;
    out.destroy();
    (reading as Readable | null)?.destroy();
    await iterator.return?.().catch(() => {});
  }
}

/**
 * Streams the entries into one stored ZIP object, a multipart upload with no whole file in memory.
 * A failure anywhere (an entry, the store) aborts the upload, so no partial object is left.
 * Returns the size of the stored file in bytes.
 */
export async function putZip(
  settings: S3Settings,
  key: string,
  entries: AsyncIterable<ZipEntry>,
): Promise<number> {
  return putStream(settings, key, 'application/zip', zipChunks(entries));
}
