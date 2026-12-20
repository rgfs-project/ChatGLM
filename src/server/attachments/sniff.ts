import { AppError } from '../errors.js';
import { ErrorCode } from '@shared/errors.js';

/**
 * Content sniffing for uploads (contracts §7, INV-27): the media type and
 * kind come from the bytes, never from the client's `Content-Type` or
 * filename. Those are hints only. SVG and HTML are always rejected —
 * attachment bytes are never served as executable content.
 */

export type AttachmentKind = 'image' | 'text';

/**
 * Decompression-bomb guard (Phase 12): raster dimensions are read from the
 * headers and anything beyond these limits is rejected BEFORE the image can
 * ever be decoded by a browser. 8192 px per side, 32 MP total.
 */
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 32_000_000;

/** Reads raster dimensions from the head bytes; null when not determinable. */
export function imageDimensions(bytes: Buffer): { width: number; height: number } | null {
  // PNG: IHDR width/height at offsets 16..24 (big-endian).
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // GIF: logical screen descriptor at 6..10 (little-endian).
  if (
    bytes.length >= 10 &&
    (bytes.subarray(0, 6).equals(GIF87A) || bytes.subarray(0, 6).equals(GIF89A))
  ) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  // WebP: VP8X (extended) canvas at 24..30 (24-bit LE minus 1), or the
  // lossy VP8 keyframe / lossless VP8L dimension encoding.
  if (bytes.length >= 30 && bytes.subarray(0, 4).toString('ascii') === 'RIFF') {
    const fourcc = bytes.subarray(12, 16).toString('ascii');
    if (fourcc === 'VP8X') {
      const w = 1 + bytes.readUIntLE(24, 3);
      const h = 1 + bytes.readUIntLE(27, 3);
      return { width: w, height: h };
    }
    if (fourcc === 'VP8 ' && bytes.length >= 30) {
      // Lossy: frame tag at 20 (3 bytes LE), then 3-byte start code 9d 01 2a,
      // then 16-bit width/height (14 bits + 2 flag bits each).
      const w = bytes.readUInt16LE(26) & 0x3fff;
      const h = bytes.readUInt16LE(28) & 0x3fff;
      return { width: w, height: h };
    }
    if (fourcc === 'VP8L' && bytes.length >= 25) {
      // Lossless: signature 0x2f at 20, then 14-bit width-1 / height-1 packed.
      if (bytes[20] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h };
    }
  }
  // JPEG: scan for a SOFn (start-of-frame) marker with the dimensions.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1];
      if (marker === undefined || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
        continue;
      }
      const len = bytes.readUInt16BE(i + 2);
      // SOF0-SOF15 except DHT (C4), JPG (C8), DAC (CC).
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (i + 9 > bytes.length) return null;
        return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

export interface SniffedType {
  kind: AttachmentKind;
  mediaType: string;
  /** File extension used for the fenced-block language tag (text only). */
  ext: string;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87A = Buffer.from('GIF87a', 'ascii');
const GIF89A = Buffer.from('GIF89a', 'ascii');

const RASTER_TYPES: ReadonlyMap<string, string> = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

/** Text media types per extension hint; everything textual defaults to
 * `text/plain` — the sniff only proves "valid UTF-8", not a specific flavor. */
const TEXT_EXT_TYPES: ReadonlyMap<string, string> = new Map([
  ['txt', 'text/plain'],
  ['text', 'text/plain'],
  ['log', 'text/plain'],
  ['md', 'text/markdown'],
  ['markdown', 'text/markdown'],
  ['csv', 'text/csv'],
  ['tsv', 'text/tab-separated-values'],
  ['json', 'application/json'],
  ['jsonl', 'application/jsonl'],
  ['ndjson', 'application/jsonl'],
  ['yml', 'text/yaml'],
  ['yaml', 'text/yaml'],
  ['toml', 'text/plain'],
  ['ini', 'text/plain'],
  ['cfg', 'text/plain'],
  ['env', 'text/plain'],
  ['xml', 'text/xml'],
  ['html', 'text/html'],
  ['htm', 'text/html'],
  ['svg', 'image/svg+xml'],
  ['css', 'text/css'],
  ['js', 'text/javascript'],
  ['mjs', 'text/javascript'],
  ['cjs', 'text/javascript'],
  ['jsx', 'text/javascript'],
  ['ts', 'text/typescript'],
  ['tsx', 'text/typescript'],
  ['py', 'text/x-python'],
  ['rb', 'text/x-ruby'],
  ['go', 'text/x-go'],
  ['rs', 'text/x-rust'],
  ['c', 'text/x-c'],
  ['h', 'text/x-c'],
  ['cpp', 'text/x-c++'],
  ['hpp', 'text/x-c++'],
  ['cc', 'text/x-c++'],
  ['cs', 'text/x-csharp'],
  ['java', 'text/x-java'],
  ['kt', 'text/x-kotlin'],
  ['swift', 'text/x-swift'],
  ['php', 'text/x-php'],
  ['sh', 'text/x-shellscript'],
  ['bash', 'text/x-shellscript'],
  ['zsh', 'text/x-shellscript'],
  ['sql', 'application/sql'],
  ['graphql', 'application/graphql'],
  ['gql', 'application/graphql'],
  ['diff', 'text/x-diff'],
  ['patch', 'text/x-diff'],
]);

/** Source-code extensions accepted as text (INV-27: still sniffed as UTF-8). */
const CODE_EXTS = new Set([
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'tsx',
  'py',
  'rb',
  'go',
  'rs',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'java',
  'kt',
  'swift',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'graphql',
  'gql',
  'css',
  'xml',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'env',
  'diff',
  'patch',
  'json',
  'jsonl',
  'ndjson',
  'csv',
  'tsv',
  'md',
  'markdown',
  'txt',
  'text',
  'log',
]);

function extOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return '';
  return filename.slice(dot + 1).toLowerCase();
}

function isRaster(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_MAGIC)) return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).equals(GIF87A) || bytes.subarray(0, 6).equals(GIF89A))
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** Markup start detection (after optional BOM/whitespace): SVG, HTML, XML
 *  with an `<svg`/`<html`/`<!DOCTYPE` root are rejected as content types. */
