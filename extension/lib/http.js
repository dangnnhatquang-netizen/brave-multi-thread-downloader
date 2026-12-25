/**
 * Pure HTTP/Range helpers for Segmented Downloader.
 *
 * This module is intentionally dependency-free and side-effect-free: it uses
 * no browser API (no `chrome`, DOM, fetch, storage) and no Node API (no `fs`,
 * `process`, `Buffer`). Only ECMAScript built-ins plus the standard `URL`
 * parser are used, so the same file runs in the service worker, the manager
 * page and in Node unit tests.
 */

/** Smallest allowed number of parallel connections. @type {number} */
export const MIN_THREADS = 1;
/** Largest allowed number of parallel connections. @type {number} */
export const MAX_THREADS = 16;
/** Default number of parallel connections. @type {number} */
export const DEFAULT_THREADS = 4;
/** Smallest allowed chunk size (256 KiB). @type {number} */
export const MIN_CHUNK_SIZE = 256 * 1024;
/** Largest allowed chunk size (8 MiB). @type {number} */
export const MAX_CHUNK_SIZE = 8 * 1024 * 1024;

/** Chunk sizes are rounded up to a multiple of 64 KiB. */
const CHUNK_GRANULARITY = 64 * 1024;
/** Maximum filename length (UTF-16 code units, never splits a surrogate pair). */
const MAX_FILENAME_LENGTH = 180;
/** Hard fallback used when even the caller-provided fallback is unusable. */
const HARD_FALLBACK_FILENAME = 'download.bin';
/** Windows device names, checked against the part before the first dot. */
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/;
/** HTTP statuses that are worth retrying an idempotent Range request for. */
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/* -------------------------------------------------------------------------- */
/* URLs                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Validate and normalize an HTTP(S) URL.
 * Only `http:` and `https:` with a non-empty hostname are accepted.
 *
 * @param {unknown} value URL string (surrounding whitespace is trimmed) or a `URL` instance.
 * @returns {URL} Parsed URL object.
 * @throws {Error} Vietnamese, user-facing message when the value is not a valid http(s) URL.
 */
export function validateHttpUrl(value) {
  let raw = '';
  if (typeof value === 'string') {
    raw = value.trim();
  } else if (value instanceof URL) {
    raw = value.href;
  }
  if (!raw) {
    throw new Error('Liên kết không hợp lệ. Hãy nhập URL bắt đầu bằng http:// hoặc https://.');
  }

  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Liên kết không hợp lệ. Hãy kiểm tra lại URL http:// hoặc https://.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Chỉ hỗ trợ liên kết http:// hoặc https://.');
  }
  if (!url.hostname) {
    throw new Error('Liên kết không hợp lệ: thiếu tên miền.');
  }
  return url;
}

/**
 * Build the Chromium match pattern for a URL's origin, dropping any port.
 * Kept for compatibility/tests; the auto-capture flow no longer calls it.
 *
 * @param {unknown} value URL string or `URL`.
 * @returns {string | null} e.g. `https://example.com/*`, or `null` for invalid/non-http(s) input.
 */
