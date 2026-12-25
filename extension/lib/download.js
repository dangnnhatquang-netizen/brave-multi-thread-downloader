/**
 * Engine: thăm dò khả năng chia đoạn và tải file đa kết nối HTTP Range.
 *
 * Phạm vi (theo `docs/CONTRACT.md` §4.2):
 * - `probeDownload`: gửi một yêu cầu `Range: bytes=0-0` để biết server có hỗ
 *   trợ Range không và lấy metadata (tên file, tổng dung lượng, ETag...).
 * - `downloadSegments`: chia file thành các đoạn, tải song song bằng một
 *   worker pool hữu hạn và ghi kết quả vào writer qua `writeAt(position, bytes)`.
 *
 * Module này KHÔNG xin quyền, KHÔNG mở tab, KHÔNG ghi file và KHÔNG gọi
 * `writer.close()` / `writer.abort()`: các việc đó thuộc controller/adapter.
 * Mọi request chỉ đi tới đúng URL người dùng đã cung cấp (yêu cầu probe và
 * các đoạn Range), không gọi URL nào do response trả về.
 *
 * Ghi chú về retry: mỗi đoạn được thử tối đa `maxRetries + 1` lần, với backoff
 * `min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attemptIndex)` (attemptIndex
 * 0-based, sleep abort-aware). Được retry khi: status thuộc
 * `isRetryableStatus` (408, 425, 429, 500, 502, 503, 504), `fetch` reject do
 * lỗi mạng, lỗi đọc body/reader, hoặc body ngắn hơn kỳ vọng. KHÔNG retry khi:
 * HTTP 200 giữa chừng, `Content-Range` sai, `Content-Encoding` nén, body dài
 * hơn kỳ vọng, 4xx khác, hoặc đã abort — để không ghi sai dữ liệu hoặc lặp vô
 * ích.
 */

import {
  MAX_THREADS,
  buildRangeHeader,
  chooseChunkSize,
  detectDisguisedExecutable,
  isRetryableStatus,
  makeSegments,
  normalizeThreads,
  parseContentDisposition,
  parseContentRange,
  sanitizeFilename,
  validateHttpUrl,
} from './http.js';

/** Tên file dự phòng khi server và URL đều không cho biết tên. */
const DEFAULT_FALLBACK_NAME = 'download.bin';
/** Số kết nối mặc định. */
const DEFAULT_THREADS = 4;
/** Giá trị `Range` dùng khi probe 1 byte đầu tiên. */
const PROBE_RANGE_HEADER = 'bytes=0-0';
/** Trần tổng dung lượng đang chờ ghi trong pipeline (16 MiB) để xả đều xuống đĩa/native. */
const MAX_INFLIGHT_WRITE_BYTES = 16 * 1024 * 1024;
/** Thời gian chờ không nhận thêm byte trước khi tự hủy & retry chunk bị treo (18 giây). */
const DEFAULT_CHUNK_TIMEOUT_MS = 18000;
/** Thông điệp dùng chung khi URL không hợp lệ (validateHttpUrl đã throw trước). */
const INVALID_URL_MESSAGE = 'Liên kết không hợp lệ. Chỉ hỗ trợ liên kết http:// hoặc https://.';

/* -------------------------------------------------------------------------- */
/* Helpers nhỏ                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Tạo lỗi AbortError chuẩn (DOMException nếu môi trường có, nếu không thì
 * Error với `name = 'AbortError'`).
 *
 * @param {string} [message='Đã hủy tải.'] Thông điệp tiếng Việt.
 * @returns {Error} Lỗi có `name === 'AbortError'`.
 */
function makeAbortError(message = 'Đã hủy tải.') {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, 'AbortError');
    } catch {
      // rơi xuống fallback bên dưới
    }
  }
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Có phải lỗi AbortError không?
 *
 * @param {unknown} error Giá trị bất kỳ (thường là Error).
 * @returns {boolean}
 */
function isAbortError(error) {
  return Boolean(error && typeof error === 'object' && error.name === 'AbortError');
}

/**
 * Đọc một header từ response, chấp nhận cả `Headers` và object thường
 * (không phân biệt hoa/thường) để dễ dùng với fake response trong test.
 *
 * @param {unknown} response Response-like object.
 * @param {string} name Tên header.
 * @returns {string | null} Giá trị header hoặc `null` nếu không có.
 */
function readHeader(response, name) {
  if (!response || typeof response !== 'object') return null;
  const headers = response.headers;
  if (!headers) return null;

  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name);
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? value : String(value);
    } catch {
      return null;
    }
  }

  if (typeof headers === 'object') {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== wanted) continue;
      const value = headers[key];
      if (value === null || value === undefined) return null;
      if (Array.isArray(value)) return value.length ? String(value[0]) : null;
      return typeof value === 'string' ? value : String(value);
    }
  }
  return null;
}

/**
 * Hủy body của response (best-effort), dùng cho probe và các response không
 * được đọc. Không bao giờ throw.
 *
 * @param {unknown} response Response-like object.
 * @returns {Promise<void>}
 */
async function cancelResponseBody(response) {
  try {
    const body = response && response.body;
    if (body && typeof body.cancel === 'function') {
      await body.cancel();
    }
  } catch {
    // Bỏ qua: chỉ cần cố gắng giải phóng kết nối.
  }
}

/**
 * Chuẩn hóa `Content-Encoding` thành chuỗi thường, phân tách bằng dấu phẩy.
 *
 * @param {unknown} response Response-like object.
 * @returns {string} Ví dụ `''`, `'identity'`, `'gzip'`.
 */
function readContentEncoding(response) {
  const raw = readHeader(response, 'content-encoding');
  if (!raw) return '';
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join(', ');
}

/**
 * `Content-Encoding` có phải identity/rỗng không?
 *
 * @param {string} encoding Giá trị đã chuẩn hóa từ {@link readContentEncoding}.
 * @returns {boolean} True khi không có nén (rỗng hoặc chỉ `identity`).
 */
