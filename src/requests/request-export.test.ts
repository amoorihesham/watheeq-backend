import { describe, expect, it } from 'vitest';
import { pathPartOf } from './request-export.ts';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

describe('pathPartOf', () => {
  it.each([
    ['report.pdf', 'report.pdf'],
    ['مذكرة قانونية.pdf', 'مذكرة قانونية.pdf'],
    ['a/b\\c.pdf', 'a_b_c.pdf'],
    ['../../etc/passwd', '.._.._etc_passwd'],
    ['tab\there\u0000.txt', 'tab_here_.txt'],
    ['q<>:"|?*.txt', 'q_______.txt'],
    ['ملف:عقد؟.docx', 'ملف_عقد؟.docx'],
    ['  padded.pdf  ', 'padded.pdf'],
    ['name. . ', 'name'],
    ['.hidden', '.hidden'],
    ['', 'file'],
    ['   ', 'file'],
    ['.', 'file'],
    ['..', 'file'],
    ['...', 'file'],
    ['CON', '_CON'],
    ['con.txt', '_con.txt'],
    ['Nul.tar.gz', '_Nul.tar.gz'],
    ['aux .txt', '_aux .txt'],
    ['COM1', '_COM1'],
    ['lpt9.pdf', '_lpt9.pdf'],
    ['COM0', 'COM0'],
    ['console.txt', 'console.txt'],
    ['com10.txt', 'com10.txt'],
    ['عقد.CON', 'عقد.CON'],
  ])('cleans %j to %j', (input, expected) => {
    expect(pathPartOf(input)).toBe(expected);
  });

  it('cuts a long name at 200 bytes, keeps the extension, and never splits a character', () => {
    const latin = pathPartOf(`${'a'.repeat(300)}.pdf`);
    expect(latin).toBe(`${'a'.repeat(196)}.pdf`);

    const arabic = pathPartOf(`${'ع'.repeat(150)}.pdf`);
    expect(arabic).toBe(`${'ع'.repeat(98)}.pdf`);
    expect(bytes(arabic)).toBe(200);

    const emoji = pathPartOf(`${'😀'.repeat(100)}.pdf`);
    expect(emoji).toBe(`${'😀'.repeat(49)}.pdf`);
    expect(bytes(emoji)).toBe(200);
  });

  it('cuts a long name with no extension, and one with a long "extension"', () => {
    expect(pathPartOf('b'.repeat(250))).toBe('b'.repeat(200));
    const odd = `${'c'.repeat(100)}.${'d'.repeat(200)}`;
    expect(pathPartOf(odd)).toBe(odd.slice(0, 200));
  });

  it('trims what the cut leaves at the end, and guards a long device name', () => {
    // 196 letters, then a space and the extension: the cut falls in the letters, the extension stays.
    expect(pathPartOf(`${'e'.repeat(199)} .pdf`)).toBe(`${'e'.repeat(196)}.pdf`);
    // The cut lands on a space before the dot: it is trimmed, not left at the end of the stem.
    expect(pathPartOf(`${'g'.repeat(195)}     .pdf`)).toBe(`${'g'.repeat(195)}.pdf`);
    expect(pathPartOf(`CON.${'f'.repeat(300)}`)).toBe(`_CON.${'f'.repeat(195)}`);
  });
});