const MARKUP_START_RE =
  /^(?:\ufeff)?[\s\n\r\t]*(?:<(?:!doctype\s+)?(svg|html)\b|<\?xml[\s\S]{0,512}?<svg\b)/i;

function looksLikeRejectedMarkup(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 1024).toString('utf8');
  return MARKUP_START_RE.test(head);
}

function isValidUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sniffs an uploaded file's real type from its full bytes. Throws
 * `UNSUPPORTED_MEDIA_TYPE` for anything that is not one of the four raster
 * types or valid UTF-8 text, for SVG/HTML, and for hint/content-type
 * mismatches (a claimed image that is not one).
 *
 * `clientMediaType` and `filename` are hints only: a text hint may select
 * the text flavor; an image hint never changes what the bytes prove.
 */
export function sniffAttachment(
  bytes: Buffer,
  hints: { filename?: string; clientMediaType?: string },
): SniffedType {
  const ext = hints.filename !== undefined ? extOf(hints.filename) : '';
  const claimedType = (hints.clientMediaType ?? '').toLowerCase().split(';')[0]!.trim();
  const claimedImage = claimedType.startsWith('image/') && claimedType !== 'image/svg+xml';
  const claimedSvg = ext === 'svg' || claimedType === 'image/svg+xml';
  const claimedHtml = ext === 'html' || ext === 'htm' || claimedType === 'text/html';

  // SVG and HTML are rejected no matter what they claim to be.
  if (looksLikeRejectedMarkup(bytes) || claimedSvg || claimedHtml) {
    throw new AppError(
      ErrorCode.UNSUPPORTED_MEDIA_TYPE,
      'SVG and HTML attachments are not supported',
    );
  }

  const raster = isRaster(bytes);
  if (raster !== null) {
    // Decompression-bomb guard: read the header dimensions and reject
    // anything a browser would decode into absurd memory.
    const dims = imageDimensions(bytes);
    if (dims !== null) {
      if (
        dims.width > MAX_IMAGE_SIDE ||
        dims.height > MAX_IMAGE_SIDE ||
        dims.width * dims.height > MAX_IMAGE_PIXELS
      ) {
        throw new AppError(
          ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          'This image is too large to be used safely',
        );
      }
    }
    // Bytes win (INV-27): a mislabeled but genuine raster is accepted with
    // its sniffed type. A claimed image that is NOT a raster fails below.
    return { kind: 'image', mediaType: raster, ext: RASTER_TYPES.get(raster)! };
  }

  if (!isValidUtf8(bytes)) {
    throw new AppError(ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'This file type is not supported');
  }

  // Valid UTF-8 text. If the client claimed a raster image, that is a
  // mismatch — reject rather than store an image that isn't one.
  if (
    claimedImage ||
    ext === 'png' ||
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'gif' ||
    ext === 'webp'
  ) {
    throw new AppError(
      ErrorCode.UNSUPPORTED_MEDIA_TYPE,
      'This file is not the image type it claims to be',
    );
  }

  const mediaType = TEXT_EXT_TYPES.get(ext) ?? 'text/plain';
  return { kind: 'text', mediaType, ext: ext !== '' ? ext : 'txt' };
}

/** True when the extension is an accepted text/code extension (UI filter). */
export function isAcceptedTextExt(ext: string): boolean {
  return CODE_EXTS.has(ext.toLowerCase());
}