function isIdentityEncoding(encoding) {
  if (!encoding) return true;
  return encoding.split(',').every((part) => part.trim() === 'identity');
}

/**
 * Đọc và parse `Content-Range` của response.
 *
 * @param {unknown} response Response-like object.
 * @returns {{raw: string | null, range: {start: number, end: number, total: number | null} | null}}
 */
function readContentRange(response) {
  const raw = readHeader(response, 'content-range');
  if (!raw) return { raw: null, range: null };
  let parsed = null;
  try {
    parsed = parseContentRange(raw);
  } catch {
    parsed = null;
  }
  return { raw, range: parsed && typeof parsed === 'object' ? parsed : null };
}

/**
 * Xác thực URL và trả về chuỗi URL đích dùng cho `fetch`.
 * `validateHttpUrl` throw lỗi tiếng Việt nếu URL không phải http(s).
 *
 * @param {unknown} url URL người dùng cung cấp.
 * @returns {{target: string}} Chuỗi URL đã trim, dùng để gọi fetch.
 */
function resolveTargetUrl(url) {
  let validated;
  try {
    validated = validateHttpUrl(url);
  } catch (error) {
    throw error;
  }
  if (validated === false || validated === null) {
    throw new Error(INVALID_URL_MESSAGE);
  }

  let target = '';
  if (typeof url === 'string') {
    target = url.trim();
  } else if (url instanceof URL) {
    target = url.href;
  }
  if (!target && typeof validated === 'string') target = validated.trim();
  if (!target && validated instanceof URL) target = validated.href;
  if (!target) throw new Error(INVALID_URL_MESSAGE);

  try {
    const parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(INVALID_URL_MESSAGE);
    }
  } catch (error) {
    if (error instanceof Error && error.message === INVALID_URL_MESSAGE) throw error;
    throw new Error(INVALID_URL_MESSAGE);
  }
  return { target };
}

/**
 * Lấy basename đã decode từ URL (bỏ query/hash).
 *
 * @param {string} urlString URL tuyệt đối.
 * @returns {string} Basename, hoặc `''` nếu không có.
 */
function basenameFromUrl(urlString) {
  if (!urlString) return '';
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return '';
  }
  const slash = parsed.pathname.lastIndexOf('/');
  const last = parsed.pathname.slice(slash + 1);
  if (!last) return '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * Chọn tên file: `Content-Disposition` → basename URL → fallback, rồi
 * `sanitizeFilename` lần cuối.
 *
 * @param {unknown} response Response-like object.
 * @param {string} finalUrl URL cuối cùng (sau redirect nếu có).
 * @param {string} fallback Tên dự phòng đã sanitize.
 * @returns {string} Tên file an toàn, không rỗng.
 */
function resolveFilename(response, finalUrl, fallback) {
  let fromHeader = '';
  const disposition = readHeader(response, 'content-disposition');
  if (disposition) {
    try {
      const parsed = parseContentDisposition(disposition);
      if (typeof parsed === 'string') {
        fromHeader = parsed;
      } else if (parsed && typeof parsed.filename === 'string') {
        // Phòng khi helper trả object; contract hiện trả string.
        fromHeader = parsed.filename;
      }
    } catch {
      fromHeader = '';
    }
  }
  const fromHeaderUsable = typeof fromHeader === 'string' && fromHeader.trim() !== '';
  const candidate = fromHeaderUsable ? fromHeader : basenameFromUrl(finalUrl) || fallback;
  return sanitizeFilename(candidate, fallback);
}

/**
 * Chọn giá trị `If-Range`: ưu tiên ETag mạnh (không bắt đầu bằng `W/`), rồi
 * `Last-Modified`; không có thì `null`.
 *
 * @param {string | null} etag ETag đã trim.
 * @param {string | null} lastModified Last-Modified đã trim.
 * @returns {string | null} Giá trị gửi trong header `If-Range`.
 */
function pickIfRange(etag, lastModified) {
  if (etag && !/^W\//i.test(etag)) return etag;
  if (lastModified) return lastModified;
  return null;
}

/**
 * Chuyển dữ liệu nhị phân nhận được thành `Uint8Array` (hoặc `null` nếu
 * không nhận dạng được).
 *
 * @param {unknown} value ArrayBuffer / ArrayBufferView / mảng byte.
 * @returns {Uint8Array | null}
 */
function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

/**
 * Đọc toàn bộ body từ `ReadableStream` (dự phòng khi response không có
 * `arrayBuffer()`).
 *
 * @param {ReadableStream} body Body stream.
 * @returns {Promise<Uint8Array>} Toàn bộ byte.
 */
async function readStreamBytes(body, onActivity = null, onBytes = null) {
  const reader = body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = toUint8Array(value);
      if (!chunk || chunk.byteLength === 0) continue;
      if (typeof onActivity === 'function') onActivity();
      if (typeof onBytes === 'function') onBytes(chunk.byteLength);
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Bỏ qua: stream có thể đã bị hủy/lỗi.
    }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * Đọc toàn bộ body của một response thành `Uint8Array`.
 * Ưu tiên đọc theo stream `body.getReader()` khi có `onActivity` hoặc `onBytes`
 * để reset timer chống treo và cập nhật tiến độ byte theo thời gian thực.
 *
 * @param {unknown} response Response-like object.
 * @param {(() => void) | null} [onActivity=null]
 * @param {((deltaBytes: number) => void) | null} [onBytes=null]
 * @returns {Promise<Uint8Array>} Toàn bộ byte của body.
 * @throws {Error} Khi response không có dữ liệu đọc được.
 */
async function readResponseBytes(response, onActivity = null, onBytes = null) {
  const body = response && response.body;
  if (
    (typeof onActivity === 'function' || typeof onBytes === 'function') &&
    body &&
    typeof body.getReader === 'function'
  ) {
    return readStreamBytes(body, onActivity, onBytes);
  }
  if (response && typeof response.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    const bytes = toUint8Array(buffer);
    if (bytes) {
      if (typeof onActivity === 'function') onActivity();
      if (typeof onBytes === 'function' && bytes.byteLength > 0) onBytes(bytes.byteLength);
      return bytes;
    }
    throw new Error('Dữ liệu trả về từ máy chủ không phải dạng nhị phân.');
  }
  if (body && typeof body.getReader === 'function') {
    return readStreamBytes(body, onActivity, onBytes);
  }
  throw new Error('Máy chủ trả về phản hồi không có dữ liệu đọc được.');
}

/**
 * Ngủ `ms` mili-giây nhưng reject AbortError ngay khi `signal` bị abort.
 * Dùng cho backoff retry: khi người dùng hủy hoặc worker khác lỗi (signal nội
 * bộ abort), worker không phải chờ hết thời gian backoff.
 *
 * @param {number} ms Thời gian chờ (mili-giây, >= 0).
 * @param {AbortSignal} signal Signal nội bộ của lượt tải.
 * @returns {Promise<void>}
 */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError());
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(makeAbortError());
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Kiểm tra danh sách đoạn tải phủ kín `[0, totalBytes)` và liên tiếp nhau.
 *
 * @param {unknown} segments Kết quả của `makeSegments`.
 * @param {number} totalBytes Tổng dung lượng file.
 * @throws {Error} Khi danh sách đoạn không hợp lệ.
 */