export function originPatternForUrl(value) {
  try {
    const url = validateHttpUrl(value);
    return `${url.protocol}//${url.hostname}/*`;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Threads, chunks and segments                                               */
/* -------------------------------------------------------------------------- */

/**
 * Normalize a caller-supplied connection count.
 * Non-finite/unparseable values fall back to {@link DEFAULT_THREADS}; finite
 * values are truncated and clamped to [{@link MIN_THREADS}, {@link MAX_THREADS}] (1..16).
 *
 * @param {unknown} value Raw value (number or numeric string).
 * @returns {number} Integer in 1..16.
 */
export function normalizeThreads(value) {
  let count = NaN;
  if (typeof value === 'number') {
    count = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    count = Number(value);
  }
  if (!Number.isFinite(count)) return DEFAULT_THREADS;
  return Math.min(MAX_THREADS, Math.max(MIN_THREADS, Math.trunc(count)));
}

const AUTO_THREADS_MIN_BYTES = 10 * 1024 * 1024; // 10 MiB
const AUTO_THREADS_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const AUTO_THREADS_LOG_MIN = Math.log2(AUTO_THREADS_MIN_BYTES);
const AUTO_THREADS_LOG_SPAN = Math.log2(AUTO_THREADS_MAX_BYTES) - AUTO_THREADS_LOG_MIN;

/**
 * Automatically choose an optimal thread count in 1..16 based on file size and
 * HTTP Range support:
 * - `!supportsRanges` or unknown/non-positive size -> 1
 * - `< 10 MiB` -> 1
 * - `10 MiB` .. `< 1 GiB` -> smoothly steps through 2, 3, ..., 15 on a log scale
 * - `>= 1 GiB` -> 16
 *
 * @param {unknown} totalBytes File size in bytes.
 * @param {boolean} [supportsRanges=true] Whether the server supports HTTP Range.
 * @returns {number} Integer in 1..16.
 */
export function chooseAutoThreads(totalBytes, supportsRanges = true) {
  if (!supportsRanges) return MIN_THREADS;
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) return MIN_THREADS;
  if (total < AUTO_THREADS_MIN_BYTES) return MIN_THREADS;
  if (total >= AUTO_THREADS_MAX_BYTES) return MAX_THREADS;
  const ratio = (Math.log2(total) - AUTO_THREADS_LOG_MIN) / AUTO_THREADS_LOG_SPAN;
  const steps = MAX_THREADS - 2; // 14 steps: 2..15
  return Math.min(MAX_THREADS - 1, Math.max(2, 2 + Math.floor(ratio * steps)));
}

/**
 * Thread count for the Native Direct download engine (`downloadStart` handled by the
 * C# helper). The host opens its own independent TCP sockets (up to 16), so it is not
 * bound by the browser per-origin connection pool. A localhost benchmark against the
 * real `SegmentedDownloaderHost.exe` + range server (128 MiB) showed near-linear
 * per-connection scaling when the server throttles each connection (~13.5x from 1 to 16
 * threads), so this curve ramps earlier than {@link chooseAutoThreads}: it reaches the
 * 16-socket cap at >= 128 MiB instead of >= 1 GiB. Files under 10 MiB, unknown sizes and
 * non-Range responses still use a single connection. Only the host-direct + auto path
 * calls this; the browser fetch/OPFS engine keeps {@link chooseAutoThreads}.
 */
const HOST_AUTO_THREADS_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB -> 16 sockets
const HOST_AUTO_LOG_SPAN =
  Math.log2(HOST_AUTO_THREADS_MAX_BYTES) - AUTO_THREADS_LOG_MIN;

export function chooseHostDirectThreads(totalBytes, supportsRanges = true) {
  if (!supportsRanges) return MIN_THREADS;
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) return MIN_THREADS;
  if (total < AUTO_THREADS_MIN_BYTES) return MIN_THREADS;
  if (total >= HOST_AUTO_THREADS_MAX_BYTES) return MAX_THREADS;
  const ratio = (Math.log2(total) - AUTO_THREADS_LOG_MIN) / HOST_AUTO_LOG_SPAN;
  const steps = MAX_THREADS - 2; // 14 steps: 2..15
  return Math.min(MAX_THREADS - 1, Math.max(2, 2 + Math.floor(ratio * steps)));
}

/**
 * Pick a chunk size for a download.
 * Raw target is `totalBytes / (threads * 4)`, rounded up to a multiple of
 * 64 KiB and clamped to [{@link MIN_CHUNK_SIZE}, {@link MAX_CHUNK_SIZE}].
 *
 * @param {number} totalBytes File size in bytes.
 * @param {number} threads Connection count (normalized via {@link normalizeThreads}).
 * @returns {number} Chunk size in bytes.
 */
export function chooseChunkSize(totalBytes, threads) {
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) return MIN_CHUNK_SIZE;
  const count = normalizeThreads(threads);
  const raw = total / (count * 4);
  const rounded = Math.ceil(raw / CHUNK_GRANULARITY) * CHUNK_GRANULARITY;
  return Math.min(MAX_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, rounded));
}

/**
 * Split `[0, totalBytes)` into inclusive byte segments of at most `chunkSize`.
 * Segments cover every byte exactly once and are ordered by start offset.
 *
 * @param {number} totalBytes Total size in bytes (0 yields no segments).
 * @param {number} chunkSize Maximum segment length (inclusive end-start+1).
 * @returns {Array<{start: number, end: number}>} Inclusive `{start, end}` segments.
 */
export function makeSegments(totalBytes, chunkSize) {
  const total = Number(totalBytes);
  const chunk = Number(chunkSize);
  if (!Number.isFinite(total) || !Number.isFinite(chunk) || total <= 0 || chunk <= 0) {
    return [];
  }
  const totalInt = Math.ceil(total);
  const chunkInt = Math.max(1, Math.floor(chunk));
  /** @type {Array<{start: number, end: number}>} */
  const segments = [];
  for (let start = 0; start < totalInt; start += chunkInt) {
    segments.push({ start, end: Math.min(start + chunkInt - 1, totalInt - 1) });
  }
  return segments;
}

