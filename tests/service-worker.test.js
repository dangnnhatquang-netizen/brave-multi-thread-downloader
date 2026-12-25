/**
 * Unit tests for `extension/service-worker.js` (auto-capture loop guards,
 * suggest-before-cancel, cleanup chain, manager popup query, action fallback).
 *
 * Contract: docs/CONTRACT.md rev 4 §5.2 and §6.
 *
 * `globalThis.chrome` is mocked BEFORE the dynamic import so the module's
 * load-time `registerListeners()` sees it. The query suffix on the import URL
 * guarantees a fresh module instance regardless of other test files. No
 * network/socket is used; `suggest` is the event's second argument (not a
 * `chrome.downloads` method).
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SELF_ID = 'self-extension-id';
const MANAGER_BASE = 'chrome-extension://test/manager.html';
const MANIFEST_PATH = new URL('../extension/manifest.json', import.meta.url);

/* -------------------------------------------------------------------------- */
/* chrome mock (installed before importing the service worker)                */
/* -------------------------------------------------------------------------- */

/** Ordered log of the calls the tests care about. */
const calls = [];

/** Failure switches so one test can exercise best-effort cleanup. */
const behavior = {
  failCancel: false,
  failRemoveFile: false,
  failErase: false,
  failOpenPopup: false,
  failWindowsCreate: false,
};

const registered = {
  determiningAdds: 0,
  actionAdds: 0,
  messageAdds: 0,
  determining: null,
  actionClick: null,
  message: null,
};

function record(entry) {
  calls.push(entry);
}

const chromeMock = {
  runtime: {
    id: SELF_ID,
    getURL(page) {
      return `chrome-extension://test/${page}`;
    },
    onMessage: {
      addListener(fn) {
        registered.messageAdds += 1;
        registered.message = fn;
      },
    },
  },
  action: {
    onClicked: {
      addListener(fn) {
        registered.actionAdds += 1;
        registered.actionClick = fn;
      },
    },
    async openPopup() {
      record({ type: 'action.openPopup' });
      if (behavior.failOpenPopup) throw new Error('action.openPopup failed');
    },
  },
  downloads: {
    onDeterminingFilename: {
      addListener(fn) {
        registered.determiningAdds += 1;
        registered.determining = fn;
      },
    },
    async cancel(id) {
      record({ type: 'downloads.cancel', id });
      if (behavior.failCancel) throw new Error('cancel failed');
    },
    async removeFile(id) {
      record({ type: 'downloads.removeFile', id });
      if (behavior.failRemoveFile) throw new Error('removeFile failed');
    },
    async erase(query) {
      record({ type: 'downloads.erase', query });
      if (behavior.failErase) throw new Error('erase failed');
    },
    async search(query) {
      record({ type: 'downloads.search', query });
      return [];
    },
  },
  tabs: {
    async create(options) {
      record({ type: 'tabs.create', options });
      return { id: 9001 };
    },
  },
  windows: {
    async create(options) {
      record({ type: 'windows.create', options });
      if (behavior.failWindowsCreate) throw new Error('windows.create failed');
      return { id: 7001 };
    },
  },
  permissions: {
    async contains(query) {
      record({ type: 'permissions.contains', query });
      return true;
    },
  },
};

globalThis.chrome = chromeMock;

// Dynamic import after the mock is installed; query suffix = fresh instance.
const swUrl = new URL('../extension/service-worker.js', import.meta.url);
swUrl.searchParams.set('sw-unit-test', '1');
const sw = await import(swUrl.href);

