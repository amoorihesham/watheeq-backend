import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { allowedContentType, MAX_FILE_BYTES } from './file-types.ts';

const bytes = (...values: number[]) => Uint8Array.from([...values, 0, 0, 0, 0, 0, 0, 0, 0]);
const PDF = bytes(0x25, 0x50, 0x44, 0x46, 0x2d);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const ZIP = bytes(0x50, 0x4b, 0x03, 0x04);
const MZ = bytes(0x4d, 0x5a, 0x90); // a Windows executable

describe('allowedContentType', () => {
  it('accepts a file whose extension and first bytes agree', () => {
    expect(allowedContentType('NDA.PDF', PDF)).toBe('application/pdf');
    expect(allowedContentType('scan.png', PNG)).toBe('image/png');
    expect(allowedContentType('a.docx', ZIP)).toContain('wordprocessingml');
  });

  it('refuses an executable, whatever it is named', () => {
    expect(allowedContentType('setup.exe', MZ)).toBeNull();
    expect(allowedContentType('nda.pdf', MZ)).toBeNull();
  });

  it('refuses an allowed type whose bytes are another type', () => {
    expect(allowedContentType('nda.pdf', PNG)).toBeNull();
  });

  it('refuses a name with no extension', () => {
    expect(allowedContentType('README', PDF)).toBeNull();
  });
});

describe('MAX_FILE_BYTES', () => {
  it('is the byte count the contract publishes, since the frontend refuses larger files before uploading', () => {
    const contract = parse(
      readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8'),
    );
    const upload = contract.paths['/attachments'].post;

    expect(upload.operationId).toBe('uploadAttachment');
    expect(upload['x-max-file-bytes']).toBe(MAX_FILE_BYTES);
    expect(upload.description).toContain(MAX_FILE_BYTES.toLocaleString('en-US'));
  });
});