function assertSegmentsCoverFile(segments, totalBytes) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('Không chia được đoạn tải cho file này. Hãy thử lại.');
  }
  let expectedStart = 0;
  for (const segment of segments) {
    if (
      !segment ||
      typeof segment !== 'object' ||
      !Number.isInteger(segment.start) ||
      !Number.isInteger(segment.end) ||
      segment.start !== expectedStart ||
      segment.end < segment.start ||
      segment.end >= totalBytes
    ) {
      throw new Error('Danh sách đoạn tải không hợp lệ (không phủ kín file). Hãy thử lại.');
    }
    expectedStart = segment.end + 1;
  }
  if (expectedStart !== totalBytes) {
    throw new Error('Danh sách đoạn tải không hợp lệ (không phủ kín file). Hãy thử lại.');
  }
}

/* -------------------------------------------------------------------------- */
/* probeDownload                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Thăm dò khả năng tải chia đoạn của một URL.
 *
 * Gửi `GET` với `Range: bytes=0-0`, hủy body ngay sau khi nhận header (không
 * tải cả file), từ chối response bị nén (`Content-Encoding` không phải
 * identity/rỗng), rồi:
 * - HTTP 206 + `Content-Range: bytes 0-0/TOTAL` (TOTAL > 0): `supportsRanges: true`,
 *   `totalBytes = TOTAL`.
 * - HTTP 200 + `Content-Length` > 0: `supportsRanges: false`, `totalBytes = Content-Length`
 *   (server bỏ qua Range và trả toàn bộ file; không đọc body).
 * - Còn lại: throw lỗi tiếng Việt rõ ràng.
 *
 * Không retry; lỗi mạng (không phải abort) được bọc thành thông báo tiếng Việt
 * kèm `cause`.
 *
 * @param {string} url URL http(s) cần kiểm tra.
 * @param {object} [options] Tuỳ chọn.
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] Hàm fetch (tiêm để test).
 * @param {'include' | 'omit'} [options.credentials='include'] Chế độ gửi cookie.
 * @param {AbortSignal} [options.signal] Signal hủy; nếu đã abort hoặc abort giữa chừng thì throw AbortError.
 * @param {string} [options.fallbackName='download.bin'] Tên dự phòng khi không suy ra được tên file.
 * @returns {Promise<{
 *   url: string,
 *   finalUrl: string,
 *   filename: string,
 *   totalBytes: number,
 *   supportsRanges: boolean,
 *   contentType: string,
 *   etag: string | null,
 *   lastModified: string | null,
 *   ifRange: string | null
 * }>} Metadata đã kiểm tra. `ifRange` ưu tiên ETag mạnh rồi Last-Modified.
 */