after(() => {
  delete globalThis.chrome;
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function reset() {
  calls.length = 0;
  behavior.failCancel = false;
  behavior.failRemoveFile = false;
  behavior.failErase = false;
  behavior.failOpenPopup = false;
  behavior.failWindowsCreate = false;
  if (typeof sw.clearPendingCapture === 'function') sw.clearPendingCapture();
}

/** `suggest` is a plain callback passed as the listener's second parameter. */
function createSuggestSpy({ throws = false } = {}) {
  const invocations = [];
  const suggest = (options) => {
    invocations.push(options);
    record({ type: 'suggest', options });
    if (throws) throw new Error('suggest failed');
  };
  return { suggest, invocations };
}

/** Flush pending microtasks (cleanup is chained with awaits) before asserting. */
function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function countType(type) {
  return calls.filter((call) => call.type === type).length;
}

function only(type) {
  const matches = calls.filter((call) => call.type === type);
  assert.equal(matches.length, 1, `expected exactly one ${type}, got ${matches.length}`);
  return matches[0];
}

function typesInOrder() {
  return calls.map((call) => call.type);
}

/* -------------------------------------------------------------------------- */
/* Listener registration                                                      */
/* -------------------------------------------------------------------------- */

test('registers downloads.onDeterminingFilename, action.onClicked and runtime.onMessage listeners', () => {
  assert.equal(registered.determiningAdds, 1, 'downloads.onDeterminingFilename.addListener called once');
  assert.equal(registered.actionAdds, 1, 'action.onClicked.addListener called once');
  assert.equal(registered.messageAdds, 1, 'runtime.onMessage.addListener called once');
  assert.equal(typeof registered.determining, 'function');
  assert.equal(typeof registered.actionClick, 'function');
  assert.equal(typeof registered.message, 'function');
  // The export surface required by the contract is present.
  for (const name of [
    'shouldCaptureDownload',
    'captureTargetUrl',
    'captureNameHint',
    'buildManagerUrl',
    'registerExportFilename',
    'takeExportFilename',
  ]) {
    assert.equal(typeof sw[name], 'function', `missing export ${name}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Capture flow: suggest -> cancel/removeFile/erase -> action.openPopup       */
/* -------------------------------------------------------------------------- */

test('http(s) item: suggest is called synchronously before cancel; cleanup and action popup follow', async () => {
  reset();
  const { suggest, invocations } = createSuggestSpy();
  const item = {
    id: 42,
    url: 'https://example.test/files/report%20final.pdf?x=1&y=2',
    finalUrl: 'https://cdn.example.test/final/report%20final.pdf?token=abc&sig=xyz',
    filename: '..\\..\\Users\\me\\Downloads\\Báo cáo.pdf',
  };

  const returned = registered.determining(item, suggest);
  // Listener must stay synchronous: no Promise / return true for Chrome.
  assert.equal(returned, undefined, 'listener must return undefined');
  // suggest is the only thing that must already have happened synchronously.
  assert.equal(invocations.length, 1, 'suggest must be called synchronously');
  assert.deepEqual(invocations[0], { filename: 'Báo cáo.pdf', conflictAction: 'uniquify' });
  assert.equal(countType('suggest'), 1);
  assert.equal(countType('action.openPopup'), 0, 'action popup opens after the async cleanup chain');
  assert.equal(sw.takePendingCapture(), null, 'no pending capture before cleanup finishes');

  await flushMicrotasks();

  const types = typesInOrder();
  const suggestIndex = types.indexOf('suggest');
  const cancelIndex = types.indexOf('downloads.cancel');
  assert.ok(suggestIndex >= 0, 'suggest was called');
  assert.ok(cancelIndex >= 0, 'cancel was called');
  assert.ok(suggestIndex < cancelIndex, 'suggest MUST be called before cancel');
  assert.equal(countType('suggest'), 1);
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(countType('downloads.removeFile'), 1);
  assert.equal(countType('downloads.erase'), 1);
  assert.equal(countType('action.openPopup'), 1);
  assert.equal(countType('windows.create'), 0, 'normal path must use the real action popup, not a window');
  assert.equal(countType('tabs.create'), 0);
  assert.equal(types.length, 5, `unexpected extra calls: ${types.join(', ')}`);

  // Cleanup params (CONTRACT §5.2: cancel(id), removeFile(id), erase({id})).
  assert.equal(only('downloads.cancel').id, 42);
  assert.equal(only('downloads.removeFile').id, 42);
  assert.deepEqual(only('downloads.erase').query, { id: 42 });

  // Pending capture is what the action popup fetches via runtime message.
  const capture = sw.takePendingCapture();
  assert.ok(capture, 'pending capture must exist for the action popup');
  assert.equal(capture.url, item.finalUrl, 'http(s) finalUrl is preferred as target');
  assert.equal(capture.name, 'Báo cáo.pdf', 'name is the sanitized basename, not the path');
  assert.equal(capture.name.includes('/'), false);
  assert.equal(capture.name.includes('\\'), false);
  assert.equal(capture.name.includes('..'), false);
  assert.equal(sw.takePendingCapture(), null, 'pending capture is one-shot');
});

test('http(s) item without finalUrl uses item.url; name falls back to URL basename when filename is absent', async () => {
  reset();
  const { suggest, invocations } = createSuggestSpy();
  const item = {
    id: 7,
    url: 'https://example.test/files/B%C3%A1o%20c%C3%A1o.pdf?download=1',
  };

  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  assert.equal(invocations.length, 1);
  assert.deepEqual(invocations[0], { filename: 'Báo cáo.pdf', conflictAction: 'uniquify' });

  await flushMicrotasks();
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(countType('action.openPopup'), 1);
  const capture = sw.takePendingCapture();
  assert.equal(capture.url, item.url, 'falls back to item.url when finalUrl is absent');
  assert.equal(capture.name, 'Báo cáo.pdf');
});

test('item.filename basename wins over the URL basename and is sanitized (reserved name)', async () => {
  reset();
  const { suggest, invocations } = createSuggestSpy();
  const item = {
    id: 8,
    url: 'https://example.test/files/url-name.bin',
    filename: 'C:\\Users\\me\\Downloads\\..\\..\\CON.txt',
  };
  registered.determining(item, suggest);
  assert.equal(invocations.length, 1);
  assert.deepEqual(invocations[0], { filename: '_CON.txt', conflictAction: 'uniquify' });
  await flushMicrotasks();
  const capture = sw.takePendingCapture();
  assert.equal(capture.url, item.url);
  assert.equal(capture.name, '_CON.txt');
});

test('byExtensionId for a different extension is still captured', async () => {
  reset();
  const { suggest, invocations } = createSuggestSpy();
  const item = {
    id: 21,
    url: 'https://example.test/other.bin',
    byExtensionId: 'another-extension-id',
  };
  registered.determining(item, suggest);
  assert.equal(invocations.length, 1);
  await flushMicrotasks();
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(countType('action.openPopup'), 1);
  assert.equal(sw.takePendingCapture().url, item.url);
});

/* -------------------------------------------------------------------------- */
/* Loop guards: skipped downloads must not suggest/cancel/open anything       */
/* -------------------------------------------------------------------------- */

test('non-http(s) schemes, self-created downloads and finalUrl blob/data are skipped silently', async () => {
  const skipped = [
    ['blob: url', { id: 1, url: 'blob:https://example.test/1234', filename: 'x.bin' }],
    ['data: url', { id: 2, url: 'data:text/plain;base64,aGVsbG8=', filename: 'x.txt' }],
    ['chrome-extension: url', { id: 3, url: 'chrome-extension://test/manager.html', filename: 'x.html' }],
    ['file: url', { id: 4, url: 'file:///C:/Users/me/secret.txt', filename: 'secret.txt' }],
    ['ftp: url', { id: 5, url: 'ftp://example.test/file.bin', filename: 'file.bin' }],
    ['javascript: url', { id: 6, url: 'javascript:alert(1)', filename: 'x' }],
    ['missing url', { id: 7, filename: 'x.bin' }],
    ['empty url', { id: 8, url: '' }],
    ['finalUrl blob with http url', { id: 9, url: 'https://example.test/a.bin', finalUrl: 'blob:https://example.test/abc' }],
    ['finalUrl data with http url', { id: 10, url: 'https://example.test/a.bin', finalUrl: 'data:text/plain,x' }],
    ['finalUrl file with http url', { id: 11, url: 'https://example.test/a.bin', finalUrl: 'file:///C:/x' }],
    ['finalUrl chrome-extension with http url', { id: 12, url: 'https://example.test/a.bin', finalUrl: 'chrome-extension://test/x' }],
    ['item.url blob even when finalUrl is http', { id: 13, url: 'blob:https://example.test/abc', finalUrl: 'https://example.test/a.bin' }],
    ['byExtensionId === self (http url)', { id: 14, url: 'https://example.test/a.bin', byExtensionId: SELF_ID }],
    ['byExtensionId === self (with finalUrl)', { id: 15, url: 'https://example.test/a.bin', finalUrl: 'https://cdn.example.test/a.bin', byExtensionId: SELF_ID }],
    ['null item', null],
    ['undefined item', undefined],
  ];

  for (const [label, item] of skipped) {
    reset();
    const { suggest, invocations } = createSuggestSpy();
    const returned = registered.determining(item, suggest);
    assert.equal(returned, undefined, `${label}: listener must return undefined`);
    await flushMicrotasks();
    assert.equal(invocations.length, 0, `${label}: suggest must not be called`);
    assert.equal(calls.length, 0, `${label}: no cancel/removeFile/erase/tabs call, got ${typesInOrder().join(', ')}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Action fallback (default_popup handles the normal icon click)              */
/* -------------------------------------------------------------------------- */

test('action click (fallback) opens manager popup with no query parameters', async () => {
  reset();
  const returned = registered.actionClick();
  assert.equal(returned, undefined);
  await flushMicrotasks();

  assert.equal(calls.length, 1, `unexpected calls: ${typesInOrder().join(', ')}`);
  const options = only('windows.create').options;
  assert.equal(options.type, 'popup');
  assert.equal(options.focused, true);
  assert.equal(typeof options.url, 'string');
  const tabUrl = new URL(options.url);
  assert.equal(tabUrl.protocol, 'chrome-extension:');
  assert.equal(tabUrl.host, 'test');
  assert.equal(tabUrl.pathname, '/manager.html');
  assert.equal(tabUrl.search, '', 'action click must not pass url/name query params');
  assert.equal(tabUrl.hash, '');
  assert.equal(tabUrl.href, MANAGER_BASE);
  assert.equal(tabUrl.searchParams.get('url'), null);
  assert.equal(tabUrl.searchParams.get('name'), null);
  assert.equal(countType('suggest'), 0);
  assert.equal(countType('downloads.cancel'), 0);
  assert.equal(countType('windows.create'), 1);
});

test('if action.openPopup fails, falls back to a popup window with the captured URL in query', async () => {
  reset();
  behavior.failOpenPopup = true;
  const { suggest } = createSuggestSpy();
  const item = {
    id: 44,
    url: 'https://example.test/files/popup-fallback.bin',
    filename: 'popup-fallback.bin',
  };
  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  await flushMicrotasks();

  assert.equal(countType('action.openPopup'), 1);
  assert.equal(countType('windows.create'), 1);
  assert.equal(countType('tabs.create'), 0);
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(sw.takePendingCapture(), null, 'pending must be cleared when falling back to a window');
  const options = only('windows.create').options;
  assert.equal(options.type, 'popup');
  assert.equal(options.focused, true);
  const tabUrl = new URL(options.url);
  assert.equal(tabUrl.pathname, '/manager.html');
  assert.equal(tabUrl.searchParams.get('url'), item.url);
  assert.equal(tabUrl.searchParams.get('name'), 'popup-fallback.bin');
});

test('if both action.openPopup and windows.create fail, falls back to a normal tab without losing the URL', async () => {
  reset();
  behavior.failOpenPopup = true;
  behavior.failWindowsCreate = true;
  const { suggest } = createSuggestSpy();
  const item = {
    id: 45,
    url: 'https://example.test/files/tab-fallback.bin',
    filename: 'tab-fallback.bin',
  };
  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  await flushMicrotasks();

  assert.equal(countType('action.openPopup'), 1);
  assert.equal(countType('windows.create'), 1);
  assert.equal(countType('tabs.create'), 1);
  assert.equal(sw.takePendingCapture(), null);
  const options = only('tabs.create').options;
  assert.equal(options.active, true);
  const tabUrl = new URL(options.url);
  assert.equal(tabUrl.pathname, '/manager.html');
  assert.equal(tabUrl.searchParams.get('url'), item.url);
  assert.equal(tabUrl.searchParams.get('name'), 'tab-fallback.bin');
});

test('runtime take-pending-capture: only the manager page can consume; one-shot + TTL', async () => {
  reset();
  const { suggest } = createSuggestSpy();
  const item = {
    id: 51,
    url: 'https://example.test/files/pending.bin',
    filename: 'pending.bin',
  };
  registered.determining(item, suggest);
  await flushMicrotasks();

  // Wrong extension id or wrong page must not consume the pending capture.
  let response;
  registered.message({ type: 'take-pending-capture' }, { id: 'other-extension', url: MANAGER_BASE }, (r) => { response = r; });
  assert.deepEqual(response, { ok: false });
  registered.message({ type: 'take-pending-capture' }, { id: SELF_ID, url: 'chrome-extension://test/other.html' }, (r) => { response = r; });
  assert.deepEqual(response, { ok: false });

  // Own manager page consumes it exactly once.
  registered.message(
    { type: 'take-pending-capture' },
    { id: SELF_ID, url: MANAGER_BASE },
    (r) => { response = r; },
  );
  assert.equal(response.ok, true);
  assert.equal(response.capture.url, item.url);
  assert.equal(response.capture.name, 'pending.bin');
  registered.message(
    { type: 'take-pending-capture' },
    { id: SELF_ID, url: MANAGER_BASE },
    (r) => { response = r; },
  );
  assert.equal(response.ok, true);
  assert.equal(response.capture, null, 'one-shot: second popup open gets null');

  // Expired pending capture is discarded by TTL.
  const second = createSuggestSpy();
  registered.determining({ id: 52, url: 'https://example.test/files/expired.bin' }, second.suggest);
  await flushMicrotasks();
  assert.equal(sw.takePendingCapture(Date.now() + 61 * 1000), null);
  assert.equal(sw.takePendingCapture(), null);
});

/* -------------------------------------------------------------------------- */
/* Best-effort errors                                                         */
/* -------------------------------------------------------------------------- */

test('cleanup errors are swallowed: all steps are attempted and the manager still opens', async () => {
  reset();
  behavior.failCancel = true;
  behavior.failRemoveFile = true;
  behavior.failErase = true;
  const { suggest, invocations } = createSuggestSpy();
  const item = {
    id: 33,
    url: 'https://example.test/files/error-case.bin',
    filename: 'error-case.bin',
  };

  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  assert.equal(invocations.length, 1);
  await flushMicrotasks();

  assert.equal(countType('suggest'), 1);
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(countType('downloads.removeFile'), 1);
  assert.equal(countType('downloads.erase'), 1);
  assert.equal(countType('action.openPopup'), 1);
  assert.equal(calls.length, 5, `unexpected calls: ${typesInOrder().join(', ')}`);

  const capture = sw.takePendingCapture();
  assert.equal(capture.url, item.url);
  assert.equal(capture.name, 'error-case.bin');
});

test('a throwing suggest is swallowed and does not block cancel/cleanup or the action popup', async () => {
  reset();
  const { suggest, invocations } = createSuggestSpy({ throws: true });
  const item = { id: 34, url: 'https://example.test/files/suggest-throws.bin' };

  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  assert.equal(invocations.length, 1, 'suggest was still invoked once, synchronously');
  await flushMicrotasks();

  const types = typesInOrder();
  assert.ok(types.indexOf('suggest') < types.indexOf('downloads.cancel'), 'suggest precedes cancel');
  assert.equal(countType('downloads.cancel'), 1);
  assert.equal(countType('downloads.removeFile'), 1);
  assert.equal(countType('downloads.erase'), 1);
  assert.equal(countType('action.openPopup'), 1);
  const capture = sw.takePendingCapture();
  assert.equal(capture.url, item.url);
  assert.equal(capture.name, 'suggest-throws.bin');
});

/* -------------------------------------------------------------------------- */
/* Pure helper exports (CONTRACT §5.2)                                        */
/* -------------------------------------------------------------------------- */

test('shouldCaptureDownload: only http(s) items, with finalUrl/byExtensionId loop guards', () => {
  const captured = [
    { id: 1, url: 'https://example.test/file.bin' },
    { id: 2, url: 'http://example.test/file.bin' },
    { id: 3, url: 'https://example.test/a', finalUrl: 'https://cdn.example.test/a' },
    { id: 4, url: 'https://example.test/a', finalUrl: 'http://cdn.example.test/a' },
    { id: 5, url: 'https://example.test/a', byExtensionId: 'other-extension-id' },
    {
      id: 6,
      url: 'https://example.test/a',
      finalUrl: 'https://cdn.example.test/a',
      byExtensionId: 'other-extension-id',
    },
  ];
  for (const item of captured) {
    assert.equal(sw.shouldCaptureDownload(item, SELF_ID), true, `expected capture: ${JSON.stringify(item)}`);
  }

  const skipped = [
    null,
    undefined,
    {},
    { id: 1 },
    { id: 1, url: '' },
    { id: 1, url: 'not a url' },
    { id: 1, url: 'blob:https://example.test/1' },
    { id: 1, url: 'data:text/plain,x' },
    { id: 1, url: 'chrome-extension://test/manager.html' },
    { id: 1, url: 'file:///C:/x' },
    { id: 1, url: 'ftp://example.test/x' },
    { id: 1, url: 'javascript:alert(1)' },
    // item.url must be http(s), even if finalUrl is http(s): skip (safe).
    { id: 1, url: 'blob:https://example.test/1', finalUrl: 'https://example.test/a' },
    { id: 1, url: 'data:text/plain,x', finalUrl: 'https://example.test/a' },
    // finalUrl present but non-http(s): skip; never fall back to the original url.
    { id: 1, url: 'https://example.test/a', finalUrl: 'blob:https://example.test/1' },
    { id: 1, url: 'https://example.test/a', finalUrl: 'data:text/plain,x' },
    { id: 1, url: 'https://example.test/a', finalUrl: 'file:///C:/x' },
    { id: 1, url: 'https://example.test/a', finalUrl: 'chrome-extension://test/x' },
    // Downloads created by this extension itself (export/fallback loop guard).
    { id: 1, url: 'https://example.test/a', byExtensionId: SELF_ID },
    {
      id: 1,
      url: 'https://example.test/a',
      finalUrl: 'https://cdn.example.test/a',
      byExtensionId: SELF_ID,
    },
  ];
  for (const item of skipped) {
    assert.equal(sw.shouldCaptureDownload(item, SELF_ID), false, `expected skip: ${JSON.stringify(item)}`);
  }
});

test('captureTargetUrl: prefers http(s) finalUrl, refuses non-http finalUrl, falls back to http(s) url', () => {
  const cases = [
    [{ url: 'https://example.test/a', finalUrl: 'https://cdn.example.test/a' }, 'https://cdn.example.test/a'],
    [{ url: 'https://example.test/a', finalUrl: 'http://cdn.example.test/a' }, 'http://cdn.example.test/a'],
    [{ url: 'http://example.test/a' }, 'http://example.test/a'],
    [{ url: 'https://example.test/a' }, 'https://example.test/a'],
    // finalUrl present but non-http(s) -> '', never the original url.
    [{ url: 'https://example.test/a', finalUrl: 'blob:https://example.test/x' }, ''],
    [{ url: 'https://example.test/a', finalUrl: 'data:text/plain,x' }, ''],
    [{ url: 'https://example.test/a', finalUrl: 'file:///C:/x' }, ''],
    [{ url: 'https://example.test/a', finalUrl: 'chrome-extension://test/x' }, ''],
    // No finalUrl -> url only when http(s).
    [{ url: 'blob:https://example.test/x' }, ''],
    [{ url: 'data:text/plain,x' }, ''],
    [{ url: 'chrome-extension://test/x' }, ''],
    [{ url: 'file:///C:/x' }, ''],
    [{ url: 'ftp://example.test/x' }, ''],
    [{ url: 'blob:https://example.test/x', finalUrl: 'https://example.test/a' }, 'https://example.test/a'],
    [null, ''],
    [undefined, ''],
    [{}, ''],
    [{ url: '' }, ''],
  ];
  for (const [item, expected] of cases) {
    assert.equal(sw.captureTargetUrl(item), expected, JSON.stringify(item));
  }

  // The safe combination: target helper alone would return finalUrl, but the
  // listener skips it because item.url itself is not http(s).
  const blobUrlWithHttpFinal = { url: 'blob:https://example.test/x', finalUrl: 'https://example.test/a' };
  assert.equal(sw.captureTargetUrl(blobUrlWithHttpFinal), 'https://example.test/a');
  assert.equal(sw.shouldCaptureDownload(blobUrlWithHttpFinal, SELF_ID), false);
});

test('captureNameHint: basename of item.filename, else URL basename, decoded, sanitized, fallback', () => {
  const target = 'https://cdn.example.test/final/fallback%20name.bin?token=1#frag';
  const cases = [
    // item.filename wins; both separators handled; traversal stripped.
    [{ filename: 'C:\\Users\\me\\Downloads\\Báo cáo.pdf' }, target, 'Báo cáo.pdf'],
    [{ filename: '../../etc/passwd' }, target, 'passwd'],
    [{ filename: 'C:\\dir\\CON.txt' }, target, '_CON.txt'],
    // Folder-only filename -> URL basename.
    [{ filename: 'a/b/' }, target, 'fallback name.bin'],
    // No filename -> URL basename, decoded, query/fragment ignored.
    [{}, 'https://example.test/files/B%C3%A1o%20c%C3%A1o.pdf?download=1', 'Báo cáo.pdf'],
    [{ filename: '' }, 'https://example.test/files/a%20b.txt#x', 'a b.txt'],
    // URL without a file component -> default fallback (query is not a name).
    [{}, 'https://example.test/', 'download.bin'],
    [{}, 'https://example.test/?file=secret.txt', 'download.bin'],
    // Percent-encoded filename is decoded (safeDecode) before sanitizing.
    [{ filename: 'B%C3%A1o%20c%C3%A1o.pdf' }, target, 'Báo cáo.pdf'],
    // Broken percent escapes are kept as-is, not thrown.
    [{ filename: '100% done.txt' }, target, '100% done.txt'],
  ];
  for (const [item, targetUrl, expected] of cases) {
    assert.equal(sw.captureNameHint(item, targetUrl), expected, JSON.stringify(item));
  }

  // targetUrl omitted -> derived from item (finalUrl preferred, else url).
  assert.equal(sw.captureNameHint({ url: 'https://example.test/files/from-url.txt' }), 'from-url.txt');
  assert.equal(
    sw.captureNameHint({ url: 'https://example.test/files/from-url.txt', filename: 'from-filename.txt' }),
    'from-filename.txt',
  );
  assert.equal(
    sw.captureNameHint({
      url: 'https://example.test/first.txt',
      finalUrl: 'https://cdn.example.test/second.txt',
    }),
    'second.txt',
  );
  assert.equal(sw.captureNameHint(null, 'https://example.test/files/x.bin'), 'x.bin');
});

test('buildManagerUrl: absolute base, encoded url/name query, sanitized name, no raw concatenation', () => {
  const item = {
    url: 'https://example.test/files/a b.txt?x=1&y=2#frag',
    filename: '../../etc/passwd',
  };
  const tabUrl = sw.buildManagerUrl(item, MANAGER_BASE);
  const parsed = new URL(tabUrl);

  assert.equal(parsed.protocol, 'chrome-extension:');
  assert.equal(parsed.host, 'test');
  assert.equal(parsed.pathname, '/manager.html');
  assert.equal(parsed.hash, '');
  assert.ok(tabUrl.startsWith(`${MANAGER_BASE}?`), 'base gets a query string appended');
  assert.equal(parsed.searchParams.get('url'), item.url, 'url round-trips exactly');
  assert.equal(parsed.searchParams.get('name'), 'passwd', 'name is basename + sanitized');
  assert.equal(parsed.searchParams.get('name') === '', false);

  // URLSearchParams encoding, never raw string concatenation.
  assert.ok(
    tabUrl.includes('url=https%3A%2F%2Fexample.test%2Ffiles%2Fa+b.txt%3Fx%3D1%26y%3D2%23frag'),
    `url must be encoded: ${tabUrl}`,
  );
  assert.ok(tabUrl.includes('name=passwd'));
  assert.equal(tabUrl.includes('https://example.test'), false, 'target URL must not be inserted raw');
  assert.equal(tabUrl.includes('&y=2'), false, 'target query delimiters must be encoded');
  assert.equal(tabUrl.includes('../'), false, 'no traversal in the tab URL');

  // Names containing query delimiters/characters are encoded, not interpreted.
  const special = sw.buildManagerUrl(
    { url: 'https://example.test/x.bin', filename: 'a b&c=d.txt' },
    MANAGER_BASE,
  );
  const specialParsed = new URL(special);
  assert.equal(specialParsed.searchParams.get('url'), 'https://example.test/x.bin');
  assert.equal(specialParsed.searchParams.get('name'), 'a b&c=d.txt');
  assert.equal(specialParsed.searchParams.get('c'), null, 'name content must not leak query params');
  assert.ok(special.includes('name=a+b%26c%3Dd.txt'), `name must be encoded: ${special}`);

  // http(s) finalUrl preferred as target; name still from filename (decoded).
  const finalItem = {
    url: 'https://example.test/original',
    finalUrl: 'https://cdn.example.test/final/f%C3%A1i%20li%E1%BB%87u.pdf?token=abc',
    filename: '..\\..\\B%C3%A1o%20c%C3%A1o.pdf',
  };
  const finalParsed = new URL(sw.buildManagerUrl(finalItem, MANAGER_BASE));
  assert.equal(finalParsed.searchParams.get('url'), finalItem.finalUrl);
  assert.equal(finalParsed.searchParams.get('name'), 'Báo cáo.pdf');

  // No filename and a URL without a path -> download.bin.
  const fallbackParsed = new URL(sw.buildManagerUrl({ url: 'https://example.test/' }, MANAGER_BASE));
  assert.equal(fallbackParsed.searchParams.get('url'), 'https://example.test/');
  assert.equal(fallbackParsed.searchParams.get('name'), 'download.bin');

  // Base is the manager page itself; its query is not polluted by the base.
  assert.equal(parsed.searchParams.getAll('url').length, 1);
  assert.equal(parsed.searchParams.getAll('name').length, 1);
});

/* -------------------------------------------------------------------------- */
/* Export filename handshake (own blob exports)                               */
/* -------------------------------------------------------------------------- */

test('registerExportFilename/takeExportFilename: validates, sanitizes, one-shot, TTL', () => {
  assert.equal(sw.registerExportFilename('https://example.test/a', 'a.bin'), false);
  assert.equal(sw.registerExportFilename('blob:https://example.test/a', ''), false);
  assert.equal(sw.registerExportFilename('blob:https://example.test/a', '   '), false);
  assert.equal(sw.takeExportFilename(null, SELF_ID), null);

  const url = 'blob:chrome-extension://test/ttl-1';
  assert.equal(sw.registerExportFilename(url, '../../etc/demo.bin'), true);
  assert.equal(sw.takeExportFilename({ url, byExtensionId: 'other' }, SELF_ID), null);
  assert.equal(sw.takeExportFilename({ url }, SELF_ID), null);
  assert.equal(sw.takeExportFilename({ url, byExtensionId: SELF_ID }, SELF_ID), 'demo.bin');
  assert.equal(sw.takeExportFilename({ url, byExtensionId: SELF_ID }, SELF_ID), null, 'one-shot');

  const oldUrl = 'blob:chrome-extension://test/ttl-old';
  sw.registerExportFilename(oldUrl, 'old.bin', Date.now() - 3 * 60 * 1000);
  assert.equal(
    sw.takeExportFilename({ url: oldUrl, byExtensionId: SELF_ID }, SELF_ID),
    null,
    'expired mapping must not be returned',
  );
});

test('runtime register-export-filename message: only own sender; own blob export suggests name without capture', async () => {
  reset();
  const url = 'blob:chrome-extension://test/export-handshake';
  assert.equal(typeof registered.message, 'function');

  let response;
  registered.message(
    { type: 'register-export-filename', url, filename: 'Báo cáo.pdf' },
    { id: SELF_ID },
    (r) => { response = r; },
  );
  assert.deepEqual(response, { ok: true });

  // Wrong sender must not be able to register a filename.
  const badUrl = 'blob:chrome-extension://test/export-bad-sender';
  let badResponse;
  registered.message(
    { type: 'register-export-filename', url: badUrl, filename: 'evil.bin' },
    { id: 'other-extension-id' },
    (r) => { badResponse = r; },
  );
  assert.deepEqual(badResponse, { ok: false });
  assert.equal(sw.takeExportFilename({ url: badUrl, byExtensionId: SELF_ID }, SELF_ID), null);

  // Malformed payload from our own sender is rejected.
  let malformedResponse;
  registered.message(
    { type: 'register-export-filename', url: 'https://example.test/not-blob', filename: 'x.bin' },
    { id: SELF_ID },
    (r) => { malformedResponse = r; },
  );
  assert.deepEqual(malformedResponse, { ok: false });

  const { suggest, invocations } = createSuggestSpy();
  const item = { id: 61, url, filename: 'uuid.txt', byExtensionId: SELF_ID };
  const returned = registered.determining(item, suggest);
  assert.equal(returned, undefined);
  assert.equal(invocations.length, 1, 'suggest called synchronously');
  assert.deepEqual(invocations[0], { filename: 'Báo cáo.pdf', conflictAction: 'uniquify' });
  await flushMicrotasks();
  assert.equal(countType('suggest'), 1);
  assert.equal(countType('downloads.cancel'), 0, 'own blob export is not captured');
  assert.equal(countType('downloads.removeFile'), 0);
  assert.equal(countType('downloads.erase'), 0);
  assert.equal(countType('action.openPopup'), 0, 'own blob export is not captured');
  assert.equal(countType('windows.create'), 0, 'no manager window for own blob export');

  // Mapping is one-shot.
  reset();
  const second = createSuggestSpy();
  registered.determining(item, second.suggest);
  await flushMicrotasks();
  assert.equal(second.invocations.length, 0);
  assert.equal(calls.length, 0);
});

test('own blob export without mapping remains skipped; web blob stays skipped', async () => {
  reset();
  const unmapped = createSuggestSpy();
  registered.determining(
    { id: 62, url: 'blob:chrome-extension://test/unmapped', byExtensionId: SELF_ID },
    unmapped.suggest,
  );
  await flushMicrotasks();
  assert.equal(unmapped.invocations.length, 0);
  assert.equal(calls.length, 0);

  const webBlob = createSuggestSpy();
  registered.determining({ id: 63, url: 'blob:https://example.test/web-blob' }, webBlob.suggest);
  await flushMicrotasks();
  assert.equal(webBlob.invocations.length, 0);
  assert.equal(calls.length, 0);
});

test('export filename mapping is capped at 20 most recent entries', () => {
  const prefix = 'blob:chrome-extension://test/cap-';
  for (let i = 0; i < 25; i += 1) {
    assert.equal(sw.registerExportFilename(`${prefix}${i}`, `file-${i}.bin`), true);
  }
  for (let i = 0; i < 5; i += 1) {
    assert.equal(
      sw.takeExportFilename({ url: `${prefix}${i}`, byExtensionId: SELF_ID }, SELF_ID),
      null,
      `oldest entry ${i} should have been evicted`,
    );
  }
  for (let i = 5; i < 25; i += 1) {
    assert.equal(
      sw.takeExportFilename({ url: `${prefix}${i}`, byExtensionId: SELF_ID }, SELF_ID),
      `file-${i}.bin`,
    );
  }
});

test('manifest: icon click opens manager.html as default_popup; nativeMessaging + offscreen + fixed key present', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.action.default_popup, 'manager.html');
  assert.equal(manifest.permissions.includes('downloads'), true);
  assert.equal(manifest.permissions.includes('nativeMessaging'), true);
  assert.equal(manifest.permissions.includes('offscreen'), true);
  assert.equal(typeof manifest.key, 'string');
  assert.ok(manifest.key.length > 100, 'fixed extension key must be present');
  assert.equal(manifest.host_permissions.includes('<all_urls>'), true);
});

test('ensureOffscreenDocument: creates once with BLOBS reason, checks getContexts/hasDocument, deduplicates concurrent calls', async () => {
  let exists = false;
  let createCalls = 0;
  let lastCreateArgs = null;

  const mockWithGetContexts = {
    runtime: {
      getURL: (page) => `chrome-extension://test/${page}`,
      async getContexts(filter) {
        assert.deepEqual(filter.contextTypes, ['OFFSCREEN_DOCUMENT']);
        return exists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
      },
    },
    offscreen: {
      async createDocument(args) {
        createCalls += 1;
        lastCreateArgs = args;
        await new Promise((r) => setTimeout(r, 10));
        exists = true;
      },
    },
  };

  // Concurrent calls must only trigger a single createDocument.
  await Promise.all([
    sw.ensureOffscreenDocument(mockWithGetContexts),
    sw.ensureOffscreenDocument(mockWithGetContexts),
  ]);
  assert.equal(createCalls, 1);
  assert.equal(lastCreateArgs.url, 'offscreen.html');
  assert.deepEqual(lastCreateArgs.reasons, ['BLOBS']);
  assert.equal(typeof lastCreateArgs.justification, 'string');
  assert.ok(lastCreateArgs.justification.length > 0);

  // Subsequent call sees existing document and does not create again.
  await sw.ensureOffscreenDocument(mockWithGetContexts);
  assert.equal(createCalls, 1);

  // Fallback to chrome.offscreen.hasDocument when getContexts is unavailable.
  let hasDocExists = false;
  let hasDocCreateCalls = 0;
  const mockWithHasDocument = {
    runtime: { getURL: (page) => `chrome-extension://test/${page}` },
    offscreen: {
      async hasDocument() {
        return hasDocExists;
      },
      async createDocument() {
        hasDocCreateCalls += 1;
        hasDocExists = true;
      },
    },
  };
  await sw.ensureOffscreenDocument(mockWithHasDocument);
  await sw.ensureOffscreenDocument(mockWithHasDocument);
  assert.equal(hasDocCreateCalls, 1);
});

test('runtime router: GET_STATE returns null without creating offscreen; START_DOWNLOAD creates offscreen and forwards', async () => {
  let offscreenExists = false;
  let createCalls = 0;
  const forwarded = [];

  chromeMock.runtime.getContexts = async () =>
    offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
  chromeMock.runtime.sendMessage = (msg, cb) => {
    forwarded.push(msg);
    cb({ ok: true, state: { phase: 'probing', url: msg.payload?.url || '' } });
  };
  chromeMock.offscreen = {
    async createDocument() {
      createCalls += 1;
      offscreenExists = true;
    },
  };

  try {
    // Unauthorized sender is rejected synchronously.
    let unauthRes;
    registered.message(
      { target: 'service-worker', type: 'GET_STATE' },
      { id: 'other-extension' },
      (r) => { unauthRes = r; },
    );
    assert.equal(unauthRes.ok, false);

    // GET_STATE when offscreen does not exist -> returns empty downloads without creating it.
    const getStateRes = await new Promise((resolve) => {
      const keepOpen = registered.message(
        { target: 'service-worker', type: 'GET_STATE' },
        { id: SELF_ID },
        resolve,
      );
      assert.equal(keepOpen, true);
    });
    assert.deepEqual(getStateRes, { ok: true, downloads: [], state: null });
    assert.equal(createCalls, 0);
    assert.equal(forwarded.length, 0);

    // START_DOWNLOAD ensures offscreen exists and forwards downloadId to target: 'offscreen'.
    const startRes = await new Promise((resolve) => {
      const keepOpen = registered.message(
        {
          target: 'service-worker',
          type: 'START_DOWNLOAD',
          payload: { downloadId: 'uuid-1', url: 'https://example.test/big.iso', threads: 4 },
        },
        { id: SELF_ID },
        resolve,
      );
      assert.equal(keepOpen, true);
    });
    assert.equal(createCalls, 1);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].target, 'offscreen');
    assert.equal(forwarded[0].type, 'START_DOWNLOAD');
    assert.equal(forwarded[0].payload.downloadId, 'uuid-1');
    assert.equal(forwarded[0].payload.url, 'https://example.test/big.iso');
    assert.equal(startRes.ok, true);
  } finally {
    delete chromeMock.runtime.getContexts;
    delete chromeMock.runtime.sendMessage;
    delete chromeMock.offscreen;
  }
});

test('smart capture filters: minCaptureSizeBytes and ignoredDomains skip matching downloads', async () => {
  try {
    sw.setCaptureSettings({
      minCaptureSizeBytes: 5 * 1024 * 1024,
      ignoredDomains: 'docs.google.com, Example.org',
    });

    // Small file (< 5 MB) is skipped.
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 1, url: 'https://files.test/small.zip', fileSize: 1024 * 1024 },
        SELF_ID,
      ),
      false,
    );
    // Large file (>= 5 MB) is captured.
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 2, url: 'https://files.test/big.iso', fileSize: 10 * 1024 * 1024 },
        SELF_ID,
      ),
      true,
    );
    // Unknown fileSize (-1 or undefined) is still captured.
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 3, url: 'https://files.test/unknown.bin', fileSize: -1 },
        SELF_ID,
      ),
      true,
    );
    // Exact domain and subdomain in ignoredDomains are skipped.
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 4, url: 'https://docs.google.com/export/a.pdf', fileSize: 20 * 1024 * 1024 },
        SELF_ID,
      ),
      false,
    );
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 5, url: 'https://cdn.example.org/big.iso', fileSize: 20 * 1024 * 1024 },
        SELF_ID,
      ),
      false,
    );

    // UPDATE_CAPTURE_SETTINGS runtime message updates SW settings.
    const res = await new Promise((resolve) => {
      registered.message(
        {
          target: 'service-worker',
          type: 'UPDATE_CAPTURE_SETTINGS',
          payload: { minCaptureSizeBytes: 1048576, ignoredDomains: 'github.com' },
        },
        { id: SELF_ID },
        resolve,
      );
    });
    assert.equal(res.ok, true);
    assert.equal(res.settings.minCaptureSizeBytes, 1048576);
    assert.deepEqual(res.settings.ignoredDomains, ['github.com']);

    // Per-domain size rules: github.com(1MB) skips < 1MB and captures >= 1MB; docs.google.com(0) skips all.
    sw.setCaptureSettings({
      minCaptureSizeBytes: 0,
      ignoredDomains: [],
      domainRules: [
        { domain: 'https://GitHub.com/user/repo', maxBytes: 1024 * 1024 },
        { domain: 'docs.google.com', maxBytes: 0 },
      ],
    });
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 6, url: 'https://github.com/a/b/small.zip', fileSize: 512 * 1024 },
        SELF_ID,
      ),
      false,
      'github.com(1MB) should skip 512 KiB file',
    );
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 7, url: 'https://releases.github.com/a/b/large.zip', fileSize: 5 * 1024 * 1024 },
        SELF_ID,
      ),
      true,
      'github.com(1MB) should still capture 5 MiB file',
    );
    assert.equal(
      sw.shouldCaptureDownload(
        { id: 8, url: 'https://docs.google.com/export/huge.pdf', fileSize: 50 * 1024 * 1024 },
        SELF_ID,
      ),
      false,
      'docs.google.com(0) should skip all file sizes',
    );
  } finally {
    // Restore defaults so other tests remain unaffected.
    sw.setCaptureSettings({ minCaptureSizeBytes: 0, ignoredDomains: [], domainRules: [] });
  }
});

