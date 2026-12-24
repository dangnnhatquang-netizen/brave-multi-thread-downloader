#!/usr/bin/env node
// Fixture HTTP server cho Segmented Downloader (chỉ localhost, không dependency).
//
// Chạy CLI:   node tests/range-server.mjs [--port 8787] [--size-mb 32] [--throttle-kbps N] [--name demo.bin]
// Hoặc dùng:  import { startRangeServer } from './range-server.mjs'
//
// Endpoint:
//   GET  /            trang HTML hướng dẫn + link /file, /no-range, /blob
//   GET  /file        file tất định (deterministic), hỗ trợ Range/If-Range/ETag/Last-Modified,
//                     Content-Disposition: attachment
//   GET  /no-range    luôn 200 + full body (bỏ qua Range), dùng để thử fallback tải thường
//   GET  /sha256      JSON { sha256, size } của nội dung /file
//   GET  /blob        trang HTML tạo Blob + blob URL rồi bấm <a download> (kiểm tra SW bỏ qua blob)
//   GET  /favicon.ico 204
//
// Nội dung file được sinh tại chỗ theo từng block 64 KiB, hoàn toàn tất định theo offset
// (không phụ thuộc kích thước file hay tên), nên ghép các Range lại phải cho đúng hash /sha256.

import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const KiB = 1024;
const MiB = 1024 * 1024;
const BLOCK_SIZE = 64 * 1024;
const STREAM_SLICE = 16 * 1024;
const HASH_SLICE = 256 * 1024;
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_SIZE_MB = 32;
const DEFAULT_NAME = 'fixture.bin';
const ETAG_REVISION = 'v1';
const ALLOWED_METHODS = 'GET, HEAD, OPTIONS';

// ---------------------------------------------------------------------------
// Nội dung tất định
// ---------------------------------------------------------------------------

/**
 * Sinh block 64 KiB thứ `blockIndex`. Mỗi byte chỉ phụ thuộc (blockIndex, vị trí trong block),
 * không phụ thuộc kích thước file. Dùng xorshift32 với seed phái sinh từ blockIndex.
 * @param {number} blockIndex
 * @param {Buffer} out buffer dài BLOCK_SIZE
 */
