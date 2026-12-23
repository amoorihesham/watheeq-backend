import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
} from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import yauzl from 'yauzl';
import { emptyBucket } from '../../../test/support/storage.ts';
import { loadConfig } from '../config/config.ts';
import { s3 } from '../storage/s3.ts';
import { putZip, type ZipEntry, zipChunks } from './zip.ts';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
const ZEROS = Buffer.alloc(MIB);

async function* list(...entries: ZipEntry[]): AsyncGenerator<ZipEntry> {
  yield* entries;
}

/** A stream of `bytes` zero bytes that is never held in memory. */
function zeros(bytes: number): Readable {
  const chunk = Buffer.alloc(MIB);
  let left = bytes;
  return new Readable({
    read() {
      if (left <= 0) return this.push(null);
      const n = Math.min(left, chunk.length);
      left -= n;
      this.push(n === chunk.length ? chunk : chunk.subarray(0, n));
    },
  });
}

type Found = { name: string; size: number; compressedSize: number; body: Buffer | undefined };

function readEntries(
  zip: yauzl.ZipFile,
  readBodyBelow: number,
): Promise<{ found: Found[]; comment: string }> {
  return new Promise((resolve, reject) => {
    const found: Found[] = [];
    zip.on('error', reject);
    zip.on('end', () => resolve({ found, comment: zip.comment }));
    zip.on('entry', (entry: yauzl.Entry) => {
      const base = {
        name: entry.fileName,
        size: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
      };
      if (entry.uncompressedSize >= readBodyBelow) {
        found.push({ ...base, body: undefined });
        zip.readEntry();
        return;
      }
      zip.openReadStream(entry, (error, stream) => {
        if (error) return reject(error);
        const parts: Buffer[] = [];
        stream.on('data', (part: Buffer) => parts.push(part));
        stream.on('error', reject);
        stream.on('end', () => {
          found.push({ ...base, body: Buffer.concat(parts) });
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  });
}

function open(buffer: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) =>
      error ? reject(error) : resolve(zip),
    );
  });
}

/**
 * A file of the archive that keeps its bytes except long runs of zeros, which it remembers only
 * by position, so a 4 GiB entry of zeros costs no memory and no disk. Reading a forgotten range
 * answers zeros, which is exactly what was dropped.
 */
class SparseSink extends yauzl.RandomAccessReader {
  private readonly kept: { at: number; bytes: Buffer }[] = [];
  private total = 0;

  get size() {
    return this.total;
  }

  async fill(chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      if (
        !(chunk.length >= 16 * 1024 && Buffer.compare(chunk, ZEROS.subarray(0, chunk.length)) === 0)
      ) {
        this.kept.push({ at: this.total, bytes: Buffer.from(chunk) });
      }
      this.total += chunk.length;
    }
  }

  override _readStreamForRange(start: number, end: number) {
    const out = Buffer.alloc(end - start);
    for (const { at, bytes } of this.kept) {
      const from = Math.max(start, at);
      const to = Math.min(end, at + bytes.length);
      if (from < to) bytes.copy(out, from - start, from - at, to - at);
    }
    return Readable.from([out]);
  }
}

describe('zipChunks', () => {
  it('writes an entry over 4 GiB with ZIP64 records and reads back every entry', async () => {
    const sink = new SparseSink();
    const arabic = Buffer.from('عقد توريد - supply contract\n'.repeat(50));
    await sink.fill(
      zipChunks(
        list(
          { name: 'عقود/طلب-١/request.json', content: arabic },
          { name: 'big/huge.bin', content: () => zeros(4 * GIB + 7), compress: false },
          { name: 'z/last.txt', content: Buffer.from('آخر ملف'), compress: false },
        ),
      ),
    );

    const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
      yauzl.fromRandomAccessReader(sink, sink.size, { lazyEntries: true }, (error, opened) =>
        error ? reject(error) : resolve(opened),
      );
    });
    const { found } = await readEntries(zip, GIB);

    expect(found.map((f) => f.name)).toEqual([
      'عقود/طلب-١/request.json',
      'big/huge.bin',
      'z/last.txt',
    ]);
    expect(found[0]?.body?.equals(arabic)).toBe(true);
    expect(found[1]).toMatchObject({ size: 4 * GIB + 7, compressedSize: 4 * GIB + 7 });
    expect(found[2]?.body?.toString()).toBe('آخر ملف');
  }, 120_000);

  it('fails the stream when the entries list throws', async () => {
    async function* failing(): AsyncGenerator<ZipEntry> {
      yield { name: 'a.txt', content: Buffer.from('a') };
      throw new Error('listing failed');
    }
    await expect(
      (async () => {
        for await (const _ of zipChunks(failing()));
      })(),
    ).rejects.toThrow('listing failed');
  });

  it('fails the stream when an entry cannot be opened', async () => {
    const chunks = zipChunks(
      list({
        name: 'a.txt',
        content: () => {
          throw new Error('store down');
        },
      }),
    );
    await expect(
      (async () => {
        for await (const _ of chunks);
      })(),
    ).rejects.toThrow('store down');
  });
});