test('offscreen verifyResumeProbe: validates ETag, Last-Modified, totalBytes and supportsRanges', async () => {
  const { verifyResumeProbe } = await import('../extension/offscreen.js');
  const saved = { totalBytes: 1000, etag: '"abc"', lastModified: 'Mon, 01 Jan 2026 00:00:00 GMT' };

  assert.equal(verifyResumeProbe(saved, { supportsRanges: true, totalBytes: 1000, etag: '"abc"' }).ok, true);
  assert.equal(verifyResumeProbe(saved, { supportsRanges: false, totalBytes: 1000, etag: '"abc"' }).ok, false);
  assert.equal(verifyResumeProbe(saved, { supportsRanges: true, totalBytes: 2000, etag: '"abc"' }).ok, false);
  assert.equal(verifyResumeProbe(saved, { supportsRanges: true, totalBytes: 1000, etag: '"xyz"' }).ok, false);
  assert.equal(
    verifyResumeProbe(
      { totalBytes: 1000, etag: null, lastModified: 'Mon, 01 Jan 2026 00:00:00 GMT' },
      { supportsRanges: true, totalBytes: 1000, etag: null, lastModified: 'Tue, 02 Jan 2026 00:00:00 GMT' },
    ).ok,
    false,
  );
});

test('offscreen idle auto-close: closes document after idle timeout and cancels when new activity arrives', async () => {
  let exists = true;
  let closeCalls = 0;
  const mockApi = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      async getContexts() {
        return exists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
      },
    },
    offscreen: {
      async closeDocument() {
        closeCalls += 1;
        exists = false;
      },
    },
  };

  // Schedule idle close, then cancel before it fires -> must not close.
  sw.scheduleOffscreenIdleClose(mockApi, 25);
  sw.cancelOffscreenIdleClose();
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(closeCalls, 0);

  // Schedule idle close and let it expire -> closes offscreen document.
  sw.scheduleOffscreenIdleClose(mockApi, 20);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(closeCalls, 1);
  assert.equal(exists, false);
});