function fillBlock(blockIndex, out) {
  let x = (Math.imul(blockIndex + 1, 0x9e3779b1) ^ 0x5bd1e995) >>> 0;
  if (x === 0) x = 0x6d2b79f5;
  for (let i = 0; i < out.length; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
}

/**
 * Yield các Buffer (tối đa `maxChunk` byte) phủ [start, end] inclusive.
 * Block 64 KiB được sinh một lần và tái dùng cho các slice trong cùng block.
 * @param {number} start
 * @param {number} end
 * @param {number} [maxChunk]
 * @returns {Generator<Buffer>}
 */
function* iterateBytes(start, end, maxChunk = STREAM_SLICE) {
  let pos = start;
  let cachedIndex = -1;
  let cached = null;
  while (pos <= end) {
    const blockIndex = Math.floor(pos / BLOCK_SIZE);
    if (blockIndex !== cachedIndex) {
      cached = Buffer.allocUnsafe(BLOCK_SIZE);
      fillBlock(blockIndex, cached);
      cachedIndex = blockIndex;
    }
    const inBlock = pos - blockIndex * BLOCK_SIZE;
    const take = Math.min(maxChunk, BLOCK_SIZE - inBlock, end - pos + 1);
    yield cached.subarray(inBlock, inBlock + take);
    pos += take;
  }
}

/**
 * @param {number} sizeBytes
 * @returns {string} sha256 hex của toàn bộ nội dung file
 */
function computeSha256Hex(sizeBytes) {
  const hash = crypto.createHash('sha256');
  for (const chunk of iterateBytes(0, sizeBytes - 1, HASH_SLICE)) hash.update(chunk);
  return hash.digest('hex');
}

// ---------------------------------------------------------------------------
// HTTP Range / If-Range
// ---------------------------------------------------------------------------

/**
 * Parse một Range header đơn (chỉ `bytes=`).
 * @param {string} value
 * @param {number} total tổng số byte của representation
 * @returns {{start: number, end: number} | 'unsatisfiable' | null} null = bỏ qua Range (trả 200 full)
 */
function parseRangeHeader(value, total) {
  if (typeof value !== 'string') return null;
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(value);
  if (!match) return null; // sai cú pháp hoặc multi-range: bỏ qua Range
  const rawStart = match[1];
  const rawEnd = match[2];
  if (rawStart === '' && rawEnd === '') return null;

  if (rawStart === '') {
    // bytes=-N: N byte cuối. N=0 là không thỏa mãn; N lớn hơn file → cả file.
    const suffix = Number(rawEnd);
    if (suffix === 0) return 'unsatisfiable';
    if (!Number.isSafeInteger(suffix)) return { start: 0, end: total - 1 };
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= total) return 'unsatisfiable';

  let end;
  if (rawEnd === '') {
    end = total - 1;
  } else {
    end = Number(rawEnd);
    if (!Number.isSafeInteger(end)) {
      end = total - 1; // end khổng lồ → kẹp về cuối file
    } else if (end < start) {
      return 'unsatisfiable';
    } else {
      end = Math.min(end, total - 1);
    }
  }
  return { start, end };
}

/**
 * If-Range: chỉ chấp nhận strong ETag khớp tuyệt đối, hoặc HTTP-date khớp Last-Modified (cùng giây).
 * Weak ETag (`W/...`) không bao giờ khớp (RFC 9110 §13.1.5).
 * @param {string} value
 * @param {string} etag strong ETag đã quote
 * @param {number} lastModifiedMs
 * @returns {boolean}
 */
function ifRangeMatches(value, etag, lastModifiedMs) {
  const raw = String(value).trim();
  if (raw === '') return false;
  if (raw.startsWith('W/') || raw.startsWith('w/')) return false;
  if (raw.startsWith('"')) return raw === etag;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return false;
  return Math.floor(parsed / 1000) === Math.floor(lastModifiedMs / 1000);
}

// ---------------------------------------------------------------------------
// Header / HTML helpers
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': ALLOWED_METHODS,
  'Access-Control-Allow-Headers': 'Range, If-Range',
  'Access-Control-Expose-Headers':
    'Accept-Ranges, Content-Disposition, Content-Length, Content-Range, ETag, Last-Modified',
};

/** @param {http.ServerResponse} res */
function applyCors(res) {
  for (const [key, value] of Object.entries(CORS_HEADERS)) res.setHeader(key, value);
}

/**
 * Content-Disposition attachment với cả filename ASCII và filename* RFC 5987.
 * @param {string} name tên đã sanitize
 * @returns {string}
 */