/**
 * Build an HTTP `Range` header for an inclusive byte range.
 *
 * @param {number} start First byte offset (>= 0).
 * @param {number} end Last byte offset (>= start, inclusive).
 * @returns {string} e.g. `bytes=0-1023`.
 * @throws {RangeError} Vietnamese message when the range is invalid.
 */
export function buildRangeHeader(start, end) {
  const first = Number(start);
  const last = Number(end);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first) {
    throw new RangeError('Khoảng byte không hợp lệ.');
  }
  return `bytes=${first}-${last}`;
}

/**
 * Whether an HTTP status is retryable for an idempotent Range request.
 *
 * @param {number | string} status HTTP status code.
 * @returns {boolean} True for 408, 425, 429, 500, 502, 503 and 504.
 */
export function isRetryableStatus(status) {
  return RETRYABLE_STATUSES.has(Number(status));
}

/* -------------------------------------------------------------------------- */
/* Response header parsing                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Parse a `Content-Range` header value.
 * Supports `bytes A-B/TOTAL` and `bytes A-B/*` (`total: null`).
 * Unsatisfied ranges (`bytes * /N`), malformed headers and impossible ranges
 * (end < start, end >= total when total is known) yield `null`.
 *
 * @param {unknown} value Raw `Content-Range` header value.
 * @returns {{start: number, end: number, total: number | null} | null}
 */
export function parseContentRange(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (end < start) return null;
  if (total !== null) {
    if (!Number.isSafeInteger(total) || total <= 0 || end >= total) return null;
  }
  return { start, end, total };
}

/**
 * Split a header value on semicolons that are not inside a quoted string.
 *
 * @param {string} header Header value.
 * @returns {string[]} Raw parts; the first part normally is the disposition type.
 */
