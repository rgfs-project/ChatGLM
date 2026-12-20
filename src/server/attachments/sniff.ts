import { AppError } from '../errors.js';
import { ErrorCode } from '@shared/errors.js';

/**
 * Content sniffing for uploads (contracts §7, INV-27): the media type and
 * kind come from the bytes, never from the client's `Content-Type` or
 * filename. Those are hints only. SVG and HTML are always rejected —
 * attachment bytes are never served as executable content.
 */

export type AttachmentKind = 'image' | 'text';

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
