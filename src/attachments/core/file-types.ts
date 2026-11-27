/** The most bytes one uploaded file may hold (FR-2.6): 25 MiB, published as `x-max-file-bytes` on uploadAttachment. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Enough leading bytes to tell every allowed type apart. */
export const SIGNATURE_BYTES = 8;

type AllowedType = {
  extensions: readonly string[];
  contentType: string;
  /** The file's first bytes, which every real file of this type starts with. */
  signature: readonly number[];
};

const ZIP = [0x50, 0x4b, 0x03, 0x04]; // docx and xlsx are zip packages
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // doc and xls are OLE2 containers

const ALLOWED: readonly AllowedType[] = [
  {
    extensions: ['pdf'],
    contentType: 'application/pdf',
    signature: [0x25, 0x50, 0x44, 0x46, 0x2d],
  },
  { extensions: ['jpg', 'jpeg'], contentType: 'image/jpeg', signature: [0xff, 0xd8, 0xff] },
  {
    extensions: ['png'],
    contentType: 'image/png',
    signature: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  },
  { extensions: ['doc'], contentType: 'application/msword', signature: OLE },
  { extensions: ['xls'], contentType: 'application/vnd.ms-excel', signature: OLE },
  {
    extensions: ['docx'],
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    signature: ZIP,
  },
  {
    extensions: ['xlsx'],
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    signature: ZIP,
  },
];

/**
 * The content type of an allowed file, or null if the type is not allowed.
 * A file is allowed only when its extension names an allowed type AND its first bytes are that
 * type's signature, so a renamed `.exe` is refused and so is a PDF that is not one.
 * The client's own MIME type is never read: the sender chooses it.
 * Limit: docx versus a zip, and doc versus xls, share a signature, so the extension decides
 * between those; telling them apart needs the whole file, which a stream does not have yet.
 */
export function allowedContentType(filename: string, head: Uint8Array): string | null {
  const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  const type = ALLOWED.find((t) => t.extensions.includes(extension));
  if (!type) return null;
  const matches = type.signature.every((byte, i) => head[i] === byte);
  return matches ? type.contentType : null;
}