function contentDispositionFor(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** @param {unknown} value @returns {string} */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

/** @param {number} bytes @returns {string} */
function formatBytes(bytes) {
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(2)} MiB`;
  if (bytes >= KiB) return `${(bytes / KiB).toFixed(2)} KiB`;
  return `${bytes} B`;
}

const PAGE_STYLE = `
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 2rem 1rem; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.55; }
    main { max-width: 46rem; margin: 0 auto; }
    h1 { font-size: 1.5rem; line-height: 1.25; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.95em; }
    ul { padding-left: 1.25rem; }
    li { margin: 0.55rem 0; }
    a { color: #0b57d0; }
    @media (prefers-color-scheme: dark) { a { color: #8ab4f8; } }
    button { font: inherit; padding: 0.5rem 0.9rem; border-radius: 0.4rem; border: 1px solid #888; background: transparent; cursor: pointer; }
    #status { min-height: 1.5em; }`;

/**
 * @param {{name: string, sizeBytes: number, throttleKbps: number}} state
 * @returns {string}
 */
function renderLandingPage(state) {
  const { name, sizeBytes, throttleKbps } = state;
  const throttleText = throttleKbps > 0
    ? `${throttleKbps} KiB/s mỗi kết nối`
    : 'không giới hạn';
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Segmented Downloader — fixture server</title>
<style>${PAGE_STYLE}
</style>
</head>
<body>
<main>
<h1>Fixture server — Segmented Downloader</h1>
<p>Server localhost để smoke test auto-capture và HTTP Range. File: <strong>${escapeHtml(name)}</strong> (${escapeHtml(formatBytes(sizeBytes))}, ${sizeBytes} byte). Throttle: ${escapeHtml(throttleText)}.</p>
<ul>
  <li><a href="/file" download="${escapeHtml(name)}">Tải /file</a> — có Range + ETag + If-Range + Content-Disposition; dùng để thử auto-capture và tải đa kết nối.</li>
  <li><a href="/no-range" download="${escapeHtml(name)}">Tải /no-range</a> — luôn trả 200 full (bỏ qua Range); dùng để thử fallback tải thường.</li>
  <li><a href="/blob">Mở /blob</a> — trang tạo <code>blob:</code> URL rồi bấm <code>&lt;a download&gt;</code>; dùng để kiểm tra service worker bỏ qua blob.</li>
</ul>
<p>Khi bấm link tải trên trang này, extension (nếu đã cài) sẽ bắt lượt tải, hủy lượt mặc định và mở manager. Mở <a href="/sha256">/sha256</a> để lấy JSON <code>{sha256, size}</code> đối chiếu hash sau khi tải.</p>
<p>Nếu server không hỗ trợ Range, chế độ tự động của extension sẽ chuyển sang tải thường; <code>/no-range</code> mô phỏng trường hợp đó. Trang này chỉ dùng để test local, không gửi dữ liệu ra ngoài.</p>
</main>
</body>
</html>
`;
}

/** @returns {string} */
function renderBlobPage() {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Blob download — fixture</title>
<style>${PAGE_STYLE}
</style>
</head>
<body>
<main>
<h1>Blob download — fixture</h1>
<p>Trang này tạo một <code>Blob</code>, tạo <code>blob:</code> URL rồi bấm <code>&lt;a download&gt;</code> (thuộc tính <code>download</code>). Dùng để kiểm tra service worker bỏ qua lượt tải <code>blob:</code>: không mở manager, không cancel/erase, không lặp.</p>
<p>File tải xuống có tên <code>blob-fixture.txt</code>; lượt tải tự kích hoạt khi trang tải xong (nếu trình duyệt chặn, bấm nút bên dưới).</p>
<button id="trigger" type="button">Tải blob ngay</button>
<p id="status" aria-live="polite"></p>
</main>
<script>
(function () {
  'use strict';
  var status = document.getElementById('status');
  function triggerBlobDownload() {
    var content = 'Segmented Downloader — blob fixture\\n' + new Date().toISOString() + '\\n';
    var blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    var blobUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = blobUrl;
    a.download = 'blob-fixture.txt';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 30000);
    status.textContent = 'Đã kích hoạt tải blob (blob:...). Nếu trình duyệt chặn, bấm nút ở trên.';
  }
  document.getElementById('trigger').addEventListener('click', triggerBlobDownload);
  triggerBlobDownload();
})();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string>} [extraHeaders]
 */
function sendText(req, res, status, text, extraHeaders = {}) {
  const body = Buffer.from(text, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  if (methodOf(req) === 'HEAD') res.end();
  else res.end(body);
}

/** @param {http.IncomingMessage} req @returns {string} */
function methodOf(req) {
  return String(req.method || 'GET').toUpperCase();
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
function sendMethodNotAllowed(req, res) {
  sendText(req, res, 405, 'Method Not Allowed\n', { Allow: ALLOWED_METHODS });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} html
 */
function sendHtml(req, res, html) {
  const body = Buffer.from(html, 'utf8');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  if (methodOf(req) === 'HEAD') res.end();
  else res.end(body);
}

/** @param {http.ServerResponse} res @param {Error} err */
function failRequest(res, err) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  try {
    applyCors(res);
    const body = Buffer.from('Internal fixture server error.\n', 'utf8');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
  } catch {
    res.destroy();
  }
  console.error('[fixture] request failed:', err && err.message ? err.message : String(err));
}

// ---------------------------------------------------------------------------
// Streaming body + throttle theo từng kết nối
// ---------------------------------------------------------------------------

/**
 * Gửi byte [start, end] của file. Throttle (nếu có) áp cho riêng response/connection này:
 * mỗi kết nối được tối đa `throttleKbps` KiB/s; nhiều kết nối song song nhân lên.
 * Không trả Promise; dọn timer khi socket đóng hoặc server đóng.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {{throttleKbps: number, activeStreams: Set<() => void>}} state
 * @param {number} start
 * @param {number} end
 */
function streamBody(req, res, state, start, end) {
  const bytesPerSec = state.throttleKbps > 0 ? state.throttleKbps * KiB : 0;
  const chunks = iterateBytes(start, end, STREAM_SLICE);
  let finished = false;
  let timer = null;
  let pending = null;
  let sent = 0;
  let startedAt = 0;

  function cleanup() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    state.activeStreams.delete(cancel);
  }

  /** @param {boolean} endResponse true nếu gửi xong bình thường */
  function finish(endResponse) {
    if (finished) return;
    finished = true;
    cleanup();
    if (endResponse && !res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        /* socket đã đóng */
      }
    }
  }

  function cancel() {
    finish(false);
  }

  state.activeStreams.add(cancel);
  res.once('close', () => finish(false));
  res.on('error', () => finish(false));

  function pump() {
    timer = null;
    if (finished || res.destroyed || res.writableEnded) {
      finish(false);
      return;
    }
    if (pending === null) {
      const next = chunks.next();
      if (next.done) {
        finish(true);
        return;
      }
      pending = next.value;
    }
    if (bytesPerSec > 0) {
      // Throttle: mỗi chunk chỉ được gửi khi đã tới hạn theo tổng byte (tính cả chunk này).
      // Nhờ vậy kể cả body 1 chunk cũng không về ngay lập tức, và tốc độ trung bình ≈ bytesPerSec.
      if (startedAt === 0) startedAt = Date.now();
      const targetMs = ((sent + pending.length) / bytesPerSec) * 1000;
      const elapsed = Date.now() - startedAt;
      if (elapsed < targetMs) {
        timer = setTimeout(pump, Math.max(1, Math.ceil(targetMs - elapsed)));
        return;
      }
    }
    const chunk = pending;
    pending = null;
    sent += chunk.length;
    let ok;
    try {
      ok = res.write(chunk);
    } catch {
      finish(false);
      return;
    }
    // Nhường event loop giữa các slice; tôn trọng backpressure của socket.
    if (ok) setImmediate(pump);
    else res.once('drain', pump);
  }

  pump();
}

// ---------------------------------------------------------------------------
// Endpoint handlers
// ---------------------------------------------------------------------------

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {any} state
 */
function handleFile(req, res, state) {
  const method = methodOf(req);
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(req, res);
    return;
  }
  const { sizeBytes, etag, lastModified, lastModifiedMs } = state;

  // If-Range chỉ có ý nghĩa khi có Range. Nếu validator không khớp → bỏ qua Range, trả 200 full
  // (kể cả khi Range không thỏa mãn); nếu khớp/không có If-Range → xét Range bình thường.
  const rangeHeader = req.headers.range;
  const ifRangeHeader = req.headers['if-range'];
  const ifRangeOk = typeof ifRangeHeader === 'string' && ifRangeHeader.trim() !== ''
    ? ifRangeMatches(ifRangeHeader, etag, lastModifiedMs)
    : true;

  let range = null;
  if (ifRangeOk && typeof rangeHeader === 'string' && rangeHeader.trim() !== '') {
    range = parseRangeHeader(rangeHeader, sizeBytes);
  }

  if (range === 'unsatisfiable') {
    res.statusCode = 416;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Range', `bytes */${sizeBytes}`);
    res.setHeader('Content-Length', '0');
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return;
  }

  let start = 0;
  let end = sizeBytes - 1;
  let status = 200;
  let partial = false;
  if (range) {
    start = range.start;
    end = range.end;
    status = 206;
    partial = true;
  }

  res.statusCode = status;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDispositionFor(state.name));
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Content-Length', String(end - start + 1));
  res.setHeader('Cache-Control', 'no-store');
  if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${sizeBytes}`);

  if (method === 'HEAD') {
    res.end();
    return;
  }
  streamBody(req, res, state, start, end);
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {any} state
 */
function handleNoRange(req, res, state) {
  const method = methodOf(req);
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(req, res);
    return;
  }
  const sizeBytes = state.sizeBytes;
  res.statusCode = 200;
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDispositionFor(state.name));
  res.setHeader('Content-Length', String(sizeBytes));
  res.setHeader('Cache-Control', 'no-store');
  if (method === 'HEAD') {
    res.end();
    return;
  }
  streamBody(req, res, state, 0, sizeBytes - 1);
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {any} state
 * @returns {Promise<void>}
 */
async function handleSha256(req, res, state) {
  const method = methodOf(req);
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(req, res);
    return;
  }
  const sha256 = await state.getSha256();
  const body = Buffer.from(`${JSON.stringify({ sha256, size: state.sizeBytes })}\n`, 'utf8');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  if (method === 'HEAD') res.end();
  else res.end(body);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {any} state
 */
function handleRequest(req, res, state) {
  try {
    applyCors(res);
    const method = methodOf(req);
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendText(req, res, 400, 'Bad Request\n');
      return;
    }

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Max-Age', '600');
      res.end();
      return;
    }

    if (pathname === '/' || pathname === '/blob') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(req, res);
        return;
      }
      sendHtml(req, res, pathname === '/' ? state.landingHtml : state.blobHtml);
      return;
    }
    if (pathname === '/file') {
      handleFile(req, res, state);
      return;
    }
    if (pathname === '/no-range') {
      handleNoRange(req, res, state);
      return;
    }
    if (pathname === '/sha256') {
      handleSha256(req, res, state).catch((err) => failRequest(res, err));
      return;
    }
    if (pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }
    sendText(req, res, 404, 'Not found. Thử /, /file, /no-range, /blob, /sha256.\n');
  } catch (err) {
    failRequest(res, err);
  }
}