function splitHeaderParams(header) {
  /** @type {string[]} */
  const parts = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Remove surrounding quotes from a parameter value and unescape a quoted-string.
 *
 * @param {string} raw Raw parameter value (already trimmed).
 * @returns {string} Unquoted value.
 */
function unquoteParamValue(raw) {
  let value = raw.trim();
  let quoted = false;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
    quoted = true;
  } else if (value.startsWith('"')) {
    value = value.slice(1);
    quoted = true;
  }
  // Only unescape quoted-pairs for '"' and '\'. Other backslashes are kept so
  // a Windows-style path in a (non-conforming but common) filename parameter
  // still reaches sanitizeFilename as a path and is reduced to its basename.
  if (quoted) value = value.replace(/\\(["\\])/g, '$1');
  return value;
}

/**
 * Decode percent escapes in an RFC 5987 extended value into raw bytes.
 * Unescaped characters are encoded as UTF-8 bytes so mixed input still decodes.
 *
 * @param {string} value Encoded value (charset/language already removed).
 * @returns {number[]} Decoded bytes.
 */
function percentDecodeBytes(value) {
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const hex = value.slice(i + 1, i + 3);
    if (ch === '%' && /^[0-9a-fA-F]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
      continue;
    }
    const codePoint = value.codePointAt(i);
    const cp = codePoint === undefined ? 0 : codePoint;
    if (cp > 0xffff) i += 1;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return bytes;
}

/**
 * Decode UTF-8 bytes, replacing malformed sequences with U+FFFD.
 *
 * @param {number[]} bytes UTF-8 bytes.
 * @returns {string} Decoded text.
 */
function decodeUtf8Bytes(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      i += 1;
      continue;
    }
    let needed;
    let cp;
    if ((first & 0xe0) === 0xc0) {
      needed = 1;
      cp = first & 0x1f;
    } else if ((first & 0xf0) === 0xe0) {
      needed = 2;
      cp = first & 0x0f;
    } else if ((first & 0xf8) === 0xf0) {
      needed = 3;
      cp = first & 0x07;
    } else {
      out += '\ufffd';
      i += 1;
      continue;
    }
    if (i + needed >= bytes.length) {
      out += '\ufffd';
      break;
    }
    let ok = true;
    for (let k = 1; k <= needed; k += 1) {
      const continuation = bytes[i + k];
      if ((continuation & 0xc0) !== 0x80) {
        ok = false;
        break;
      }
      cp = (cp << 6) | (continuation & 0x3f);
    }
    if (!ok) {
      out += '\ufffd';
      i += 1;
      continue;
    }
    i += needed + 1;
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      out += '\ufffd';
      continue;
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

/**
 * Decode an RFC 5987 `ext-value`: `charset'language'percent-encoded-value`.
 *
 * @param {string} raw Raw `filename*` parameter value.
 * @returns {string} Decoded filename (empty when nothing was encoded).
 */
function decodeExtendedFilename(raw) {
  const unquoted = unquoteParamValue(raw);
  let charset = 'utf-8';
  let encoded = unquoted;
  const firstQuote = unquoted.indexOf("'");
  if (firstQuote >= 0) {
    const secondQuote = unquoted.indexOf("'", firstQuote + 1);
    if (secondQuote > firstQuote) {
      const declared = unquoted.slice(0, firstQuote).trim().toLowerCase();
      if (declared) charset = declared;
      encoded = unquoted.slice(secondQuote + 1);
    }
  }
  const bytes = percentDecodeBytes(encoded);
  if (charset === 'iso-8859-1' || charset === 'latin1' || charset === 'latin-1') {
    return bytes.map((byte) => String.fromCharCode(byte)).join('');
  }
  // UTF-8, US-ASCII and any unknown charset are decoded as UTF-8 best-effort.
  return decodeUtf8Bytes(bytes);
}

/**
 * Extract a filename from a `Content-Disposition` header.
 * `filename*` (RFC 5987) wins over `filename`; the returned value is decoded
 * but NOT sanitized — callers must pass it through {@link sanitizeFilename}.
 *
 * @param {unknown} value Raw `Content-Disposition` header value.
 * @returns {string | null} Decoded filename, or `null` when none is present.
 */
export function parseContentDisposition(value) {
  if (typeof value !== 'string') return null;
  const header = value.trim();
  if (!header) return null;

  /** @type {Record<string, string>} */
  const params = {};
  for (const part of splitHeaderParams(header)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (!key || Object.prototype.hasOwnProperty.call(params, key)) continue;
    params[key] = part.slice(eq + 1).trim();
  }

  if (typeof params['filename*'] === 'string' && params['filename*'] !== '') {
    const extended = decodeExtendedFilename(params['filename*']);
    if (extended.trim() !== '') return extended;
  }
  if (typeof params.filename === 'string' && params.filename !== '') {
    const plain = unquoteParamValue(params.filename);
    if (plain.trim() !== '') return plain;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Filename sanitization                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Truncate a string to at most `maxLength` UTF-16 code units without splitting
 * a surrogate pair.
 *
 * @param {string} value Input string.
 * @param {number} maxLength Maximum length in code units.
 * @returns {string} Truncated string.
 */
function truncateCodeUnits(value, maxLength) {
  if (value.length <= maxLength) return value;
  let end = Math.max(0, maxLength);
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Clean a single filename; returns '' when nothing usable remains.
 *
 * @param {unknown} value Raw filename or path.
 * @returns {string} Sanitized filename or ''.
 */
function cleanFilename(value) {
  let raw;
  if (typeof value === 'string') {
    raw = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    raw = String(value);
  } else {
    return '';
  }

  // Keep only the basename: both '\' and '/' are path separators, trailing
  // separators are ignored, and a final '.' or '..' segment is rejected.
  const parts = raw.split(/[\\/]+/);
  let picked = '';
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i].trim();
    if (part !== '') {
      picked = part;
      break;
    }
  }
  if (picked === '' || picked === '.' || picked === '..') return '';
  let name = picked;

  // Drop C0/C1 control characters and Unicode bidi/invisible spoofing characters
  // (zero-width, RLO/LRO/isolates), then replace characters Windows forbids with '_'.
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  name = name.replace(/[<>:"/\\|?*]/g, '_');
  // Leading/trailing spaces and dots are ignored or rejected by Windows.
  name = name.replace(/^[ .]+/, '').replace(/[ .]+$/, '');
  if (name === '') return '';

  // Windows device names are reserved even with an extension (CON.txt); use a
  // leading underscore so the name stays recognisable and is safe everywhere.
  const firstDot = name.indexOf('.');
  const stem = (firstDot === -1 ? name : name.slice(0, firstDot)).trim().toUpperCase();
  if (WINDOWS_RESERVED_NAME.test(stem)) name = `_${name}`;

  // Enforce the length limit while preserving a short extension when possible.
  if (name.length > MAX_FILENAME_LENGTH) {
    const lastDot = name.lastIndexOf('.');
    let base = name;
    let extension = '';
    if (lastDot > 0 && name.length - lastDot <= 32) {
      base = name.slice(0, lastDot).replace(/[. ]+$/g, '');
      extension = name.slice(lastDot);
    }
    const budget = Math.max(0, MAX_FILENAME_LENGTH - extension.length);
    let truncatedBase = truncateCodeUnits(base, budget).replace(/[. ]+$/g, '');
    name = `${truncatedBase}${extension}`;
    if (name.length > MAX_FILENAME_LENGTH) {
      name = truncateCodeUnits(name, MAX_FILENAME_LENGTH).replace(/[. ]+$/g, '');
    }
    if (name === '' || /^\.+$/.test(name)) return '';
  }

  return name;
}

/**
 * Make a server/query-supplied filename safe for display and for the
 * Downloads folder: takes the basename of `/` and `\`, drops control
 * characters, replaces forbidden characters (`<>:"/\|?*`) with `_`, trims
 * leading/trailing spaces and dots, prefixes Windows reserved device names
 * with `_` (`CON.txt` -> `_CON.txt`), caps the length at 180 code units while
 * keeping a short extension, and always returns a non-empty string (falling
 * back to `download.bin`, or the caller fallback when that is usable).
 *
 * @param {unknown} value Raw filename, possibly a path or empty.
 * @param {string} [fallback='download.bin'] Fallback if no usable name remains.
 * @returns {string} Safe, non-empty filename.
 */
export function sanitizeFilename(value, fallback = 'download.bin') {
  const cleaned = cleanFilename(value);
  if (cleaned !== '') return cleaned;
  const fromCaller = cleanFilename(fallback);
  if (fromCaller !== '') return fromCaller;
  return cleanFilename(HARD_FALLBACK_FILENAME) || HARD_FALLBACK_FILENAME;
}

/* -------------------------------------------------------------------------- */
/* Local file safety checks (dangerous extensions & Magic Bytes)              */
/* -------------------------------------------------------------------------- */

/** Danh sách đuôi file thực thi / script cần cảnh báo người dùng trước khi tải. */
export const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.msi',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.scr',
  '.hta',
  '.dll',
  '.reg',
]);

/** Danh sách đuôi tài liệu / media / nén không bao giờ được bắt đầu bằng header PE (`MZ`). */
export const NON_EXECUTABLE_EXTENSIONS = new Set([
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.mp4',
  '.mkv',
  '.zip',
  '.rar',
  '.txt',
  '.docx',
]);

/**
 * Lấy phần mở rộng viết thường (gồm dấu chấm, ví dụ `'.exe'`), hoặc `''` nếu không có.
 * @param {unknown} filename
 * @returns {string}
 */
export function getFileExtension(filename) {
  if (typeof filename !== 'string') return '';
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) return '';
  return trimmed.slice(lastDot).toLowerCase();
}

/**
 * Tên file có thuộc nhóm đuôi thực thi/script nguy hiểm không?
 * @param {unknown} filename
 * @returns {boolean}
 */
export function isDangerousExtension(filename) {
  return DANGEROUS_EXTENSIONS.has(getFileExtension(filename));
}

/**
 * Kiểm tra Magic Bytes đầu file (offset 0): nếu đuôi thuộc nhóm tài liệu/media/nén
 * phổ biến nhưng 2 byte đầu là `0x4D 0x5A` (`MZ` — Windows PE executable) thì báo giả mạo.
 *
 * @param {unknown} filename
 * @param {Uint8Array | ArrayBufferView | ArrayLike<number> | null | undefined} headBytes
 * @returns {{disguised: boolean, extension: string, reason: string}}
 */
export function detectDisguisedExecutable(filename, headBytes) {
  const extension = getFileExtension(filename);
  if (!NON_EXECUTABLE_EXTENSIONS.has(extension)) {
    return { disguised: false, extension, reason: '' };
  }
  let bytes = null;
  if (headBytes instanceof Uint8Array) {
    bytes = headBytes;
  } else if (ArrayBuffer.isView(headBytes)) {
    bytes = new Uint8Array(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
  } else if (headBytes && typeof headBytes.length === 'number') {
    bytes = headBytes;
  }
  if (!bytes || bytes.length < 2) {
    return { disguised: false, extension, reason: '' };
  }
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return {
      disguised: true,
      extension,
      reason: `Cảnh báo bảo mật: phát hiện tệp thực thi Windows (MZ) giả mạo định dạng ${extension}. Đã tự động hủy tải để bảo vệ thiết bị.`,
    };
  }
  return { disguised: false, extension, reason: '' };
}
