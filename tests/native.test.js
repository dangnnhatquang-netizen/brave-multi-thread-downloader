/**
 * Unit tests for extension/lib/native.js using a fake chrome.runtime port.
 * Brave/native-helper integration is covered by smoke tests; these tests pin
 * chunking/base64/abort/disconnect behavior without launching a browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  bytesToBase64,
  detectNativeHost,
  isNativeMessagingSupported,
  saveFileToNative,
  validateNativeDir,
} from '../extension/lib/native.js';

function withFakeChrome(fakeRuntime, fn) {
  const original = globalThis.chrome;
  globalThis.chrome = { runtime: fakeRuntime };
  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      if (original === undefined) delete globalThis.chrome;
      else globalThis.chrome = original;
    });
}

function makeFakePort({ onPostMessage }) {
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    sent: [],
    disconnected: false,
    onMessage: { addListener(fn) { messageListeners.push(fn); } },
    onDisconnect: { addListener(fn) { disconnectListeners.push(fn); } },
    emitMessage(message) {
      for (const listener of [...messageListeners]) listener(message);
    },
    emitDisconnect() {
      for (const listener of [...disconnectListeners]) listener();
    },
    postMessage(message) {
      port.sent.push(message.type);
      onPostMessage(message, port);
    },
    disconnect() {
      port.disconnected = true;
    },
  };
  return port;
}

test('native adapter: only exposes native messaging APIs when chrome.runtime supports them', async () => {
  assert.equal(isNativeMessagingSupported(), false);
  await withFakeChrome({ sendNativeMessage() {}, connectNative() {} }, async () => {
    assert.equal(isNativeMessagingSupported(), true);
  });
});

test('native adapter: detectNativeHost maps missing helper to a Vietnamese error; base64 round-trips', async () => {
  const calls = [];
  await withFakeChrome({
    lastError: undefined,
    sendNativeMessage(host, message, callback) {
      calls.push({ host, message });
      callback({ ok: true, hostVersion: '0.2.0', platform: 'win32' });
    },
    connectNative() { throw new Error('connectNative must not be used for ping'); },
  }, async () => {
    const status = await detectNativeHost();
    assert.equal(status.available, true);
    assert.equal(status.hostVersion, '0.2.0');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, 'com.segmenteddownloader.host');
    assert.equal(calls[0].message.type, 'ping');
  });

  const fakeRuntime = {
    lastError: undefined,
    sendNativeMessage(host, message, callback) {
      fakeRuntime.lastError = { message: 'Specified native messaging host not found.' };
      callback(null);
      fakeRuntime.lastError = undefined;
    },
    connectNative() { throw new Error('not used'); },
  };
  await withFakeChrome(fakeRuntime, async () => {
    const status = await detectNativeHost();
    assert.equal(status.available, false);
    assert.match(status.error, /native helper/i);
    assert.match(status.error, /install\.ps1/);
  });

  const bytes = new Uint8Array(randomBytes(4099));
  assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
});

test('native adapter: validateNativeDir sends destDir and returns normalized path', async () => {
  const messages = [];
  await withFakeChrome({
    lastError: undefined,
    sendNativeMessage(host, message, callback) {
      messages.push(message);
      callback({ ok: true, destDir: 'D:\\Downloads\\Phim', destDirExists: true });
    },
    connectNative() { throw new Error('not used'); },
  }, async () => {
    const result = await validateNativeDir('  D:\\Downloads\\Phim  ');
    assert.equal(result.destDir, 'D:\\Downloads\\Phim');
    assert.equal(messages[0].type, 'validateDir');
    assert.equal(messages[0].destDir, '  D:\\Downloads\\Phim  ');
  });

  // Host rejection becomes a rejected Error with the host's message.
  await withFakeChrome({
    lastError: undefined,
    sendNativeMessage(host, message, callback) {
      callback({ ok: false, error: 'Thư mục lưu phải là đường dẫn tuyệt đối.' });
    },
    connectNative() { throw new Error('not used'); },
  }, async () => {
    await assert.rejects(() => validateNativeDir('relative'), /đường dẫn tuyệt đối/);
  });
});

test('native adapter: saveFileToNative streams chunks in order and closes the port', async () => {
  const content = Buffer.alloc(2500);
  for (let i = 0; i < content.length; i += 1) content[i] = (i * 31 + 7) & 0xff;
  const chunks = [];
  let fakeRuntime;
  let fakePort;
  fakeRuntime = {
    lastError: undefined,
    connectNative(host) {
      assert.equal(host, 'com.segmenteddownloader.host');
      fakePort = makeFakePort({
        onPostMessage(message, port) {
          queueMicrotask(() => {
            if (message.type === 'saveBegin') {
              port.emitMessage({ id: message.id, ok: true, transferId: 't-1', destDir: 'D:\\x', filename: message.filename });
            } else if (message.type === 'saveChunk') {
              chunks.push(Buffer.from(message.data, 'base64'));
              port.emitMessage({ id: message.id, ok: true, receivedBytes: chunks.reduce((sum, c) => sum + c.length, 0) });
            } else if (message.type === 'saveEnd') {
              port.emitMessage({ id: message.id, ok: true, path: 'D:\\x\\demo.bin', filename: 'demo.bin', bytes: content.length });
            } else if (message.type === 'saveAbort') {
              port.emitMessage({ id: message.id, ok: true });
            }
          });
        },
      });
      return fakePort;
    },
  };
  await withFakeChrome(fakeRuntime, async () => {
    const file = new Blob([content], { type: 'application/octet-stream' });
    const saved = await saveFileToNative(file, 'demo.bin', 'D:\\x', { chunkBytes: 1024 });
    assert.equal(saved.path, 'D:\\x\\demo.bin');
    assert.equal(saved.filename, 'demo.bin');
    assert.equal(saved.bytes, content.length);
    assert.equal(fakePort.sent[0], 'saveBegin');
    assert.equal(fakePort.sent.at(-1), 'saveEnd');
    assert.deepEqual(chunks.map((c) => c.length), [1024, 1024, 452]);
    assert.deepEqual(Buffer.concat(chunks), content);
    assert.equal(fakePort.disconnected, true);
    assert.equal(fakeRuntime.lastError, undefined);
  });
});

test('native adapter: abort during a chunk rejects AbortError and disconnects the port', async () => {
  const content = Buffer.alloc(3000, 1);
  const controller = new AbortController();
  let fakePort;
  let chunkSeen = false;
  await withFakeChrome({
    lastError: undefined,
    connectNative() {
      fakePort = makeFakePort({
        onPostMessage(message, port) {
          queueMicrotask(() => {
            if (message.type === 'saveBegin') {
              port.emitMessage({ id: message.id, ok: true, transferId: 't-abort', destDir: 'D:\\x', filename: message.filename });
            } else if (message.type === 'saveChunk') {
              chunkSeen = true;
              // Never answer the chunk; the test aborts while it is pending.
              setTimeout(() => controller.abort(), 10);
            }
          });
        },
      });
      return fakePort;
    },
  }, async () => {
    const file = new Blob([content]);
    await assert.rejects(
      () => saveFileToNative(file, 'demo.bin', 'D:\\x', { chunkBytes: 1024, signal: controller.signal }),
      (error) => error && error.name === 'AbortError'
    );
    assert.equal(chunkSeen, true);
    assert.equal(fakePort.disconnected, true);
    assert.equal(fakePort.sent.includes('saveEnd'), false);
    assert.equal(controller.signal.aborted, true);
  });
});