export async function probeDownload(
  url,
  {
    fetchImpl = globalThis.fetch,
    credentials = 'include',
    signal,
    fallbackName = DEFAULT_FALLBACK_NAME,
  } = {},
) {
  if (signal && signal.aborted) throw makeAbortError();

  const { target } = resolveTargetUrl(url);
  if (typeof fetchImpl !== 'function') {
    throw new Error('Không thể kiểm tra liên kết: trình duyệt không hỗ trợ fetch.');
  }

  const safeFallbackName = sanitizeFilename(
    fallbackName || DEFAULT_FALLBACK_NAME,
    DEFAULT_FALLBACK_NAME,
  );

  /** @type {any} */
  let response;
  try {
    response = await fetchImpl(target, {
      method: 'GET',
      headers: { Range: PROBE_RANGE_HEADER },
      credentials,
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if ((signal && signal.aborted) || isAbortError(error)) throw makeAbortError();
    throw new Error(
      'Không kết nối được tới máy chủ để kiểm tra liên kết. Hãy kiểm tra mạng và liên kết rồi thử lại.',
      { cause: error },
    );
  }

  // Chỉ cần header: luôn hủy body để không tải toàn bộ file (nhất là với 200).
  await cancelResponseBody(response);
  if (signal && signal.aborted) throw makeAbortError();

  if (!response || typeof response.status !== 'number') {
    throw new Error('Máy chủ trả về phản hồi không hợp lệ khi kiểm tra liên kết.');
  }
  const status = response.status;

  const encoding = readContentEncoding(response);
  if (!isIdentityEncoding(encoding)) {
    throw new Error(
      `Máy chủ trả về nội dung đã nén (Content-Encoding: ${encoding}). Không thể kiểm tra hoặc tải chia đoạn an toàn; hãy dùng tải thường.`,
    );
  }

  let totalBytes;
  let supportsRanges;

  if (status === 206) {
    const { raw, range } = readContentRange(response);
    if (!range) {
      throw new Error(
        'Máy chủ trả về Content-Range không hợp lệ hoặc bị thiếu khi kiểm tra chia đoạn. Không thể tải chia đoạn.',
      );
    }
    const start = Number(range.start);
    const end = Number(range.end);
    const total = range.total === null || range.total === undefined ? NaN : Number(range.total);
    if (!Number.isFinite(start) || start !== 0 || !Number.isFinite(end) || end !== 0) {
      throw new Error(
        `Máy chủ trả về Content-Range không khớp yêu cầu bytes=0-0 (nhận ${raw || 'không có'}). Không thể tải chia đoạn.`,
      );
    }
    if (!Number.isFinite(total) || total <= 0 || !Number.isInteger(total)) {
      throw new Error(
        'Máy chủ không cung cấp tổng dung lượng file hợp lệ trong Content-Range. Không thể tải chia đoạn.',
      );
    }
    totalBytes = total;
    supportsRanges = true;
  } else if (status === 200) {
    const rawLength = readHeader(response, 'content-length');
    const length = rawLength === null ? NaN : Number(rawLength.trim());
    if (!Number.isFinite(length) || length <= 0 || !Number.isInteger(length)) {
      throw new Error(
        'Máy chủ không cung cấp kích thước file hợp lệ (Content-Length). Không thể tải file này.',
      );
    }
    totalBytes = length;
    supportsRanges = false;
  } else if (status === 416) {
    throw new Error(
      'Máy chủ từ chối yêu cầu Range (HTTP 416). File có thể rỗng hoặc server không hỗ trợ tải chia đoạn; hãy dùng tải thường.',
    );
  } else {
    throw new Error(
      `Máy chủ trả về HTTP ${status}. Không thể kiểm tra khả năng chia đoạn; hãy thử lại sau hoặc dùng tải thường.`,
    );
  }

  const finalUrl =
    typeof response.url === 'string' && response.url.trim() ? response.url.trim() : url;
  const rawEtag = readHeader(response, 'etag');
  const rawLastModified = readHeader(response, 'last-modified');
  const etag = rawEtag && rawEtag.trim() ? rawEtag.trim() : null;
  const lastModified = rawLastModified && rawLastModified.trim() ? rawLastModified.trim() : null;
  const contentType = (readHeader(response, 'content-type') || '').trim();
  const filename = resolveFilename(response, finalUrl, safeFallbackName);

  return {
    url,
    finalUrl,
    filename,
    totalBytes,
    supportsRanges,
    contentType,
    etag,
    lastModified,
    ifRange: pickIfRange(etag, lastModified),
  };
}

/* -------------------------------------------------------------------------- */
/* downloadSegments                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Tải file thành nhiều đoạn HTTP Range song song và ghi vào writer.
 *
 * Worker pool có tối đa `min(threads, segments.length)` worker; mỗi worker
 * nhận đoạn kế tiếp khi rảnh. Mỗi đoạn:
 * - gửi `GET` với `Range: bytes=start-end` và `If-Range` (nếu có);
 * - chỉ chấp nhận HTTP 206 có `Content-Range` khớp đúng `start`, `end`,
 *   `total === totalBytes`, `Content-Encoding` identity/rỗng và body đúng độ
 *   dài; HTTP 200 giữa chừng được coi là "server không còn hỗ trợ
 *   Range/file đã thay đổi" (lỗi dứt điểm);
 * - được retry tối đa `maxRetries` lần với backoff
 *   `min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attemptIndex)` (attemptIndex
 *   0-based, sleep abort-aware) khi: status retryable, `fetch` reject do lỗi
 *   mạng, lỗi đọc body/reader, hoặc body ngắn hơn kỳ vọng. KHÔNG retry khi
 *   HTTP 200 giữa chừng, `Content-Range` sai, `Content-Encoding` nén, body dài
 *   hơn kỳ vọng, 4xx khác, hoặc đã abort;
 * - chỉ ghi khi đã đọc đủ body: `await writer.writeAt(start, bytes)`;
 * - gọi `onProgress` lúc bắt đầu (`downloadedBytes: 0`) và sau mỗi lần ghi
 *   thành công; object gồm `{ downloadedBytes, totalBytes, completedChunks,
 *   totalChunks, percent }`. Callback lỗi bị bỏ qua, không làm hỏng tải.
 *
 * Dừng và hủy: nếu một worker gặp lỗi thật (không phải abort), worker đó ghi
 * nhận lỗi đầu tiên, abort signal nội bộ để dừng các worker còn lại, chờ tất
 * cả worker kết thúc rồi reject đúng lỗi đầu tiên đó. Nếu `signal` bên ngoài
 * abort, các worker dừng, chờ hết và reject AbortError (ưu tiên hơn lỗi
 * worker). Engine **không** gọi `writer.close()`/`writer.abort()` và không
 * gọi `onProgress` sau khi đã abort.
 *
 * Writer chỉ cần một phương thức `writeAt(position, bytes)`; có thể chạy tuần
 * tự nội bộ (promise chain) dù các worker ghi lệch thứ tự — engine luôn
 * `await` từng lần ghi nên dữ liệu được ghi đúng vị trí.
 *
 * @param {object} options Tuỳ chọn.
 * @param {string} options.url URL http(s) của file.
 * @param {number} options.totalBytes Tổng dung lượng file (số nguyên > 0), lấy từ `probeDownload`.
 * @param {number} [options.threads=4] Số kết nối song song (được kẹp 1..8 qua `normalizeThreads`).
 * @param {{writeAt: (position: number, bytes: Uint8Array) => Promise<void> | void}} options.writer
 *   Bộ ghi file; engine chỉ gọi `writeAt`, không gọi các phương thức vòng đời khác.
 * @param {'include' | 'omit'} [options.credentials='include'] Chế độ gửi cookie.
 * @param {string | null} [options.ifRange=null] Giá trị `If-Range` (từ `probeDownload.ifRange`).
 * @param {AbortSignal} [options.signal] Signal hủy bên ngoài.
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] Hàm fetch (tiêm để test).
 * @param {number | null} [options.chunkSize=null] Kích thước đoạn; `null`/không truyền thì dùng `chooseChunkSize(totalBytes, threads)`.
 * @param {number} [options.maxRetries=3] Số lần retry tối đa cho một đoạn (status retryable, lỗi mạng, lỗi đọc body, body ngắn hơn kỳ vọng).
 * @param {number} [options.retryBaseDelayMs=500] Delay cơ bản của backoff (ms).
 * @param {number} [options.retryMaxDelayMs=8000] Delay tối đa của backoff (ms).
 * @param {((progress: {downloadedBytes: number, totalBytes: number, completedChunks: number, totalChunks: number, percent: number}) => void) | null} [options.onProgress=null]
 *   Callback tiến độ: gọi một lần lúc bắt đầu (`downloadedBytes: 0`, `completedChunks: 0`, `percent: 0`) và sau mỗi lần ghi thành công. Lỗi trong callback bị nuốt.
 * @returns {Promise<{totalBytes: number, chunkSize: number, chunkCount: number, threads: number, downloadedBytes: number}>}
 *   Summary khi tất cả đoạn đã ghi xong. `threads` là số worker thực dùng.
 * @throws {Error} Lỗi đầu tiên của worker, hoặc AbortError khi `signal` bên ngoài abort.
 */
export async function downloadSegments({
  url,
  totalBytes,
  filename = '',
  checkMagicBytes = true,
  threads = DEFAULT_THREADS,
  writer,
  credentials = 'include',
  ifRange = null,
  signal,
  fetchImpl = globalThis.fetch,
  chunkSize = null,
  maxRetries = 3,
  retryBaseDelayMs = 500,
  retryMaxDelayMs = 8000,
  chunkTimeoutMs = DEFAULT_CHUNK_TIMEOUT_MS,
  completedSegments = null,
  onSegmentComplete = null,
  onProgress = null,
  onStreamProgress = null,
} = {}) {
  if (signal && signal.aborted) throw makeAbortError();

  const { target } = resolveTargetUrl(url);

  if (!Number.isFinite(totalBytes) || !Number.isInteger(totalBytes) || totalBytes <= 0) {
    throw new Error('Tổng dung lượng file không hợp lệ. Không thể tải chia đoạn.');
  }
  if (!writer || typeof writer.writeAt !== 'function') {
    throw new Error('Bộ ghi dữ liệu không hợp lệ: thiếu hàm writeAt(position, bytes).');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Không thể tải: trình duyệt không hỗ trợ fetch.');
  }

  // threads: normalizeThreads đã kẹp 1..16; kẹp lại cho chắc nếu helper đổi hành vi.
  const normalizedThreads = Number(normalizeThreads(threads));
  const requestedThreads = Number.isFinite(normalizedThreads)
    ? Math.min(MAX_THREADS, Math.max(1, Math.floor(normalizedThreads)))
    : DEFAULT_THREADS;

  /** @type {number} */
  let effectiveChunkSize;
  if (chunkSize === null || chunkSize === undefined) {
    effectiveChunkSize = chooseChunkSize(totalBytes, requestedThreads);
  } else if (Number.isFinite(chunkSize) && chunkSize > 0) {
    // Dùng đúng giá trị caller truyền (không kẹp MIN/MAX); làm tròn xuống
    // giống makeSegments để summary phản ánh kích thước thực dùng.
    effectiveChunkSize = Math.max(1, Math.floor(chunkSize));
  } else {
    throw new Error('Kích thước mỗi đoạn không hợp lệ. Hãy kiểm tra lại số kết nối rồi thử lại.');
  }
  if (!Number.isFinite(effectiveChunkSize) || effectiveChunkSize <= 0) {
    throw new Error('Không tính được kích thước mỗi đoạn tải. Hãy thử lại.');
  }
  effectiveChunkSize = Math.max(1, Math.floor(effectiveChunkSize));

  let segments;
  try {
    segments = makeSegments(totalBytes, effectiveChunkSize);
  } catch (error) {
    throw new Error('Không chia được đoạn tải cho file này. Hãy thử lại.', { cause: error });
  }
  assertSegmentsCoverFile(segments, totalBytes);

  // Chuẩn hóa tham số retry.
  const maxRetryCount = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 3;
  const delayBase =
    Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs > 0 ? retryBaseDelayMs : 0;
  const delayCap =
    Number.isFinite(retryMaxDelayMs) && retryMaxDelayMs >= 0 ? retryMaxDelayMs : 8000;
  /** @param {number} retryIndex Chỉ số lần retry (0-based). @returns {number} */
  const retryDelayFor = (retryIndex) => Math.min(delayCap, delayBase * 2 ** retryIndex);

  const ifRangeValue = typeof ifRange === 'string' ? ifRange.trim() : '';
  const chunkCount = segments.length;

  // Các đoạn đã tải xong từ phiên trước (Resume): bỏ qua khi chia việc cho worker
  // và cộng sẵn vào downloadedBytes/completedChunks để giữ nguyên tiến độ %.
  const completedSet = new Set();
  if (completedSegments && typeof completedSegments[Symbol.iterator] === 'function') {
    for (const rawIndex of completedSegments) {
      const idx = Number(rawIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < chunkCount) {
        completedSet.add(idx);
      }
    }
  }

  let downloadedBytes = 0;
  let inFlightBytes = 0;
  let lastStreamEmitAt = 0;
  let completedChunks = 0;
  for (const idx of completedSet) {
    downloadedBytes += segments[idx].end - segments[idx].start + 1;
    completedChunks += 1;
  }

  const remainingCount = chunkCount - completedChunks;
  const workerCount = Math.min(requestedThreads, Math.max(0, remainingCount));
  // Giới hạn worker hoạt động động: tự hạ một nửa khi server báo quá tải (429/503).
  let activeLimit = workerCount;

  // Signal nội bộ: abort khi lỗi một worker, hoặc khi signal bên ngoài abort.
  const runController = new AbortController();
  const runSignal = runController.signal;
  let externalAborted = false;
  let firstError = null;
  let nextIndex = 0;

  const onExternalAbort = () => {
    externalAborted = true;
    try {
      runController.abort();
    } catch {
      // AbortController.abort hiếm khi throw; bỏ qua để không che lỗi chính.
    }
  };
  if (signal) {
    if (signal.aborted) {
      externalAborted = true;
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  /**
   * Ném AbortError nếu người dùng hủy, hoặc lỗi đầu tiên nếu worker khác đã
   * làm dừng lượt tải. Không làm gì nếu vẫn đang chạy.
   */
  const throwIfStopped = () => {
    if (externalAborted) throw makeAbortError();
    if (runSignal.aborted) throw firstError || makeAbortError();
  };

  /**
   * Tạo tham số fetch cho một đoạn Range.
   *
   * @param {{start: number, end: number}} segment Đoạn cần tải.
   * @returns {RequestInit} Tham số fetch.
   */
  const buildRangeRequest = (segment, attemptSignal = runSignal) => {
    /** @type {Record<string, string>} */
    const headers = { Range: buildRangeHeader(segment.start, segment.end) };
    if (ifRangeValue) headers['If-Range'] = ifRangeValue;
    return {
      method: 'GET',
      headers,
      credentials,
      signal: attemptSignal,
      cache: 'no-store',
    };
  };

  // Pipeline ghi bất đồng bộ + backpressure theo cả số lệnh (<= 3) và tổng dung lượng
  // (<= 16 MiB) để xả đều xuống Native Host, tránh bơm đầy RAM rồi tất cả worker khựng lại.
  const maxPendingWrites = Math.max(1, Math.min(workerCount, 3));
  const maxInFlightBytes = MAX_INFLIGHT_WRITE_BYTES;
  let pendingWrites = 0;
  let pendingWriteBytes = 0;
  /** @type {Set<Promise<void>>} */
  const pendingWritePromises = new Set();
  /** @type {Array<() => void>} */
  const writeWaiters = [];

  const hasWriteCapacity = () =>
    pendingWrites === 0 ||
    (pendingWrites < maxPendingWrites && pendingWriteBytes < maxInFlightBytes);

  const notifyWriteWaiter = () => {
    while (hasWriteCapacity() && writeWaiters.length > 0) {
      const wake = writeWaiters.shift();
      if (wake) wake();
    }
  };

  const waitForWriteCapacity = () => {
    throwIfStopped();
    if (hasWriteCapacity()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = writeWaiters.indexOf(onReady);
        if (idx >= 0) writeWaiters.splice(idx, 1);
        reject(externalAborted ? makeAbortError() : firstError || makeAbortError());
      };
      const onReady = () => {
        runSignal.removeEventListener('abort', onAbort);
        resolve();
      };
      runSignal.addEventListener('abort', onAbort, { once: true });
      writeWaiters.push(onReady);
    });
  };

  /**
   * Đẩy một đoạn vào pipeline ghi bất đồng bộ; giải phóng buffer ngay sau khi ghi.
   * Lỗi ghi đầu tiên sẽ lập tức abort toàn bộ lượt tải.
   */
  const dispatchWrite = (segment, segmentIndex, bytes, expectedLength, streamedBytes = 0) => {
    let pendingBuf = bytes;
    let pendingStreamed = streamedBytes;
    const byteLen = bytes.byteLength;
    pendingWrites += 1;
    pendingWriteBytes += byteLen;
    const run = (async () => {
      let data = pendingBuf;
      pendingBuf = null;
      try {
        throwIfStopped();
        await writer.writeAt(segment.start, data);
        data = null;
        throwIfStopped();
        downloadedBytes += expectedLength;
        if (pendingStreamed > 0) {
          inFlightBytes = Math.max(0, inFlightBytes - pendingStreamed);
          pendingStreamed = 0;
        }
        completedChunks += 1;
        if (typeof onSegmentComplete === 'function') {
          try {
            const maybePromise = onSegmentComplete(segmentIndex, segment);
            if (maybePromise && typeof maybePromise.then === 'function') {
              maybePromise.then(undefined, () => {});
            }
          } catch {
            // Callback lỗi không làm hỏng lượt tải.
          }
        }
        emitProgress();
        emitStreamProgress(true);
      } catch (error) {
        data = null;
        if (externalAborted || runSignal.aborted) return;
        if (!firstError) firstError = error;
        try {
          runController.abort();
        } catch {
          // Bỏ qua.
        }
      } finally {
        data = null;
        if (pendingStreamed > 0) {
          inFlightBytes = Math.max(0, inFlightBytes - pendingStreamed);
          pendingStreamed = 0;
        }
        pendingWrites = Math.max(0, pendingWrites - 1);
        pendingWriteBytes = Math.max(0, pendingWriteBytes - byteLen);
        notifyWriteWaiter();
      }
    })();

    pendingWritePromises.add(run);
    run.finally(() => pendingWritePromises.delete(run));
    return run;
  };

  /**
   * Báo tiến độ byte streaming theo thời gian thực (bao gồm các byte đã nhận qua mạng
   * nhưng chunk chưa ghi xong xuống đĩa) để UI tính tốc độ mượt, tránh nhảy răng cưa.
   */
  const emitStreamProgress = (force = false) => {
    if (typeof onStreamProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastStreamEmitAt < 100) return;
    lastStreamEmitAt = now;
    const liveBytes = Math.min(totalBytes, Math.max(downloadedBytes, downloadedBytes + inFlightBytes));
    const percent = totalBytes > 0 ? Math.min(100, (liveBytes / totalBytes) * 100) : 0;
    const progress = {
      downloadedBytes: liveBytes,
      writtenBytes: downloadedBytes,
      totalBytes,
      completedChunks,
      totalChunks: chunkCount,
      percent,
    };
    try {
      const maybePromise = onStreamProgress(progress);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(undefined, () => {});
      }
    } catch {
      // Callback giao diện lỗi không được làm hỏng lượt tải.
    }
  };

  /**
   * Báo tiến độ cho controller nếu có callback. Object luôn có
   * `{ downloadedBytes, totalBytes, completedChunks, totalChunks, percent }`;
   * lỗi trong callback bị nuốt để không làm hỏng lượt tải.
   */
  const emitProgress = () => {
    if (typeof onProgress !== 'function') return;
    const percent = totalBytes > 0 ? Math.min(100, (downloadedBytes / totalBytes) * 100) : 0;
    const progress = {
      downloadedBytes,
      totalBytes,
      completedChunks,
      totalChunks: chunkCount,
      percent,
    };
    try {
      const maybePromise = onProgress(progress);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(undefined, () => {});
      }
    } catch {
      // Callback giao diện lỗi không được làm hỏng lượt tải.
    }
  };

  /**
   * Tải một đoạn (có retry cho status retryable, lỗi mạng, lỗi đọc body và
   * body ngắn hơn kỳ vọng) rồi ghi vào writer và báo tiến độ. Ném lỗi đầu
   * tiên gặp phải; không tự ghi nhận `firstError`.
   *
   * @param {{start: number, end: number}} segment Đoạn cần tải.
   * @returns {Promise<void>}
   */
  const effectiveChunkTimeoutMs =
    Number.isFinite(chunkTimeoutMs) && chunkTimeoutMs > 0 ? Math.floor(chunkTimeoutMs) : 0;

  const requestSegment = async (segment, segmentIndex) => {
    const expectedLength = segment.end - segment.start + 1;
    let retryIndex = 0;

    for (;;) {
      throwIfStopped();

      // Timeout chống treo theo từng attempt: nếu quá `effectiveChunkTimeoutMs` (mặc định 18s)
      // không nhận thêm byte nào, tự abort riêng attempt đó để retry thay vì kéo tốc độ tụt sâu.
      const attemptController = new AbortController();
      let timedOut = false;
      let stallTimer = null;
      let attemptStreamedBytes = 0;

      const onChunkBytes = (delta) => {
        if (!(delta > 0)) return;
        attemptStreamedBytes += delta;
        inFlightBytes += delta;
        emitStreamProgress(false);
      };
      const rollbackAttemptStreamBytes = () => {
        if (attemptStreamedBytes > 0) {
          inFlightBytes = Math.max(0, inFlightBytes - attemptStreamedBytes);
          attemptStreamedBytes = 0;
          emitStreamProgress(false);
        }
      };

      const clearStallTimer = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };
      const resetStallTimer = () => {
        clearStallTimer();
        if (effectiveChunkTimeoutMs > 0 && !attemptController.signal.aborted) {
          stallTimer = setTimeout(() => {
            timedOut = true;
            try { attemptController.abort(); } catch {}
          }, effectiveChunkTimeoutMs);
        }
      };
      const onRunAbort = () => {
        clearStallTimer();
        try { attemptController.abort(); } catch {}
      };
      runSignal.addEventListener('abort', onRunAbort, { once: true });
      resetStallTimer();

      /** @type {any} */
      let response;
      try {
        try {
          response = await fetchImpl(target, buildRangeRequest(segment, attemptController.signal));
        } catch (error) {
          if (externalAborted) throw makeAbortError();
          if (runSignal.aborted) throw firstError || makeAbortError();
          if (!timedOut && isAbortError(error)) throw error;
          // Lỗi mạng hoặc timeout không phản hồi: retry theo backoff.
          if (retryIndex < maxRetryCount) {
            const waitMs = retryDelayFor(retryIndex);
            retryIndex += 1;
            clearStallTimer();
            await sleepAbortable(waitMs, runSignal);
            continue;
          }
          throw new Error(
            timedOut
              ? 'Kết nối bị treo quá thời gian chờ trong lúc tải. Hãy thử lại.'
              : 'Không kết nối được tới máy chủ trong lúc tải. Hãy kiểm tra mạng rồi thử lại.',
            { cause: error },
          );
        }

        resetStallTimer();

        if (!response || typeof response.status !== 'number') {
          await cancelResponseBody(response);
          throw new Error('Máy chủ trả về phản hồi không hợp lệ trong lúc tải. Hãy thử lại.');
        }

        // Abort có thể đến đúng lúc response vừa về: hủy body rồi dừng.
        if (externalAborted || runSignal.aborted) {
          await cancelResponseBody(response);
          throwIfStopped();
        }

        const status = response.status;

        if (status === 206) {
          const encoding = readContentEncoding(response);
          if (!isIdentityEncoding(encoding)) {
            await cancelResponseBody(response);
            throw new Error(
              `Máy chủ trả về nội dung đã nén (Content-Encoding: ${encoding}). Không thể tải chia đoạn an toàn; hãy dùng tải thường.`,
            );
          }

          const { raw: rawContentRange, range } = readContentRange(response);
          if (!range) {
            await cancelResponseBody(response);
            throw new Error(
              'Máy chủ trả về Content-Range không hợp lệ hoặc bị thiếu trong lúc tải. Không thể ghi dữ liệu chưa được kiểm chứng.',
            );
          }
          const start = Number(range.start);
          const end = Number(range.end);
          const total =
            range.total === null || range.total === undefined ? NaN : Number(range.total);
          if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start !== segment.start ||
            end !== segment.end ||
            !Number.isFinite(total) ||
            total !== totalBytes
          ) {
            await cancelResponseBody(response);
            throw new Error(
              `Server trả về Content-Range không khớp (mong đợi bytes ${segment.start}-${segment.end}/${totalBytes}, nhận ${rawContentRange || 'không có'}). File đã thay đổi hoặc server không còn hỗ trợ Range.`,
            );
          }

          /** @type {Uint8Array} */
          let bodyBytes;
          try {
            bodyBytes = await readResponseBytes(response, resetStallTimer, onChunkBytes);
          } catch (error) {
            if (externalAborted) throw makeAbortError();
            if (runSignal.aborted) throw firstError || makeAbortError();
            if (!timedOut && isAbortError(error)) throw error;
            // Lỗi đọc body/reader hoặc timeout giữa chừng: được retry.
            if (retryIndex < maxRetryCount) {
              await cancelResponseBody(response);
              const waitMs = retryDelayFor(retryIndex);
              retryIndex += 1;
              clearStallTimer();
              await sleepAbortable(waitMs, runSignal);
              continue;
            }
            throw new Error(
              timedOut
                ? 'Kết nối tải đoạn bị treo giữa chừng. Hãy thử lại.'
                : 'Không đọc được dữ liệu tải về. Hãy kiểm tra mạng rồi thử lại.',
              { cause: error },
            );
          }

          clearStallTimer();

          if (bodyBytes.byteLength < expectedLength) {
            if (retryIndex < maxRetryCount) {
              const waitMs = retryDelayFor(retryIndex);
              retryIndex += 1;
              await sleepAbortable(waitMs, runSignal);
              continue;
            }
            throw new Error(
              `Dữ liệu nhận về không đủ byte (cần ${expectedLength} byte, nhận ${bodyBytes.byteLength} byte). File có thể đã thay đổi hoặc kết nối bị ngắt.`,
            );
          }
          if (bodyBytes.byteLength > expectedLength) {
            throw new Error(
              `Dữ liệu nhận về dài hơn kỳ vọng (cần ${expectedLength} byte, nhận ${bodyBytes.byteLength} byte). File có thể đã thay đổi hoặc server trả sai đoạn.`,
            );
          }

          if (checkMagicBytes !== false && segment.start === 0 && filename) {
            const magicCheck = detectDisguisedExecutable(filename, bodyBytes);
            if (magicCheck.disguised) {
              throw new Error(magicCheck.reason);
            }
          }

          throwIfStopped();

          const chunkData = bodyBytes;
          bodyBytes = null;
          const handedStreamBytes = attemptStreamedBytes;
          attemptStreamedBytes = 0;
          dispatchWrite(segment, segmentIndex, chunkData, expectedLength, handedStreamBytes);
          return;
        }

        if (status === 200) {
          await cancelResponseBody(response);
          throw new Error(
            'Lỗi: server không còn hỗ trợ Range/file đã thay đổi (HTTP 200). Không thể tiếp tục tải chia đoạn.',
          );
        }

        await cancelResponseBody(response);

        if (isRetryableStatus(status)) {
          if ((status === 429 || status === 503) && activeLimit > 1) {
            activeLimit = Math.max(1, Math.floor(activeLimit / 2));
          }
          if (retryIndex < maxRetryCount) {
            const waitMs = retryDelayFor(retryIndex);
            retryIndex += 1;
            clearStallTimer();
            await sleepAbortable(waitMs, runSignal);
            continue;
          }
          throw new Error(
            `Máy chủ trả về HTTP ${status} sau ${maxRetryCount + 1} lần thử. Hãy thử lại sau ít phút.`,
          );
        }

        throw new Error(`Máy chủ trả về HTTP ${status}. Không thể tải tiếp.`);
      } finally {
        clearStallTimer();
        rollbackAttemptStreamBytes();
        runSignal.removeEventListener('abort', onRunAbort);
      }
    }
  };

  /**
   * Một worker: lấy đoạn kế tiếp cho tới khi hết đoạn. Lỗi thật đầu tiên được
   * ghi nhận và abort signal nội bộ để dừng các worker khác.
   *
   * @param {number} workerIndex Chỉ số worker (0-based).
   * @returns {Promise<void>}
   */
  const worker = async (workerIndex) => {
    for (;;) {
      throwIfStopped();
      if (workerIndex >= activeLimit) return;
      await waitForWriteCapacity();
      throwIfStopped();
      if (workerIndex >= activeLimit) return;
      let index = nextIndex;
      nextIndex += 1;
      while (index < chunkCount && completedSet.has(index)) {
        index = nextIndex;
        nextIndex += 1;
      }
      if (index >= chunkCount) return;

      try {
        await requestSegment(segments[index], index);
      } catch (error) {
        if (externalAborted) throw makeAbortError();
        if (runSignal.aborted) throw firstError || makeAbortError();
        if (!firstError) firstError = error;
        try {
          runController.abort();
        } catch {
          // Bỏ qua.
        }
        throw firstError;
      }
    }
  };

  // Báo tiến độ ban đầu (0 byte) trước khi worker bắt đầu tải.
  emitProgress();

  const workers = [];
  for (let i = 0; i < workerCount; i += 1) workers.push(worker(i));

  /** @type {PromiseSettledResult<void>[]} */
  let results;
  try {
    results = await Promise.allSettled(workers);
    // Đợi toàn bộ các lệnh ghi đang chạy trong pipeline hoàn tất trước khi kết thúc.
    while (pendingWritePromises.size > 0) {
      await Promise.allSettled(Array.from(pendingWritePromises));
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  if (externalAborted) throw makeAbortError();
  if (firstError) throw firstError;

  const rejected = results.find((result) => result.status === 'rejected');
  if (rejected) throw rejected.reason;

  return {
    totalBytes,
    chunkSize: effectiveChunkSize,
    chunkCount,
    threads: workerCount,
    downloadedBytes,
  };
}
