/**
 * Protocol tests for the local native helper (native-host/SegmentedDownloaderHost.exe).
 *
 * These spawn the real Windows helper and talk to it over the Chrome native
 * messaging framing (4-byte little-endian length + UTF-8 JSON). They do not
 * install the registry entry and do not talk to Brave/Chrome; Brave integration
 * is smoke-tested separately.
 *
 * Build the helper first: powershell -ExecutionPolicy Bypass -File native-host\build.ps1
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_EXE = path.join(REPO_ROOT, 'native-host', 'SegmentedDownloaderHost.exe');
const SKIP_REASON =
  process.platform !== 'win32'
    ? 'native helper chỉ chạy trên Windows'
    : !fs.existsSync(HOST_EXE)
      ? 'chưa build native-host/SegmentedDownloaderHost.exe (chạy native-host\\build.ps1)'
      : '';
const SKIP = SKIP_REASON !== '';

function makeTempDir(label) {
  // Use a folder inside the project so the helper (a .NET Framework process)
  // can always write there in restricted test environments; removed in finally.
  return fs.mkdtempSync(path.join(REPO_ROOT, `.native-test-${label}-`));
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

/** Start the helper and return a framed JSON request function. */
async function startHost(onEvent = null) {
  const child = spawn(HOST_EXE, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = Buffer.alloc(0);
  const pending = new Map();
  let nextId = 1;
  let exited = false;
  let exitCode = null;
  let stderrText = '';

  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readInt32LE(0);
      if (buffer.length < 4 + length) break;
      const body = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(body);
      } catch (error) {
        for (const entry of pending.values()) entry.reject(new Error(`host trả JSON lỗi: ${error.message}`));
        pending.clear();
        continue;
      }
      if (typeof message.event === 'string') {
        if (typeof onEvent === 'function') onEvent(message);
        continue;
      }
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        clearTimeout(entry.timer);
        entry.resolve(message);
      }
    }
  });

  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`host thoát (code=${code}) trước khi trả lời`));
      }
      pending.clear();
      resolve(code);
    });
  });

  function request(message, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error(`host đã thoát (code=${exitCode})`));
        return;
      }
      const id = nextId++;
      const payload = Buffer.from(JSON.stringify({ ...message, id }), 'utf8');
      const header = Buffer.alloc(4);
      header.writeInt32LE(payload.length, 0);
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`host không trả lời trong ${timeoutMs}ms cho ${message.type}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(Buffer.concat([header, payload]), (error) => {
        if (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    });
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    let timer = null;
    await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
    if (!exited) child.kill();
    await exitPromise.catch(() => {});
    // Release the child handle so the test process can exit promptly.
    try { if (typeof child.unref === 'function') child.unref(); } catch { /* ignore */ }
    return { exitCode, stderrText };
  }

  return { child, request, close, exitPromise, get stderrText() { return stderrText; } };
}

function b64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

test('native host: ping + validateDir validation (absolute/local only)', { skip: SKIP }, async () => {
  const dir = makeTempDir('validate');
  const host = await startHost();
  try {
    const ping = await host.request({ type: 'ping' });
    assert.equal(ping.ok, true);
    assert.equal(typeof ping.hostVersion, 'string');

    const ok = await host.request({ type: 'validateDir', destDir: dir });
    assert.equal(ok.ok, true);
    assert.equal(ok.destDir, path.resolve(dir));

    const empty = await host.request({ type: 'validateDir', destDir: '' });
    assert.equal(empty.ok, true);
    assert.equal(empty.destDir, '');

    assert.equal((await host.request({ type: 'validateDir', destDir: 'relative\\dir' })).ok, false);
    assert.equal((await host.request({ type: 'validateDir', destDir: '\\\\server\\share' })).ok, false);
    assert.equal((await host.request({ type: 'validateDir', destDir: 'D:\\bad<dir' })).ok, false);
    assert.equal((await host.request({ type: 'validateDir', destDir: '\\\\?\\D:\\x' })).ok, false);
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: streams chunks, verifies byte count, keeps exact content, uniquifies names', { skip: SKIP }, async () => {
  const dir = makeTempDir('save');
  const host = await startHost();
  try {
    const content = Buffer.alloc(1024 * 1024 + 137);
    for (let i = 0; i < content.length; i += 1) content[i] = (i * 37 + 11) & 0xff;
    const chunkSize = 700 * 1024;

    const begin = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'demo.bin',
      totalBytes: content.length,
    });
    assert.equal(begin.ok, true);
    assert.equal(begin.filename, 'demo.bin');
    assert.equal(begin.destDir, path.resolve(dir));

    for (let offset = 0; offset < content.length; offset += chunkSize) {
      const slice = content.subarray(offset, Math.min(content.length, offset + chunkSize));
      const res = await host.request({ type: 'saveChunk', transferId: begin.transferId, data: b64(slice) });
      assert.equal(res.ok, true);
    }
    const end = await host.request({ type: 'saveEnd', transferId: begin.transferId });
    assert.equal(end.ok, true);
    assert.equal(end.filename, 'demo.bin');
    assert.equal(end.bytes, content.length);
    assert.equal(end.path, path.join(path.resolve(dir), 'demo.bin'));
    assert.deepEqual(fs.readFileSync(end.path), content);

    // Same name again -> (1)
    const begin2 = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'demo.bin',
      totalBytes: 3,
    });
    await host.request({ type: 'saveChunk', transferId: begin2.transferId, data: b64(Buffer.from('abc')) });
    const end2 = await host.request({ type: 'saveEnd', transferId: begin2.transferId });
    assert.equal(end2.ok, true);
    assert.equal(end2.filename, 'demo (1).bin');
    assert.equal(fs.readFileSync(end2.path, 'utf8'), 'abc');
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: rejects overflow/underflow, abort and disconnect clean temp files', { skip: SKIP }, async () => {
  const dir = makeTempDir('abort');
  const host = await startHost();
  try {
    // Overflow.
    const over = await host.request({ type: 'saveBegin', destDir: dir, filename: 'over.bin', totalBytes: 4 });
    const overChunk = await host.request({
      type: 'saveChunk',
      transferId: over.transferId,
      data: b64(Buffer.from('12345')),
    });
    assert.equal(overChunk.ok, false);
    assert.equal(fs.existsSync(path.join(dir, 'over.bin')), false);

    // Underflow.
    const under = await host.request({ type: 'saveBegin', destDir: dir, filename: 'under.bin', totalBytes: 4 });
    await host.request({ type: 'saveChunk', transferId: under.transferId, data: b64(Buffer.from('ab')) });
    const underEnd = await host.request({ type: 'saveEnd', transferId: under.transferId });
    assert.equal(underEnd.ok, false);
    assert.equal(fs.existsSync(path.join(dir, 'under.bin')), false);

    // Explicit abort.
    const aborted = await host.request({ type: 'saveBegin', destDir: dir, filename: 'abort.bin', totalBytes: 4 });
    await host.request({ type: 'saveChunk', transferId: aborted.transferId, data: b64(Buffer.from('ab')) });
    const abortRes = await host.request({ type: 'saveAbort', transferId: aborted.transferId });
    assert.equal(abortRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'abort.bin')), false);

    // Disconnect with an in-flight transfer: helper must clean the temp file.
    const live = await host.request({ type: 'saveBegin', destDir: dir, filename: 'live.bin', totalBytes: 10 });
    await host.request({ type: 'saveChunk', transferId: live.transferId, data: b64(Buffer.from('1234')) });
    await host.close();
    const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith('.sd-'));
    assert.deepEqual(leftovers, []);
    assert.equal(fs.existsSync(path.join(dir, 'live.bin')), false);
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: sanitizes traversal/reserved names inside the chosen directory', { skip: SKIP }, async () => {
  const dir = makeTempDir('names');
  const host = await startHost();
  try {
    const traversal = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: '..\\..\\evil.bin',
      totalBytes: 1,
    });
    assert.equal(traversal.ok, true);
    assert.equal(traversal.filename, 'evil.bin');
    await host.request({ type: 'saveChunk', transferId: traversal.transferId, data: b64(Buffer.from('x')) });
    const traversalEnd = await host.request({ type: 'saveEnd', transferId: traversal.transferId });
    assert.equal(traversalEnd.path, path.join(path.resolve(dir), 'evil.bin'));

    const reserved = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'CON.txt',
      totalBytes: 1,
    });
    assert.equal(reserved.ok, true);
    assert.equal(reserved.filename, '_CON.txt');
    await host.request({ type: 'saveChunk', transferId: reserved.transferId, data: b64(Buffer.from('y')) });
    const reservedEnd = await host.request({ type: 'saveEnd', transferId: reserved.transferId });
    assert.equal(reservedEnd.filename, '_CON.txt');

    // Invalid destination values are rejected before any write.
    assert.equal((await host.request({ type: 'saveBegin', destDir: 'relative', filename: 'a.bin', totalBytes: 1 })).ok, false);
    assert.equal((await host.request({ type: 'saveBegin', destDir: '\\\\server\\share', filename: 'a.bin', totalBytes: 1 })).ok, false);
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: moveFile moves a finished browser file into the destination', { skip: SKIP }, async () => {
  const srcDir = makeTempDir('move-src');
  const destDir = makeTempDir('move-dest');
  const host = await startHost();
  try {
    const src = path.join(srcDir, 'browser-download.bin');
    fs.writeFileSync(src, Buffer.from('moved-content'));
    const moved = await host.request({
      type: 'moveFile',
      sourcePath: src,
      destDir,
      filename: 'final-name.bin',
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.filename, 'final-name.bin');
    assert.equal(moved.path, path.join(path.resolve(destDir), 'final-name.bin'));
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(moved.path, 'utf8'), 'moved-content');

    // Second move of the same name -> uniquified.
    const src2 = path.join(srcDir, 'browser-download-2.bin');
    fs.writeFileSync(src2, Buffer.from('second'));
    const moved2 = await host.request({ type: 'moveFile', sourcePath: src2, destDir, filename: 'final-name.bin' });
    assert.equal(moved2.ok, true);
    assert.equal(moved2.filename, 'final-name (1).bin');

    // Missing source is rejected.
    const missing = await host.request({ type: 'moveFile', sourcePath: path.join(srcDir, 'nope.bin'), destDir, filename: 'x.bin' });
    assert.equal(missing.ok, false);

    // Source already inside the destination folder: keep its name as-is
    // (user picked Brave's Downloads folder; don't rename demo.bin -> demo (1).bin).
    const already = path.join(destDir, 'already.bin');
    fs.writeFileSync(already, Buffer.from('keep-name'));
    const sameDir = await host.request({ type: 'moveFile', sourcePath: already, destDir, filename: 'renamed.bin' });
    assert.equal(sameDir.ok, true);
    assert.equal(sameDir.filename, 'already.bin');
    assert.equal(sameDir.path, path.join(path.resolve(destDir), 'already.bin'));
    assert.equal(fs.existsSync(already), true);
    assert.equal(fs.existsSync(path.join(destDir, 'renamed.bin')), false);
  } finally {
    await host.close();
    removeDir(srcDir);
    removeDir(destDir);
  }
});

test('native host: saveWriteAt out-of-order + pause/resume + SHA-256 + .meta.json cleanup', { skip: SKIP }, async () => {
  const crypto = await import('node:crypto');
  const dir = makeTempDir('writeat');
  const host = await startHost();
  try {
    const content = Buffer.alloc(64 * 1024 + 333);
    for (let i = 0; i < content.length; i += 1) content[i] = (i * 53 + 7) & 0xff;
    const expectedHash = crypto.createHash('sha256').update(content).digest('hex');

    const begin = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'direct-test.bin',
      totalBytes: content.length,
      randomAccess: true,
    });
    assert.equal(begin.ok, true);
    assert.ok(begin.tempName.startsWith('.sd-part-') && begin.tempName.endsWith('.tmp'));

    const part1 = content.subarray(0, 20000);
    const part2 = content.subarray(20000, 45000);
    const part3 = content.subarray(45000);

    // Out-of-bounds write must be rejected.
    const oob = await host.request({
      type: 'saveWriteAt',
      transferId: begin.transferId,
      offset: content.length - 2,
      data: b64(Buffer.from('1234')),
    });
    assert.equal(oob.ok, false);

    // Write part 3 first (out of order), then part 1, then pause with .meta.json.
    const w3 = await host.request({
      type: 'saveWriteAt',
      transferId: begin.transferId,
      offset: 45000,
      data: b64(part3),
    });
    assert.equal(w3.ok, true);

    const w1 = await host.request({
      type: 'saveWriteAt',
      transferId: begin.transferId,
      offset: 0,
      data: b64(part1),
    });
    assert.equal(w1.ok, true);

    const paused = await host.request({
      type: 'savePause',
      transferId: begin.transferId,
      meta: { id: 'dl-1', completedSegments: [0, 2], totalSize: content.length },
    });
    assert.equal(paused.ok, true);
    const metaPath = path.join(path.resolve(dir), `${begin.tempName}.meta.json`);
    assert.equal(fs.existsSync(path.join(dir, begin.tempName)), true, 'temp file kept on pause');
    assert.equal(fs.existsSync(metaPath), true, '.meta.json created on pause');

    // Resume using resumeTempName, write missing part 2, then saveEnd.
    const resumed = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'direct-test.bin',
      totalBytes: content.length,
      randomAccess: true,
      resumeTempName: begin.tempName,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.tempName, begin.tempName);

    const w2 = await host.request({
      type: 'saveWriteAt',
      transferId: resumed.transferId,
      offset: 20000,
      data: b64(part2),
    });
    assert.equal(w2.ok, true);

    const ended = await host.request({ type: 'saveEnd', transferId: resumed.transferId });
    assert.equal(ended.ok, true);
    assert.equal(ended.bytes, content.length);
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(ended.path)).digest('hex');
    assert.equal(actualHash, expectedHash, 'out-of-order resumed file must match SHA-256');
    assert.equal(fs.existsSync(metaPath), false, '.meta.json must be deleted on saveEnd');

    // Pause + abort by { destDir, tempName } must delete both .tmp and .meta.json.
    const b2 = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'cancel-paused.bin',
      totalBytes: 100,
      randomAccess: true,
    });
    await host.request({
      type: 'savePause',
      transferId: b2.transferId,
      meta: { id: 'dl-2', completedSegments: [] },
    });
    const meta2 = path.join(path.resolve(dir), `${b2.tempName}.meta.json`);
    assert.equal(fs.existsSync(meta2), true);
    const abortPaused = await host.request({
      type: 'saveAbort',
      destDir: dir,
      tempName: b2.tempName,
    });
    assert.equal(abortPaused.ok, true);
    assert.equal(fs.existsSync(path.join(dir, b2.tempName)), false);
    assert.equal(fs.existsSync(meta2), false);
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: Zone.Identifier MOTW on saveEnd + hashFile SHA-256 + scanFile validation', { skip: SKIP }, async () => {
  const crypto = await import('node:crypto');
  const dir = makeTempDir('security');
  const host = await startHost();
  try {
    const content = Buffer.from('hello-security-pipeline-content-1234567890');
    const expectedSha = crypto.createHash('sha256').update(content).digest('hex');

    const begin = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'motw-check.txt',
      totalBytes: content.length,
      randomAccess: true,
    });
    assert.equal(begin.ok, true);

    const w = await host.request({
      type: 'saveWriteAt',
      transferId: begin.transferId,
      offset: 0,
      data: b64(content),
    });
    assert.equal(w.ok, true);

    const end = await host.request({ type: 'saveEnd', transferId: begin.transferId });
    assert.equal(end.ok, true);
    assert.equal(typeof end.motwApplied, 'boolean');

    // On NTFS Windows, Zone.Identifier ADS should be written with ZoneId=3.
    if (end.motwApplied) {
      const adsContent = fs.readFileSync(`${end.path}:Zone.Identifier`, 'utf8');
      assert.match(adsContent, /\[ZoneTransfer\]/);
      assert.match(adsContent, /ZoneId=3/);
    }

    // hashFile returns exact lowercase SHA-256 hex.
    const hashed = await host.request({ type: 'hashFile', path: end.path });
    assert.equal(hashed.ok, true);
    assert.equal(hashed.sha256, expectedSha);
    assert.equal(hashed.bytes, content.length);

    // hashFile / scanFile reject missing and UNC paths.
    assert.equal((await host.request({ type: 'hashFile', path: path.join(dir, 'missing.bin') })).ok, false);
    assert.equal((await host.request({ type: 'hashFile', path: '\\\\server\\share\\x.bin' })).ok, false);
    assert.equal((await host.request({ type: 'scanFile', path: '\\\\server\\share\\x.bin' })).ok, false);

    // saveEnd with applyMotw: false skips writing Zone.Identifier ADS.
    const bNoMotw = await host.request({
      type: 'saveBegin',
      destDir: dir,
      filename: 'no-motw.txt',
      totalBytes: 4,
      randomAccess: true,
    });
    await host.request({
      type: 'saveWriteAt',
      transferId: bNoMotw.transferId,
      offset: 0,
      data: b64(Buffer.from('test')),
    });
    const endNoMotw = await host.request({
      type: 'saveEnd',
      transferId: bNoMotw.transferId,
      applyMotw: false,
    });
    assert.equal(endNoMotw.ok, true);
    assert.equal(endNoMotw.motwApplied, false);
    assert.equal(fs.existsSync(`${endNoMotw.path}:Zone.Identifier`), false);
  } finally {
    await host.close();
    removeDir(dir);
  }
});

test('native host: downloadStart downloads via multi-socket HTTP Range and verifies SHA-256 + MZ guard', { skip: SKIP }, async () => {
  const http = await import('node:http');
  const crypto = await import('node:crypto');
  const dir = makeTempDir('direct-dl');

  // 1.2 MiB deterministic binary payload (triggers 4 parallel TCP ranges)
  const payload = Buffer.alloc(1200 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 17) & 0xff;
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  // Disguised PE executable payload ("MZ...") served as .pdf
  const disguised = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(1020, 0x41)]);

  const server = http.createServer((req, res) => {
    const data = req.url === '/evil.pdf' ? disguised : payload;
    const range = req.headers.range;
    if (range && /^bytes=\d+-\d+$/.test(range)) {
      const [sStr, eStr] = range.slice(6).split('-');
      const start = Number(sStr);
      const end = Math.min(data.length - 1, Number(eStr));
      const slice = data.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(data.length), 'Accept-Ranges': 'bytes' });
    res.end(data);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const events = [];
  let waitResolver = null;
  const waitForEvent = (predicate, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const existing = events.find(predicate);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for native event')), timeoutMs);
      waitResolver = (evt) => {
        if (predicate(evt)) {
          clearTimeout(timer);
          waitResolver = null;
          resolve(evt);
        }
      };
    });

  const host = await startHost((evt) => {
    events.push(evt);
    if (waitResolver) waitResolver(evt);
  });

  try {
    // 1) Normal multi-socket download (4 threads) -> exact SHA-256 match
    const startRes = await host.request({
      type: 'downloadStart',
      downloadId: 'dl-direct-1',
      url: `${baseUrl}/file.bin`,
      destDir: dir,
      filename: 'native-direct.bin',
      totalBytes: payload.length,
      threads: 4,
      checkMagicBytes: true,
      applyMotw: true,
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.threads, 4);

    const complete = await waitForEvent((e) => e.downloadId === 'dl-direct-1' && e.event === 'downloadComplete');
    assert.equal(complete.bytes, payload.length);
    assert.equal(fs.existsSync(complete.path), true);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(complete.path)).digest('hex');
    assert.equal(actualSha, expectedSha, 'multi-socket native download must match exact SHA-256');

    // 2) Disguised MZ executable as .pdf -> blocked with downloadError and temp cleaned
    const evilStart = await host.request({
      type: 'downloadStart',
      downloadId: 'dl-evil-1',
      url: `${baseUrl}/evil.pdf`,
      destDir: dir,
      filename: 'invoice.pdf',
      totalBytes: disguised.length,
      threads: 2,
      checkMagicBytes: true,
      applyMotw: false,
    });
    assert.equal(evilStart.ok, true);

    const errEvt = await waitForEvent((e) => e.downloadId === 'dl-evil-1' && e.event === 'downloadError');
    assert.match(errEvt.error, /giả mạo|MZ/i);
    assert.equal(fs.existsSync(path.join(dir, 'invoice.pdf')), false);
  } finally {
    await host.close();
    await new Promise((resolve) => server.close(resolve));
    removeDir(dir);
  }
});
