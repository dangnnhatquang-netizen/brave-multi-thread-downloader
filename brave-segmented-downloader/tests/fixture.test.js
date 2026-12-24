// Test HTTP thật trên localhost (port 0) cho fixture server và các trang smoke test.
// Chỉ dùng node:test + node:* + fetch có sẵn (Node 24); không mở browser, không mạng ngoài.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startRangeServer } from './range-server.mjs';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testsDir, '..');

const SIZE_MB = 0.25; // ~262 KiB: đủ nhanh nhưng vẫn có nhiều Range
const NAME = 'fixture-test.bin';
const SIZE_BYTES = Math.round(SIZE_MB * 1024 * 1024);

/** @type {Awaited<ReturnType<typeof startRangeServer>>} */
let fixture;
/** @type {Promise<{res: Response, body: Buffer, etag: string, lastModified: string}> | null} */
let fullPromise = null;

function urlOf(p) {
  return `${fixture.baseUrl}${p}`;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Tải toàn bộ /file một lần và cache lại để so sánh byte/tính hash. */
function loadFull() {
  if (fullPromise === null) {
    fullPromise = (async () => {
      const res = await fetch(urlOf('/file'));
      const body = Buffer.from(await res.arrayBuffer());
      return {
        res,
        body,
        etag: res.headers.get('etag') || '',
        lastModified: res.headers.get('last-modified') || '',
      };
    })();
  }
  return fullPromise;
}

before(async () => {
  fixture = await startRangeServer({ port: 0, host: '127.0.0.1', sizeMb: SIZE_MB, name: NAME });
  assert.equal(fixture.port > 0, true);
  assert.equal(fixture.sizeBytes, SIZE_BYTES);
  assert.equal(fixture.baseUrl, `http://127.0.0.1:${fixture.port}`);
});

after(async () => {
  await fixture?.close();
});

test('GET /file: 200 full, header đúng, byte tất định, khớp /sha256', async () => {
  const full = await loadFull();
  const { res, body } = full;

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    res.headers.get('access-control-expose-headers'),
    'Accept-Ranges, Content-Disposition, Content-Length, Content-Range, ETag, Last-Modified',
  );
  assert.equal(
    res.headers.get('content-disposition'),
    `attachment; filename="${NAME}"; filename*=UTF-8''${NAME}`,
  );
  assert.match(full.etag, /^"fixture-\d+-v1"$/);
  assert.ok(full.etag.includes(String(SIZE_BYTES)));
  assert.ok(!Number.isNaN(Date.parse(full.lastModified)), 'Last-Modified phải là HTTP-date');
  assert.equal(body.length, SIZE_BYTES);

  const shaRes = await fetch(urlOf('/sha256'));
  assert.equal(shaRes.status, 200);
  assert.equal(shaRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(shaRes.headers.get('access-control-allow-origin'), '*');
  const sha = await shaRes.json();
  assert.deepEqual(Object.keys(sha).sort(), ['sha256', 'size']);
  assert.equal(sha.size, SIZE_BYTES);
  assert.match(sha.sha256, /^[0-9a-f]{64}$/);
  assert.equal(sha.sha256, sha256Hex(body));

  // Gọi lại lần nữa: cùng byte, cùng hash (deterministic).
  const second = Buffer.from(await (await fetch(urlOf('/file'))).arrayBuffer());
  assert.ok(body.equals(second), 'hai lần tải /file phải giống hệt nhau');
  const shaAgain = await (await fetch(urlOf('/sha256'))).json();
  assert.deepEqual(shaAgain, sha);
});

test('Range: 206 trả đúng byte cho start-end, open-ended, suffix và clamp', async () => {
  const full = await loadFull();
  const cases = [
    { header: 'bytes=0-0', start: 0, end: 0 },
    { header: 'bytes=1000-1999', start: 1000, end: 1999 },
    { header: 'bytes=1000-', start: 1000, end: SIZE_BYTES - 1 },
    { header: 'bytes=-500', start: SIZE_BYTES - 500, end: SIZE_BYTES - 1 },
    { header: `bytes=${SIZE_BYTES - 1}-`, start: SIZE_BYTES - 1, end: SIZE_BYTES - 1 },
    { header: `bytes=-${SIZE_BYTES + 1000}`, start: 0, end: SIZE_BYTES - 1 },
    { header: `bytes=0-${SIZE_BYTES + 9999}`, start: 0, end: SIZE_BYTES - 1 },
  ];

  for (const { header, start, end } of cases) {
    const res = await fetch(urlOf('/file'), { headers: { Range: header } });
    const expectedLength = end - start + 1;
    assert.equal(res.status, 206, header);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${SIZE_BYTES}`, header);
    assert.equal(res.headers.get('accept-ranges'), 'bytes', header);
    assert.equal(res.headers.get('content-length'), String(expectedLength), header);
    assert.equal(res.headers.get('access-control-allow-origin'), '*', header);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, expectedLength, header);
    assert.ok(body.equals(full.body.subarray(start, end + 1)), `byte lệch cho ${header}`);
  }

  // Ghép các đoạn rời nhau (chồng lên full) phải tái tạo đúng toàn bộ file.
  const parts = [];
  const cuts = [0, 65536, 131072, SIZE_BYTES];
  for (let i = 0; i < cuts.length - 1; i += 1) {
    const res = await fetch(urlOf('/file'), {
      headers: { Range: `bytes=${cuts[i]}-${cuts[i + 1] - 1}` },
    });
    assert.equal(res.status, 206);
    parts.push(Buffer.from(await res.arrayBuffer()));
  }
  const joined = Buffer.concat(parts);
  assert.ok(joined.equals(full.body), 'ghép các Range phải bằng full body');
  assert.equal(sha256Hex(joined), sha256Hex(full.body));

  // Query string không ảnh hưởng endpoint.
  const withQuery = await fetch(urlOf('/file?cachebust=1'), { headers: { Range: 'bytes=0-0' } });
  assert.equal(withQuery.status, 206);
  assert.equal(withQuery.headers.get('content-range'), `bytes 0-0/${SIZE_BYTES}`);
  await withQuery.arrayBuffer();
});

test('Range không thỏa mãn: 416 kèm Content-Range bytes */size', async () => {
  for (const header of [
    `bytes=${SIZE_BYTES}-${SIZE_BYTES + 100}`,
    `bytes=${SIZE_BYTES}-`,
    `bytes=${SIZE_BYTES + 5}-${SIZE_BYTES + 10}`,
    'bytes=-0',
  ]) {
    const res = await fetch(urlOf('/file'), { headers: { Range: header } });
    assert.equal(res.status, 416, header);
    assert.equal(res.headers.get('content-range'), `bytes */${SIZE_BYTES}`, header);
    assert.equal(res.headers.get('accept-ranges'), 'bytes', header);
    assert.equal(res.headers.get('access-control-allow-origin'), '*', header);
    assert.equal(res.headers.get('content-length'), '0', header);
    const body = await res.arrayBuffer();
    assert.equal(body.byteLength, 0, header);
  }
});

test('Range sai cú pháp / multi-range / scheme lạ: bỏ qua Range, trả 200 full', async () => {
  const full = await loadFull();
  for (const header of ['bytes=abc', 'bytes=-', 'bytes=0-1,4-5', 'items=0-1']) {
    const res = await fetch(urlOf('/file'), { headers: { Range: header } });
    assert.equal(res.status, 200, header);
    assert.equal(res.headers.get('content-range'), null, header);
    assert.equal(res.headers.get('content-length'), String(SIZE_BYTES), header);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(full.body), `body khác full cho ${header}`);
  }
});

test('If-Range: ETag khớp → 206; lệch/weak/date cũ → 200 full', async () => {
  const full = await loadFull();
  const { etag, lastModified } = full;
  assert.ok(etag.startsWith('"') && etag.endsWith('"'));
  assert.ok(lastModified.length > 0);

  const range = { Range: 'bytes=10-19' };
  const expectedSlice = full.body.subarray(10, 20);

  // ETag mạnh khớp → 206 đúng đoạn.
  let res = await fetch(urlOf('/file'), { headers: { ...range, 'If-Range': etag } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 10-19/${SIZE_BYTES}`);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(expectedSlice));

  // ETag lệch → bỏ qua Range, trả 200 full.
  res = await fetch(urlOf('/file'), {
    headers: { ...range, 'If-Range': '"etag-khong-khop"' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(full.body));

  // Weak ETag không bao giờ khớp (kể cả cùng giá trị) → 200 full.
  res = await fetch(urlOf('/file'), { headers: { ...range, 'If-Range': `W/${etag}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  await res.arrayBuffer();

  // Last-Modified khớp → 206.
  res = await fetch(urlOf('/file'), { headers: { ...range, 'If-Range': lastModified } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 10-19/${SIZE_BYTES}`);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(expectedSlice));

  // HTTP-date cũ → 200 full.
  res = await fetch(urlOf('/file'), {
    headers: { ...range, 'If-Range': 'Sat, 01 Jan 2000 00:00:00 GMT' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  await res.arrayBuffer();

  // Không có Range thì If-Range bị bỏ qua → 200 full.
  res = await fetch(urlOf('/file'), { headers: { 'If-Range': etag } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-range'), null);
  await res.arrayBuffer();

  // If-Range lệch: Range (kể cả không thỏa mãn) bị bỏ qua → 200 full, không phải 416.
  res = await fetch(urlOf('/file'), {
    headers: { Range: `bytes=${SIZE_BYTES}-`, 'If-Range': '"etag-khong-khop"' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  await res.arrayBuffer();
});

test('HEAD: trả header như GET, không có body (cả /file, /no-range, /sha256, /)', async () => {
  const full = await loadFull();

  let res = await fetch(urlOf('/file'), { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('etag'), full.etag);
  assert.equal(
    res.headers.get('content-disposition'),
    `attachment; filename="${NAME}"; filename*=UTF-8''${NAME}`,
  );
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  res = await fetch(urlOf('/file'), { method: 'HEAD', headers: { Range: 'bytes=10-19' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 10-19/${SIZE_BYTES}`);
  assert.equal(res.headers.get('content-length'), '10');
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  res = await fetch(urlOf('/no-range'), { method: 'HEAD', headers: { Range: 'bytes=0-9' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
  assert.equal(res.headers.get('content-range'), null);
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  res = await fetch(urlOf('/sha256'), { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.ok(Number(res.headers.get('content-length')) > 0);
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  res = await fetch(urlOf('/'), { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, 0);
});

test('/no-range: luôn 200 full, bỏ qua Range/If-Range, byte giống /file', async () => {
  const full = await loadFull();

  for (const headers of [
    { Range: 'bytes=0-99' },
    { Range: 'bytes=0-99', 'If-Range': full.etag },
    { Range: `bytes=${SIZE_BYTES}-`, 'If-Range': full.etag },
  ]) {
    const res = await fetch(urlOf('/no-range'), { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-range'), null);
    assert.equal(res.headers.get('accept-ranges'), 'none');
    assert.equal(res.headers.get('content-length'), String(SIZE_BYTES));
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      res.headers.get('content-disposition'),
      `attachment; filename="${NAME}"; filename*=UTF-8''${NAME}`,
    );
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, SIZE_BYTES);
    assert.ok(body.equals(full.body), 'nội dung /no-range phải giống /file');
  }
});

test('/sha256: JSON {sha256,size}, ổn định, POST bị 405', async () => {
  const full = await loadFull();
  const a = await (await fetch(urlOf('/sha256'))).json();
  const b = await (await fetch(urlOf('/sha256'))).json();
  assert.deepEqual(a, b);
  assert.equal(a.size, SIZE_BYTES);
  assert.equal(a.sha256, sha256Hex(full.body));
  assert.match(a.sha256, /^[0-9a-f]{64}$/);

  const post = await fetch(urlOf('/sha256'), { method: 'POST' });
  assert.equal(post.status, 405);
  assert.ok((post.headers.get('allow') || '').includes('GET'));
  assert.equal(post.headers.get('access-control-allow-origin'), '*');
  await post.arrayBuffer();
});

test('/: landing page có link /file, /no-range, /blob, /sha256', async () => {
  const res = await fetch(urlOf('/'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const html = await res.text();

  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('href="/file"'), 'thiếu link /file');
  assert.ok(html.includes(`href="/file" download="${NAME}"`), 'link /file nên có download attr');
  assert.ok(html.includes('href="/no-range"'), 'thiếu link /no-range');
  assert.ok(html.includes(`href="/no-range" download="${NAME}"`), 'link /no-range nên có download attr');
  assert.ok(html.includes('href="/blob"'), 'thiếu link /blob');
  assert.ok(html.includes('href="/sha256"'), 'thiếu link /sha256');
  assert.ok(html.includes(NAME), 'trang nên hiển thị tên file');
  assert.ok(/Range/i.test(html), 'trang nên giải thích Range');

  const head = await fetch(urlOf('/'), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(html, 'utf8')));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test('/blob: HTML có script tạo Blob + blob URL rồi bấm <a download>', async () => {
  const res = await fetch(urlOf('/blob'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const html = await res.text();

  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('new Blob('), 'thiếu new Blob(...)');
  assert.ok(html.includes('URL.createObjectURL('), 'thiếu URL.createObjectURL(...)');
  assert.ok(html.includes("document.createElement('a')"), 'thiếu tạo thẻ <a>');
  assert.ok(html.includes("a.download = 'blob-fixture.txt'"), 'thiếu thuộc tính download');
  assert.ok(html.includes('a.click()'), 'thiếu bấm <a download>');
  assert.ok(html.includes('blob-fixture.txt'), 'thiếu tên file blob');
  assert.ok(html.includes('triggerBlobDownload'), 'thiếu hàm trigger');
  // Trang chỉ là HTML tĩnh; không tự phục vụ nội dung blob từ server.
  assert.ok(!html.includes('Content-Disposition'), 'blob phải do trình duyệt tạo, không phải header tải file');
});

test('lỗi/route: 404, 405 + Allow, OPTIONS 204 CORS, favicon 204', async () => {
  let res = await fetch(urlOf('/khong-ton-tai'));
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  await res.arrayBuffer();

  for (const p of ['/file', '/no-range', '/blob', '/', '/sha256']) {
    const post = await fetch(urlOf(p), { method: 'POST' });
    assert.equal(post.status, 405, `POST ${p}`);
    assert.equal(post.headers.get('allow'), 'GET, HEAD, OPTIONS', `POST ${p}`);
    assert.equal(post.headers.get('access-control-allow-origin'), '*', `POST ${p}`);
    await post.arrayBuffer();
  }

  const options = await fetch(urlOf('/file'), { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), '*');
  assert.ok(options.headers.get('access-control-allow-methods').includes('GET'));
  assert.ok(options.headers.get('access-control-allow-methods').includes('HEAD'));
  const allowHeaders = options.headers.get('access-control-allow-headers') || '';
  assert.ok(allowHeaders.includes('Range'));
  assert.ok(allowHeaders.includes('If-Range'));
  assert.equal((await options.arrayBuffer()).byteLength, 0);

  const favicon = await fetch(urlOf('/favicon.ico'));
  assert.equal(favicon.status, 204);
  assert.equal((await favicon.arrayBuffer()).byteLength, 0);
});

test('throttle: per-connection, Range bị làm chậm đúng mức, hai kết nối song song không cộng dồn', async () => {
  // 64 KiB/s mỗi kết nối; mỗi Range 16 KiB → ~250 ms.
  const slow = await startRangeServer({
    port: 0,
    host: '127.0.0.1',
    sizeMb: 0.05,
    throttleKbps: 64,
    name: 'throttle.bin',
  });
  const full = await loadFull();
  try {
    const timedRange = async (rangeHeader) => {
      const started = performance.now();
      const res = await fetch(`${slow.baseUrl}/file`, { headers: { Range: rangeHeader } });
      const body = Buffer.from(await res.arrayBuffer());
      return { res, body, ms: performance.now() - started };
    };

    const single = await timedRange('bytes=0-16383');
    assert.equal(single.res.status, 206);
    assert.equal(single.body.length, 16384);
    assert.ok(
      single.body.equals(full.body.subarray(0, 16384)),
      'byte bị throttle phải giống hệt /file không throttle',
    );
    assert.ok(single.ms >= 180, `throttle quá nhanh: ${single.ms.toFixed(0)} ms cho 16 KiB @ 64 KiB/s`);
    assert.ok(single.ms < 3000, `throttle quá chậm bất thường: ${single.ms.toFixed(0)} ms`);

    // Hai kết nối song song: mỗi kết nối có budget riêng → tổng thời gian ≈ một kết nối,
    // không phải gấp đôi (nếu throttle dùng chung thì sẽ ~500 ms).
    const started = performance.now();
    const [a, b] = await Promise.all([
      timedRange('bytes=0-16383'),
      timedRange('bytes=16384-32767'),
    ]);
    const parallelMs = performance.now() - started;
    assert.equal(a.res.status, 206);
    assert.equal(b.res.status, 206);
    assert.ok(a.body.equals(full.body.subarray(0, 16384)));
    assert.ok(b.body.equals(full.body.subarray(16384, 32768)));
    assert.ok(parallelMs >= 180, `hai kết nối song song quá nhanh: ${parallelMs.toFixed(0)} ms`);
    assert.ok(
      parallelMs < single.ms + 300,
      `hai kết nối song song bị cộng dồn thời gian: single=${single.ms.toFixed(0)} ms, parallel=${parallelMs.toFixed(0)} ms`,
    );
  } finally {
    await slow.close();
  }
});

test('close(): đóng sạch, idempotent, sau khi đóng không nhận kết nối', async () => {
  const fresh = await startRangeServer({ port: 0, sizeMb: 0.01, name: 'close.bin' });
  const base = fresh.baseUrl;
  try {
    const res = await fetch(`${base}/sha256`);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    assert.equal(fresh.server.listening, true);

    await fresh.close();
    assert.equal(fresh.server.listening, false);
    await fresh.close(); // idempotent
    assert.equal(fresh.server.listening, false);

    await assert.rejects(fetch(`${base}/file`), 'server đã đóng thì fetch phải reject');
  } finally {
    await fresh.close();
  }
});

test('close() giữa lúc đang stream throttle: dừng nhanh, không treo process', async () => {
  const slow = await startRangeServer({
    port: 0,
    sizeMb: 0.5,
    throttleKbps: 64,
    name: 'slow.bin',
  });
  const ac = new AbortController();
  let timeoutHandle = null;
  try {
    const res = await fetch(`${slow.baseUrl}/file`, { signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length > 0, 'phải nhận được chunk đầu');

    // Đọc tiếp (và nuốt lỗi) để socket đóng giữa chừng không thành unhandled rejection.
    const drain = (async () => {
      try {
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        /* expected: server đóng giữa stream */
      }
    })();

    const started = performance.now();
    const timeout = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('close() treo quá 3000 ms')), 3000);
      timeoutHandle.unref?.();
    });
    try {
      await Promise.race([slow.close(), timeout]);
    } finally {
      clearTimeout(timeoutHandle);
    }
    const elapsed = performance.now() - started;
    assert.equal(slow.server.listening, false);
    assert.ok(elapsed < 2500, `close() giữa stream mất ${elapsed.toFixed(0)} ms`);
    ac.abort();
    await drain;
    await slow.close();
  } finally {
    clearTimeout(timeoutHandle);
    ac.abort();
    await slow.close();
  }
});

test('options sai bị từ chối trước khi listen', async () => {
  await assert.rejects(() => startRangeServer({ sizeMb: 0 }), /sizeMb/);
  await assert.rejects(() => startRangeServer({ sizeMb: -1 }), /sizeMb/);
  await assert.rejects(() => startRangeServer({ port: 70000 }), /port/);
  await assert.rejects(() => startRangeServer({ throttleKbps: -5 }), /throttleKbps/);
});

test('CLI: --port 0 log URL thực tế và phục vụ /file (không để server chạy nền)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'segdl-fixture-'));
  const logPath = path.join(tmpDir, 'server.log');
  let fd = null;
  let child = null;
  let exited = false;
  try {
    fd = fs.openSync(logPath, 'w');
    // stdio ghi ra file (không dùng pipe: môi trường sandbox có thể chặn pipe).
    child = spawn(
      process.execPath,
      [
        path.join(testsDir, 'range-server.mjs'),
        '--port',
        '0',
        '--host',
        '127.0.0.1',
        '--size-mb',
        '0.01',
        '--throttle-kbps',
        '64',
        '--name',
        'cli-fixture.bin',
      ],
      { cwd: projectRoot, stdio: ['ignore', fd, fd] },
    );
    fs.closeSync(fd);
    fd = null;

    const exitPromise = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
      child.once('error', (error) => {
        exited = true;
        resolve({ error });
      });
    });

    let log = '';
    let base = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      log = fs.readFileSync(logPath, 'utf8');
      const match = /Fixture server: (http:\/\/[^\s]+)/.exec(log);
      if (match) {
        base = match[1].replace(/\/$/, '');
        break;
      }
      if (exited) break;
      await delay(25);
    }
    assert.ok(base, `CLI không log URL khởi động. Log: ${JSON.stringify(log)}`);
    const portMatch = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(base);
    assert.ok(portMatch, `URL log không hợp lệ: ${base}`);
    assert.ok(Number(portMatch[1]) > 0, 'CLI --port 0 phải log cổng thực tế');
    assert.ok(log.includes(`${base}/file`), 'log thiếu URL /file');
    assert.ok(log.includes(`${base}/no-range`), 'log thiếu URL /no-range');
    assert.ok(log.includes('cli-fixture.bin'), 'log thiếu tên file');
    assert.ok(log.includes('0.01') || log.includes('10486'), 'log thiếu thông tin kích thước');
    assert.ok(log.includes('64 KiB/s'), 'log thiếu thông tin throttle');

    const expectedSize = Math.round(0.01 * 1024 * 1024);
    const sha = await (await fetch(`${base}/sha256`)).json();
    assert.equal(sha.size, expectedSize);
    assert.match(sha.sha256, /^[0-9a-f]{64}$/);

    // --throttle-kbps 64: Range 8 KiB phải mất ~125 ms (chứng minh flag CLI có hiệu lực).
    const started = performance.now();
    const res = await fetch(`${base}/file`, { headers: { Range: 'bytes=0-8191' } });
    const body = Buffer.from(await res.arrayBuffer());
    const elapsed = performance.now() - started;
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes 0-8191/${expectedSize}`);
    assert.equal(body.length, 8192);
    assert.ok((res.headers.get('content-disposition') || '').includes('cli-fixture.bin'));
    assert.ok(elapsed >= 80, `--throttle-kbps 64 không có hiệu lực: ${elapsed.toFixed(0)} ms cho 8 KiB`);

    const landing = await fetch(`${base}/`);
    assert.equal(landing.status, 200);
    assert.ok((await landing.text()).includes('href="/file"'));

    // Dừng server: không được để tiến trình chạy nền.
    if (!exited) {
      child.kill();
      await Promise.race([
        exitPromise,
        delay(3000).then(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* đã thoát */
          }
        }),
      ]);
    }
    assert.equal(child.exitCode !== null || child.signalCode !== null, true, 'CLI phải thoát sau khi bị dừng');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    if (child && !exited) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      await Promise.race([
        new Promise((resolve) => child.once('close', resolve)),
        delay(2000),
      ]);
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});