/** @param {unknown} value @param {string} label @param {number} min @param {number} max @returns {number} */
function parseIntegerOption(value, label, min, max) {
  if (value === '' || value === null || typeof value === 'boolean') {
    throw new RangeError(`${label} phải là số nguyên trong khoảng ${min}..${max}`);
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(`${label} phải là số nguyên trong khoảng ${min}..${max}`);
  }
  return n;
}

/** @param {unknown} value @returns {string} */
function sanitizeName(value) {
  let name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
  if (name === '' || name === '.' || name === '..') name = DEFAULT_NAME;
  if (name.length > 120) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = `${name.slice(0, 120 - ext.length)}${ext}`;
  }
  return name;
}

/**
 * @typedef {object} RangeServerOptions
 * @property {number} [port=8787] cổng; 0 = cổng ngẫu nhiên do OS cấp
 * @property {string} [host='127.0.0.1'] địa chỉ lắng nghe
 * @property {number} [sizeMb=32] kích thước file tính bằng MiB (cho phép số lẻ, ví dụ 0.25)
 * @property {number} [sizeBytes] ghi đè trực tiếp kích thước (byte); ưu tiên hơn sizeMb
 * @property {number} [throttleKbps] KiB/s mỗi kết nối; 0/không đặt = không throttle
 * @property {string} [name='fixture.bin'] tên file trong Content-Disposition
 */