describe('zipChunks when the reader stops early', () => {
  /** A stream that never ends, so the entry is still being read when the reader gives up. */
  const endless = () =>
    new Readable({
      read() {
        this.push(ZEROS);
      },
    });

  // Guards: `reading?.destroy()` and `iterator.return()` in the finally of zipChunks (zip.ts).
  it('destroys the entry being read and closes the entries list', async () => {
    const stream = endless();
    let listClosed = false;
    async function* entries(): AsyncGenerator<ZipEntry> {
      try {
        yield { name: 'endless.bin', content: () => stream, compress: false };
        yield { name: 'never-reached.bin', content: new Uint8Array(1) };
      } finally {
        listClosed = true;
      }
    }

    for await (const chunk of zipChunks(entries())) {
      expect(chunk.length).toBeGreaterThan(0);
      break; // the store failed: the reader stops
    }

    expect(stream.destroyed).toBe(true);
    expect(listClosed).toBe(true);
  });
});

describe('putZip (local compose stack)', () => {
  const settings = s3(loadConfig());
  const prefix = `test-zip/${randomUUID()}`;

  afterAll(async () => {
    await emptyBucket(settings, prefix);
    settings.client.destroy();
  });

  async function stored(key: string): Promise<Buffer> {
    const got = await settings.client.send(
      new GetObjectCommand({ Bucket: settings.bucket, Key: key }),
    );
    return Buffer.from(
      await (got.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray(),
    );
  }

  it('stores a multipart archive whose entries read back byte-equal with Arabic names', async () => {
    const key = `${prefix}/ok.zip`;
    const random = Buffer.alloc(7 * MIB);
    for (let i = 0; i < random.length; i += 1) random[i] = (i * 31 + (i >> 8)) & 0xff;
    const text = Buffer.from('{"عنوان":"عقد"}');

    await putZip(
      settings,
      key,
      list(
        { name: 'export.json', content: text },
        { name: 'طلبات/ملف.bin', content: () => Readable.from([random]), compress: false },
        { name: 'record-of-changes.json', content: Buffer.from('[]') },
      ),
    );

    const { found } = await readEntries(await open(await stored(key)), GIB);
    expect(found.map((f) => f.name)).toEqual([
      'export.json',
      'طلبات/ملف.bin',
      'record-of-changes.json',
    ]);
    expect(found[0]?.body?.equals(text)).toBe(true);
    expect(found[1]?.body?.equals(random)).toBe(true);
    expect(found[2]?.body?.toString()).toBe('[]');
  }, 30_000);

  it('aborts the multipart upload when an entry fails partway, leaving no object and no part', async () => {
    const key = `${prefix}/broken.zip`;
    const broken = () => {
      let sent = 0;
      return new Readable({
        read() {
          // Past one 5 MiB part, and a pause before the failure so the upload has started.
          if (sent >= 8 * MIB) {
            setTimeout(() => this.destroy(new Error('file unreadable')), 100);
            return;
          }
          sent += MIB;
          this.push(Buffer.alloc(MIB, 1));
        },
      });
    };

    await expect(
      putZip(settings, key, list({ name: 'a.bin', content: broken, compress: false })),
    ).rejects.toThrow('file unreadable');

    await expect(
      settings.client.send(new HeadObjectCommand({ Bucket: settings.bucket, Key: key })),
    ).rejects.toMatchObject({ name: 'NotFound' });
    const open = await settings.client.send(
      new ListMultipartUploadsCommand({ Bucket: settings.bucket, Prefix: key }),
    );
    expect(open.Uploads ?? []).toEqual([]);
  }, 30_000);
});
