import { describe, expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { sniffAttachment } from './sniff.js';

/** Minimal valid fixtures for each accepted type. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest-of-png'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('jpeg-body')]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 data'),
]);
const TEXT = Buffer.from('hello, attachment world', 'utf8');

describe('attachment sniffing (INV-27: media type comes from the bytes)', () => {
  it.each([
    ['PNG', PNG, 'image/png'],
    ['JPEG', JPEG, 'image/jpeg'],
    ['GIF', GIF, 'image/gif'],
    ['WebP', WEBP, 'image/webp'],
  ])('recognizes %s by magic bytes', (_name, bytes, mediaType) => {
    const r = sniffAttachment(bytes, { filename: 'file.bin', clientMediaType: undefined });
    expect(r.kind).toBe('image');
    expect(r.mediaType).toBe(mediaType);
  });

  it('spoofed extension and Content-Type never change the sniffed image type', () => {
    // JPEG bytes pretending to be a .png with Content-Type: image/png.
    const r = sniffAttachment(JPEG, { filename: 'photo.png', clientMediaType: 'image/png' });
    expect(r.kind).toBe('image');
    expect(r.mediaType).toBe('image/jpeg');
  });

  it('rejects a claimed image that is actually text (mismatch)', () => {
    expect(() =>
      sniffAttachment(TEXT, { filename: 'notes.png', clientMediaType: 'image/png' }),
    ).toThrowError(AppError);
    expect(() => sniffAttachment(TEXT, { filename: 'notes.png' })).toThrowError(/claims to be/);
  });

  it('accepts valid UTF-8 text and maps the extension to a media type', () => {
    const r = sniffAttachment(Buffer.from('a,b\n1,2', 'utf8'), {
      filename: 'data.csv',
      clientMediaType: 'application/octet-stream',
    });
    expect(r).toEqual({ kind: 'text', mediaType: 'text/csv', ext: 'csv' });
  });

  it('text without a known extension defaults to text/plain', () => {
    const r = sniffAttachment(TEXT, { filename: 'noext' });
    expect(r.mediaType).toBe('text/plain');
    expect(r.ext).toBe('txt');
  });

  it('rejects SVG bytes no matter what they claim (INV-27)', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    expect(() => sniffAttachment(svg, { filename: 'icon.svg' })).toThrowError(/SVG and HTML/);
    expect(() =>
      sniffAttachment(Buffer.from('  \n<SVG width="1"></SVG>'), { filename: 'blob.bin' }),
    ).toThrowError(/SVG and HTML/);
    // Even valid-looking UTF-8 with an .svg extension is refused up front.
    expect(() => sniffAttachment(TEXT, { filename: 'x.svg' })).toThrowError(/SVG and HTML/);
  });

  it('rejects HTML bytes and html/htm extensions', () => {
    expect(() =>
      sniffAttachment(Buffer.from('<!DOCTYPE html><html><body>'), { filename: 'page.html' }),
    ).toThrowError(/SVG and HTML/);
    expect(() =>
      sniffAttachment(Buffer.from('<html><script>'), { filename: 'doc.htm' }),
    ).toThrowError(/SVG and HTML/);
    expect(() => sniffAttachment(TEXT, { filename: 'x.html' })).toThrowError(/SVG and HTML/);
  });

  it('rejects invalid UTF-8 binary content', () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0xff, 0xfe, 0x00])]);
    expect(() => sniffAttachment(pdf, { filename: 'doc.pdf' })).toThrowError(AppError);
    expect(() => sniffAttachment(Buffer.from([0xc3, 0x28]), { filename: 'bad.txt' })).toThrowError(
      /not supported/,
    );
  });
});