/**
 * @typedef {object} RangeServer
 * @property {string} url URL landing (có `/` cuối)
 * @property {string} baseUrl ví dụ `http://127.0.0.1:PORT`
 * @property {number} port cổng thực tế (kể cả khi truyền port 0)
 * @property {string} host
 * @property {number} sizeBytes
 * @property {string} name
 * @property {number} throttleKbps 0 = không throttle
 * @property {string} etag strong ETag đã quote
 * @property {string} lastModified HTTP-date
 * @property {http.Server} server
 * @property {() => Promise<void>} close đóng server + huỷ stream đang chạy; idempotent
 */

/**
 * Khởi động fixture server. Trả về khi server đã lắng nghe (port thực tế đã biết).
 * @param {RangeServerOptions} [options]
 * @returns {Promise<RangeServer>}
 */
export async function startRangeServer(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options phải là object');
  }

  const port = parseIntegerOption(
    options.port === undefined ? DEFAULT_PORT : options.port,
    'port',
    0,
    65535,
  );

  const hostRaw = options.host === undefined ? DEFAULT_HOST : options.host;
  if (typeof hostRaw !== 'string' || hostRaw.trim() === '') {
    throw new TypeError('host phải là chuỗi không rỗng');
  }
  const host = hostRaw.trim();

  let sizeBytes;
  if (options.sizeBytes !== undefined) {
    sizeBytes = parseIntegerOption(options.sizeBytes, 'sizeBytes', 1, Number.MAX_SAFE_INTEGER);
  } else {
    const sizeMb = options.sizeMb === undefined ? DEFAULT_SIZE_MB : Number(options.sizeMb);
    if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
      throw new RangeError('sizeMb phải là số hữu hạn > 0');
    }
    sizeBytes = Math.round(sizeMb * MiB);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
      throw new RangeError('sizeMb quá lớn hoặc quá nhỏ');
    }
  }

  let throttleKbps = options.throttleKbps;
  if (
    throttleKbps === undefined ||
    throttleKbps === null ||
    throttleKbps === 0 ||
    throttleKbps === ''
  ) {
    throttleKbps = 0;
  } else {
    throttleKbps = Number(throttleKbps);
    if (!Number.isFinite(throttleKbps) || throttleKbps < 0) {
      throw new RangeError('throttleKbps phải là số không âm (KiB/s mỗi kết nối)');
    }
  }

  const name = sanitizeName(options.name === undefined ? DEFAULT_NAME : options.name);
  const lastModifiedMs = Math.floor(Date.now() / 1000) * 1000;
  const etag = `"fixture-${sizeBytes}-${ETAG_REVISION}"`;

  /** @type {any} */
  const state = {
    sizeBytes,
    name,
    throttleKbps,
    etag,
    lastModified: new Date(lastModifiedMs).toUTCString(),
    lastModifiedMs,
    activeStreams: new Set(),
    landingHtml: '',
    blobHtml: '',
    getSha256: async () => '',
  };
  state.landingHtml = renderLandingPage(state);
  state.blobHtml = renderBlobPage();

  /** @type {Promise<string> | null} */
  let shaPromise = null;
  state.getSha256 = () => {
    if (shaPromise === null) {
      shaPromise = Promise.resolve().then(() => computeSha256Hex(sizeBytes));
    }
    return shaPromise;
  };

  const server = http.createServer((req, res) => handleRequest(req, res, state));

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  // Tránh crash nếu server phát sinh lỗi runtime (log ngắn gọn, không log URL/header).
  server.on('error', (err) => {
    console.error('[fixture] server error:', err && err.message ? err.message : String(err));
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  let urlHost = host;
  if (urlHost === '0.0.0.0' || urlHost === '::' || urlHost === '[::]') urlHost = '127.0.0.1';
  if (urlHost.includes(':') && !urlHost.startsWith('[')) urlHost = `[${urlHost}]`;
  const baseUrl = `http://${urlHost}:${actualPort}`;

  /** @type {Promise<void> | null} */
  let closePromise = null;
  const close = () => {
    if (closePromise !== null) return closePromise;
    closePromise = new Promise((resolve) => {
      for (const cancel of [...state.activeStreams]) {
        try {
          cancel();
        } catch {
          /* ignore */
        }
      }
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    return closePromise;
  };

  return {
    url: `${baseUrl}/`,
    baseUrl,
    port: actualPort,
    host,
    sizeBytes,
    name,
    throttleKbps,
    etag,
    lastModified: state.lastModified,
    server,
    close,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Cách dùng: node tests/range-server.mjs [tuỳ chọn]

Tuỳ chọn:
  --port <n>            Cổng lắng nghe; 0 = cổng ngẫu nhiên (mặc định: ${DEFAULT_PORT})
  --host <addr>         Địa chỉ lắng nghe (mặc định: ${DEFAULT_HOST})
  --size-mb <n>         Kích thước file /file và /no-range, tính bằng MiB (mặc định: ${DEFAULT_SIZE_MB})
  --throttle-kbps <n>   Giới hạn tốc độ mỗi kết nối, KiB/s; 0 = không giới hạn (mặc định: 0)
  --name <tên>          Tên file trong Content-Disposition (mặc định: ${DEFAULT_NAME})
  -h, --help            Hiển thị trợ giúp

Ví dụ:
  node tests/range-server.mjs
  node tests/range-server.mjs --port 0 --size-mb 8 --throttle-kbps 512 --name demo.bin
`;

/**
 * @param {string[]} argv
 * @returns {{port: number, host: string, sizeMb: number, throttleKbps: number, name: string, help: boolean}}
 */
function parseCliArgs(argv) {
  const opts = {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    sizeMb: DEFAULT_SIZE_MB,
    throttleKbps: 0,
    name: DEFAULT_NAME,
    help: false,
  };
  const takeValue = (key, inline, index) => {
    if (inline !== null) return { value: inline, nextIndex: index };
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Thiếu giá trị cho ${key}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Tham số không hỗ trợ: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : null;

    switch (key) {
      case '--port': {
        const taken = takeValue(key, inline, i);
        i = taken.nextIndex;
        opts.port = parseIntegerOption(Number(taken.value), 'port', 0, 65535);
        break;
      }
      case '--host': {
        const taken = takeValue(key, inline, i);
        i = taken.nextIndex;
        if (taken.value.trim() === '') throw new Error('host không được rỗng');
        opts.host = taken.value.trim();
        break;
      }
      case '--size-mb': {
        const taken = takeValue(key, inline, i);
        i = taken.nextIndex;
        const n = Number(taken.value);
        if (!Number.isFinite(n) || n <= 0) throw new Error('--size-mb phải là số > 0');
        opts.sizeMb = n;
        break;
      }
      case '--throttle-kbps': {
        const taken = takeValue(key, inline, i);
        i = taken.nextIndex;
        const n = Number(taken.value);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error('--throttle-kbps phải là số không âm (KiB/s)');
        }
        opts.throttleKbps = n;
        break;
      }
      case '--name': {
        const taken = takeValue(key, inline, i);
        i = taken.nextIndex;
        if (taken.value.trim() === '') throw new Error('--name không được rỗng');
        opts.name = taken.value;
        break;
      }
      default:
        throw new Error(`Tham số không hỗ trợ: ${key}`);
    }
  }
  return opts;
}

/** @param {string[]} argv */
async function runCli(argv) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    console.error(`Lỗi tham số: ${err.message}`);
    console.error('');
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  let fixture;
  try {
    fixture = await startRangeServer(options);
  } catch (err) {
    console.error(`Không khởi động được fixture server: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const throttleText = fixture.throttleKbps > 0
    ? `${fixture.throttleKbps} KiB/s mỗi kết nối`
    : 'không giới hạn';
  console.log(`Fixture server: ${fixture.url}`);
  console.log(`  Landing  : ${fixture.url}`);
  console.log(`  /file    : ${fixture.baseUrl}/file`);
  console.log(`  /no-range: ${fixture.baseUrl}/no-range`);
  console.log(`  /blob    : ${fixture.baseUrl}/blob`);
  console.log(`  /sha256  : ${fixture.baseUrl}/sha256`);
  console.log(`  File     : ${fixture.name} (${fixture.sizeBytes} byte, throttle: ${throttleText})`);
  console.log('Nhấn Ctrl+C để dừng.');

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    fixture.close().then(
      () => {
        process.exitCode = 0;
      },
      () => {
        process.exitCode = 1;
      },
    );
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`Lỗi không mong đợi: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}

export default startRangeServer;
