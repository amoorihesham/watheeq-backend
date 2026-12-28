import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { systemNow } from '../time/now.ts';
import type { S3Settings } from './s3.ts';

/** How long a download link works, in seconds; the contract says 5 minutes. */
export const DOWNLOAD_LINK_SECONDS = 5 * 60;

/** How long a link to the tenant's export works, in seconds; the contract says 1 hour. */
export const EXPORT_LINK_SECONDS = 60 * 60;

/**
 * The `Content-Disposition` that makes the browser save the file under its original name.
 * `filename` is an ASCII fallback for old clients; `filename*` carries the real name encoded as
 * RFC 5987 (UTF-8, percent-escaped), which is how an Arabic name survives a header that is ASCII only.
 */
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * A presigned GET address for one stored object: the permission is inside the URL, signed with the
 * server's key, so the browser fetches from storage directly.
 */
function presign(
  { signingClient, bucket }: S3Settings,
  key: string,
  filename: string,
  signedAt: Date,
  expiresInSeconds: number,
): Promise<string> {
  return getSignedUrl(
    signingClient,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: attachmentDisposition(filename),
    }),
    { expiresIn: expiresInSeconds, signingDate: signedAt },
  );
}

/**
 * A link to one stored file, valid for 5 minutes. It is signed at the real time, not the app's
 * clock, because storage judges a link by its own real clock. Only a test passes `signedAt`.
 */
export function signDownloadLink(
  storage: S3Settings,
  key: string,
  filename: string,
  signedAt = systemNow(),
): Promise<string> {
  return presign(storage, key, filename, signedAt, DOWNLOAD_LINK_SECONDS);
}

/** A link to the tenant's export file, valid for 1 hour, signed at the real time as above. */
export function signExportLink(
  storage: S3Settings,
  key: string,
  filename: string,
): Promise<string> {
  return presign(storage, key, filename, systemNow(), EXPORT_LINK_SECONDS);
}
