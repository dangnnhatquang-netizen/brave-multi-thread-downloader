/**
 * Unit tests for `extension/lib/download.js` (probe + multi-range engine).
 *
 * Contract: docs/CONTRACT.md rev 2 §4.2 and §6.
 * Everything here uses an injected fake `fetchImpl` and a fake writer; no
 * sockets, no real timers beyond tiny test delays/backoff values, no browser
 * APIs. Assertions are written against the contract, not against internal
 * helper names.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { probeDownload, downloadSegments } from '../extension/lib/download.js';

const DEFAULT_URL = 'https://example.test/files/report.bin';

/* -------------------------------------------------------------------------- */
/* Small test utilities                                                       */
/* -------------------------------------------------------------------------- */

/** Deterministic pseudo-random bytes so a misplaced chunk is always detected. */
function makeSource(total, seed = 17) {
  const out = new Uint8Array(total);
  let state = seed >>> 0;
  for (let i = 0; i < total; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 1 } = {}) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await delay(intervalMs);
  }
}

function isAbortError(error) {
  return Boolean(error) && typeof error === 'object' && error.name === 'AbortError';
}

function abortError() {
  return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

/**
 * Minimal response-like object for probe/engine code.
 * `headers` is a plain lowercase-insensitive object; the implementation reads
 * both `Headers` and plain objects. The body exposes `cancel()` and, when
 * desired, `arrayBuffer()`.
 */
function segmentResponse(source, start, end, options = {}) {
  const bytes = options.bytes ?? source.slice(start, end + 1);
  const total = options.total ?? source.length;
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (options.contentRange !== null) {
    headers['Content-Range'] =
      options.contentRange ?? `bytes ${start}-${end}/${total}`;
  }
  if (options.encoding !== undefined) headers['Content-Encoding'] = options.encoding;
  for (const [key, value] of Object.entries(options.headers ?? {})) headers[key] = value;

  const arrayBuffer =
    options.arrayBuffer ??
    (async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

  return {
    status: options.status ?? 206,
    headers,
    url: options.url ?? DEFAULT_URL,
    body: { cancel: async () => {} },
    arrayBuffer,
  };
}

/** Response for statuses where the engine only looks at the status code. */
function statusResponse(status, headers = {}) {
  return {
    status,
    headers,
    url: DEFAULT_URL,
    body: { cancel: async () => {} },
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

/** Best-effort Range header parser used by the fake fetch; invalid => 400. */
function parseRequestRange(init) {
  const headers = init && init.headers ? init.headers : {};
  const raw = headers.Range;
  const match = typeof raw === 'string' ? /^bytes=(\d+)-(\d+)$/.exec(raw) : null;
  if (!match) return { raw, valid: false, start: NaN, end: NaN };
  return { raw, valid: true, start: Number(match[1]), end: Number(match[2]) };
}

/**
 * Fake fetch for the engine: records every call and its active concurrency,
 * then delegates the response to `onCall` (or serves `source` bytes by default).
 */
function createRangeFetch(source, onCall = null) {
  const calls = [];
  const stats = { active: 0, maxActive: 0 };
  const fetchImpl = async (url, init) => {
    const parsed = parseRequestRange(init);
    const headers = init && init.headers ? init.headers : {};
    const call = {
      url,
      init,
      headers,
      credentials: init ? init.credentials : undefined,
      range: parsed.raw,
      start: parsed.start,
      end: parsed.end,
      index: calls.length,
    };
    calls.push(call);
    stats.active += 1;
    if (stats.active > stats.maxActive) stats.maxActive = stats.active;
    try {
      if (!parsed.valid) return statusResponse(400);
      if (onCall) {
        const result = await onCall(call, { source, calls, stats });
        if (result) return result;
      }
      return segmentResponse(source, parsed.start, parsed.end);
    } finally {
      stats.active -= 1;
    }
  };
  return { fetchImpl, calls, stats };
}

/**
 * Fake writer implementing the full adapter surface but recording what the
 * engine actually uses. `close`/`abort` count calls so tests can prove the
 * engine never invokes lifecycle methods.
 */
function createFakeWriter(totalBytes) {
  const writes = [];
  const data = new Uint8Array(totalBytes);
  const lifecycle = { close: 0, abort: 0 };
  const writer = {
    async writeAt(position, bytes) {
      if (!Number.isInteger(position) || position < 0) {
        throw new Error(`writeAt received invalid position: ${position}`);
      }
      if (!(bytes instanceof Uint8Array)) {
        throw new Error('writeAt must receive a Uint8Array');
      }
      if (position + bytes.byteLength > totalBytes) {
        throw new Error(`writeAt out of bounds: ${position}+${bytes.byteLength}`);
      }
      writes.push({ position, length: bytes.byteLength, bytes: Uint8Array.from(bytes) });
      data.set(bytes, position);
    },
    close() {
      lifecycle.close += 1;
    },
    abort() {
      lifecycle.abort += 1;
    },
  };
  return { writer, writes, data, lifecycle };
}

/** Build a response-like object for probe tests; tracks body cancellation. */
function probeResponse({
  status = 206,
  headers = {},
  url,
  bodyCancelled,
  bodyRead,
} = {}) {
  const wrapped = {};
  wrapped.status = status;
  wrapped.headers = headers;
  if (url !== undefined) wrapped.url = url;
  wrapped.body = {
    cancel: async () => {
      if (bodyCancelled) bodyCancelled.count += 1;
    },
  };
  wrapped.arrayBuffer = async () => {
    if (bodyRead) bodyRead.count += 1;
    throw new Error('probeDownload must not read the response body');
  };
  return wrapped;
}

function probe206(headers = {}, url) {
  return probeResponse({
    status: 206,
    headers: { 'Content-Range': 'bytes 0-0/10', ...headers },
    url,
  });
}

/* -------------------------------------------------------------------------- */
/* probeDownload                                                              */
/* -------------------------------------------------------------------------- */

test('probeDownload: 206 bytes 0-0 requests metadata, cancels body, prefers strong ETag', async () => {
  const url = 'https://example.test/files/original.bin?token=abc';
  const finalUrl = 'https://cdn.example.test/final/B%C3%A1o%20c%C3%A1o.pdf?token=abc';
  const bodyCancelled = { count: 0 };
  const bodyRead = { count: 0 };
  const calls = [];
  const fetchImpl = async (requestUrl, init) => {
    calls.push({ url: requestUrl, init });
    return probeResponse({
      status: 206,
      url: finalUrl,
      headers: {
        'Content-Range': 'bytes 0-0/2048',
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="report.txt"',
        ETag: '"etag-v1"',
        'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
      },
      bodyCancelled,
      bodyRead,
    });
  };

  const result = await probeDownload(url, { fetchImpl });

  // One GET with the probe Range header; header-only, body cancelled, not read.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, url);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Range, 'bytes=0-0');
  assert.equal(calls[0].init.credentials, 'include');
  assert.equal(bodyCancelled.count, 1, 'probe body must be cancelled');
  assert.equal(bodyRead.count, 0, 'probe must not download/read the body');

  assert.equal(result.url, url);
  assert.equal(result.finalUrl, finalUrl);
  assert.equal(result.filename, 'report.txt');
  assert.equal(result.totalBytes, 2048);
  assert.equal(result.supportsRanges, true);
  assert.equal(result.contentType, 'application/octet-stream');
  assert.equal(result.etag, '"etag-v1"');
  assert.equal(result.lastModified, 'Wed, 21 Oct 2015 07:28:00 GMT');
  assert.equal(result.ifRange, '"etag-v1"');
});

test('probeDownload: ifRange falls back from weak ETag to Last-Modified, else null', async () => {
  const cases = [
    {
      label: 'weak etag + last-modified -> last-modified',
      headers: { ETag: 'W/"weak"', 'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT' },
      expected: 'Wed, 21 Oct 2015 07:28:00 GMT',
    },
    {
      label: 'weak etag only -> null',
      headers: { ETag: 'W/"weak"' },
      expected: null,
    },
    {
      label: 'last-modified only (trimmed) -> last-modified',
      headers: { 'Last-Modified': '  Wed, 21 Oct 2015 07:28:00 GMT  ' },
      expected: 'Wed, 21 Oct 2015 07:28:00 GMT',
    },
    {
      label: 'no validators -> null',
      headers: {},
      expected: null,
    },
    {
      label: 'strong etag beats last-modified (trimmed)',
      headers: { ETag: '  "strong"  ', 'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT' },
      expected: '"strong"',
    },
  ];

  for (const { label, headers, expected } of cases) {
    const result = await probeDownload(DEFAULT_URL, {
      fetchImpl: async () => probe206(headers),
    });
    assert.equal(result.ifRange, expected, label);
  }
});

test('probeDownload: filename uses Content-Disposition / URL basename / fallbackName, sanitized', async () => {
  // (a) RFC 5987 filename* wins over filename and is sanitized (traversal stripped).
  let result = await probeDownload('https://example.test/download?token=1', {
    fetchImpl: async () =>
      probe206({
        'Content-Disposition':
          'attachment; filename="fallback.bin"; filename*=UTF-8\'\'..%2F..%2Fsecret.txt',
      }),
  });
  assert.equal(result.filename, 'secret.txt');

  // (b) No Content-Disposition: basename of the final (redirect) URL, decoded;
  // query and fragment are not part of the name.
  result = await probeDownload('https://example.test/files/original.bin', {
    fetchImpl: async () =>
      probe206({}, 'https://cdn.example.test/final/B%C3%A1o%20c%C3%A1o.pdf?token=1#frag'),
  });
  assert.equal(result.finalUrl, 'https://cdn.example.test/final/B%C3%A1o%20c%C3%A1o.pdf?token=1#frag');
  assert.equal(result.filename, 'Báo cáo.pdf');

  // (c) No response.url and a URL without a file component: fallbackName is used
  // and sanitized (basename + Windows reserved name).
  result = await probeDownload('https://example.test/', {
    fetchImpl: async () => probe206({}),
    fallbackName: '../hint/CON.txt',
  });
  assert.equal(result.finalUrl, 'https://example.test/');
  assert.equal(result.filename, '_CON.txt');

  // (d) A plain filename with traversal is sanitized too.
  result = await probeDownload('https://example.test/x', {
    fetchImpl: async () =>
      probe206({ 'Content-Disposition': 'attachment; filename="../../etc/passwd"' }),
  });
  assert.equal(result.filename, 'passwd');
});

test('probeDownload: 200 with Content-Length -> supportsRanges false; honours credentials omit', async () => {
  const url = 'https://example.test/no-range.bin';
  const bodyCancelled = { count: 0 };
  const bodyRead = { count: 0 };
  const calls = [];
  const fetchImpl = async (requestUrl, init) => {
    calls.push({ url: requestUrl, init });
    return probeResponse({
      status: 200,
      url,
      headers: {
        'Content-Length': '4096',
        'Content-Disposition': 'attachment; filename="full.bin"',
      },
      bodyCancelled,
      bodyRead,
    });
  };

  const result = await probeDownload(url, { fetchImpl, credentials: 'omit' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Range, 'bytes=0-0');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(bodyCancelled.count, 1, 'the full 200 body must not be downloaded');
  assert.equal(bodyRead.count, 0);
  assert.equal(result.totalBytes, 4096);
  assert.equal(result.supportsRanges, false);
  assert.equal(result.filename, 'full.bin');
  assert.equal(result.url, url);
  assert.equal(result.finalUrl, url);
});

test('probeDownload: 200 without a valid positive Content-Length is rejected', async () => {
  for (const contentLength of [undefined, '', '0', '-5', 'abc', '12.5']) {
    const headers = {};
    if (contentLength !== undefined) headers['Content-Length'] = contentLength;
    await assert.rejects(
      probeDownload(DEFAULT_URL, {
        fetchImpl: async () => probeResponse({ status: 200, headers }),
      }),
      Error,
      `Content-Length=${JSON.stringify(contentLength)}`,
    );
  }
});

test('probeDownload: rejects compressed responses, accepts identity/empty encoding', async () => {
  for (const encoding of ['gzip', 'br', 'deflate', 'gzip, br']) {
    for (const status of [206, 200]) {
      await assert.rejects(
        probeDownload(DEFAULT_URL, {
          fetchImpl: async () =>
            probeResponse({
              status,
              headers: { 'Content-Encoding': encoding },
            }),
        }),
        (error) => error instanceof Error && !isAbortError(error) && /nén|Content-Encoding/i.test(error.message),
        `encoding=${encoding} status=${status}`,
      );
    }
  }

  const source = makeSource(10);
  const result = await probeDownload(DEFAULT_URL, {
    fetchImpl: async () => segmentResponse(source, 0, 0, { encoding: 'identity' }),
  });
  assert.equal(result.supportsRanges, true);
  assert.equal(result.totalBytes, 10);

  const empty = await probeDownload(DEFAULT_URL, {
    fetchImpl: async () => segmentResponse(source, 0, 0),
  });
  assert.equal(empty.supportsRanges, true);
});

test('probeDownload: rejects other statuses and invalid 206 Content-Range values', async () => {
  for (const status of [404, 403, 416, 500, 302, 204]) {
    await assert.rejects(
      probeDownload(DEFAULT_URL, {
        fetchImpl: async () => probeResponse({ status }),
      }),
      (error) => error instanceof Error && !isAbortError(error),
      `status=${status}`,
    );
  }

  const badRanges = [
    undefined, // missing header
    'bytes */100', // unsatisfied
    'bytes 1-1/100', // start must be 0
    'bytes 0-1/100', // end must be 0
    'bytes 0-0/*', // total must be known for a ranged download
    'bytes 0-0/0', // total must be > 0
    'bytes 0-0/10.5',
    'items 0-0/100',
    'garbage',
  ];
  for (const contentRange of badRanges) {
    const headers = {};
    if (contentRange !== undefined) headers['Content-Range'] = contentRange;
    await assert.rejects(
      probeDownload(DEFAULT_URL, {
        fetchImpl: async () => probeResponse({ status: 206, headers }),
      }),
      (error) => error instanceof Error && !isAbortError(error),
      `Content-Range=${JSON.stringify(contentRange)}`,
    );
  }
});

test('probeDownload: pre-aborted signal rejects AbortError without fetching', async () => {
  const controller = new AbortController();
  controller.abort();
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return probe206({});
  };

  await assert.rejects(
    probeDownload(DEFAULT_URL, { fetchImpl, signal: controller.signal }),
    (error) => isAbortError(error),
  );
  assert.equal(fetchCalls, 0);
});

test('probeDownload: abort during fetch rejects AbortError, not a network error', async () => {
  const controller = new AbortController();
  const state = { started: 0 };
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      state.started += 1;
      assert.equal(init.signal, controller.signal);
      const onAbort = () => reject(abortError());
      if (init.signal.aborted) onAbort();
      else init.signal.addEventListener('abort', onAbort, { once: true });
    });

  const promise = probeDownload(DEFAULT_URL, { fetchImpl, signal: controller.signal });
  await waitFor(() => state.started === 1);
  controller.abort();
  await assert.rejects(promise, (error) => isAbortError(error));
});

test('probeDownload: network rejection becomes a clear Error; AbortError stays AbortError', async () => {
  const networkError = new TypeError('network down');
  await assert.rejects(
    probeDownload(DEFAULT_URL, {
      fetchImpl: async () => {
        throw networkError;
      },
    }),
    (error) =>
      error instanceof Error &&
      !isAbortError(error) &&
      error !== networkError &&
      /Không kết nối|mạng/i.test(error.message),
  );

  // A fetch rejection named AbortError is propagated as an AbortError.
  await assert.rejects(
    probeDownload(DEFAULT_URL, {
      fetchImpl: async () => {
        throw abortError();
      },
    }),
    (error) => isAbortError(error),
  );
});

test('probeDownload: validates the URL before calling fetch', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return probe206({});
  };
  for (const badUrl of [
    'ftp://example.test/file',
    'file:///C:/x',
    'blob:https://example.test/123',
    'not a url',
    '',
    '   ',
  ]) {
    await assert.rejects(probeDownload(badUrl, { fetchImpl }), Error, JSON.stringify(badUrl));
  }
  assert.equal(fetchCalls, 0);
  // fetchImpl: null is not a function -> clear Error (assert.rejects resolves
  // to undefined in Node, so validate via the predicate instead).
  await assert.rejects(
    probeDownload(DEFAULT_URL, { fetchImpl: null }),
    (error) => error instanceof Error,
  );
});

/* -------------------------------------------------------------------------- */
/* downloadSegments: correctness, concurrency, summary                        */
/* -------------------------------------------------------------------------- */

test('downloadSegments: reconstructs bytes correctly when chunks finish out of order', async () => {
  const source = makeSource(1000);
  const gate = deferred();
  const run = createRangeFetch(source, async (call) => {
    if (call.start === 0) await gate.promise; // chunk 0 is the slow one
    return segmentResponse(source, call.start, call.end);
  });
  const fake = createFakeWriter(1000);
  const progress = [];
  const promise = downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 1000,
    threads: 4,
    writer: fake.writer,
    chunkSize: 100,
    fetchImpl: run.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    onProgress: (p) => progress.push(p),
  });

  // Chunks 1..9 complete first; chunk 0 is still blocked.
  await waitFor(() => fake.writes.length >= 9);
  assert.equal(fake.writes.length, 9);
  assert.ok(fake.writes.every((w) => w.position !== 0), 'chunk 0 must not be written yet');
  assert.notEqual(fake.writes[0].position, 0, 'first write happens out of order');

  gate.resolve();
  const result = await promise;

  assert.equal(fake.writes.length, 10);
  const positions = fake.writes.map((w) => w.position).sort((a, b) => a - b);
  assert.deepEqual(positions, [0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
  assert.deepEqual(fake.data, source, 'every byte must land at its exact position');
  assert.deepEqual(result, {
    totalBytes: 1000,
    chunkSize: 100,
    chunkCount: 10,
    threads: 4,
    downloadedBytes: 1000,
  });

  // Requests: one GET per chunk, exact Range, default credentials, no If-Range.
  assert.equal(run.calls.length, 10);
  for (const call of run.calls) {
    assert.equal(call.url, DEFAULT_URL);
    assert.equal(call.init.method, 'GET');
    assert.equal(call.credentials, 'include');
    assert.equal(call.range, `bytes=${call.start}-${call.end}`);
    assert.equal(call.end - call.start + 1, 100);
    assert.equal('If-Range' in call.headers, false, 'no If-Range header unless requested');
  }
  assert.equal(fake.lifecycle.close, 0, 'engine must not call writer.close');
  assert.equal(fake.lifecycle.abort, 0, 'engine must not call writer.abort');
  assert.equal(progress.length, 11, 'initial progress + one per written chunk');
});

test('downloadSegments: never runs more than `threads` workers at once', async () => {
  const source = makeSource(40);
  const run = createRangeFetch(source, async (call) => {
    await delay(4);
    return segmentResponse(source, call.start, call.end);
  });
  const fake = createFakeWriter(40);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 40,
    threads: 3,
    writer: fake.writer,
    chunkSize: 4,
    fetchImpl: run.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  assert.equal(run.calls.length, 10, '10 chunks of 4 bytes');
  assert.equal(run.stats.maxActive, 3, 'exactly 3 workers run in parallel');
  assert.equal(result.threads, 3);
  assert.equal(result.chunkCount, 10);
  assert.equal(result.chunkSize, 4);
  assert.equal(result.downloadedBytes, 40);
  assert.deepEqual(fake.data, source);
  assert.deepEqual(
    run.calls.map((c) => c.range).sort(),
    ['bytes=0-3', 'bytes=12-15', 'bytes=16-19', 'bytes=20-23', 'bytes=24-27', 'bytes=28-31', 'bytes=32-35', 'bytes=36-39', 'bytes=4-7', 'bytes=8-11'].sort(),
  );
});

test('downloadSegments: clamps threads to 16 and to the number of chunks', async () => {
  // threads=99 -> normalizeThreads -> 16 workers, 20 chunks available.
  const sourceA = makeSource(80);
  const runA = createRangeFetch(sourceA, async (call) => {
    await delay(2);
    return segmentResponse(sourceA, call.start, call.end);
  });
  const fakeA = createFakeWriter(80);
  const resultA = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 80,
    threads: 99,
    writer: fakeA.writer,
    chunkSize: 4,
    fetchImpl: runA.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.equal(resultA.threads, 16, 'threads clamp to MAX_THREADS=16');
  assert.equal(resultA.chunkCount, 20);
  assert.equal(runA.calls.length, 20);
  assert.equal(runA.stats.maxActive, 16);
  assert.deepEqual(fakeA.data, sourceA);

  // threads=8 but only 2 chunks -> 2 workers, summary.threads reflects workers.
  const sourceB = makeSource(8);
  const runB = createRangeFetch(sourceB, async (call) => {
    await delay(2);
    return segmentResponse(sourceB, call.start, call.end);
  });
  const fakeB = createFakeWriter(8);
  const resultB = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 8,
    threads: 8,
    writer: fakeB.writer,
    chunkSize: 4,
    fetchImpl: runB.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.equal(resultB.chunkCount, 2);
  assert.equal(resultB.threads, 2, 'workers = min(threads, chunks)');
  assert.equal(runB.stats.maxActive, 2);
  assert.deepEqual(fakeB.data, sourceB);
});

test('downloadSegments: default chunk size uses chooseChunkSize; explicit chunkSize is not clamped', async () => {
  // total=700,000, threads=4: raw=43,750 -> 64 KiB -> clamped to MIN 262,144.
  // 3 segments; 4 requested threads but only 3 chunks -> 3 workers.
  const sourceA = makeSource(700_000);
  const runA = createRangeFetch(sourceA);
  const fakeA = createFakeWriter(700_000);
  const resultA = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 700_000,
    threads: 4,
    writer: fakeA.writer,
    fetchImpl: runA.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.deepEqual(resultA, {
    totalBytes: 700_000,
    chunkSize: 262_144,
    chunkCount: 3,
    threads: 3,
    downloadedBytes: 700_000,
  });
  assert.deepEqual(
    runA.calls.map((c) => c.range).sort(),
    ['bytes=0-262143', 'bytes=262144-524287', 'bytes=524288-699999'].sort(),
  );
  assert.deepEqual(fakeA.data, sourceA);
  assert.equal(fakeA.writes.length, 3);

  // Explicit chunkSize=2 (below MIN_CHUNK_SIZE) is used verbatim:
  // 7 bytes -> [0-1],[2-3],[4-5],[6-6].
  const sourceB = makeSource(7);
  const runB = createRangeFetch(sourceB);
  const fakeB = createFakeWriter(7);
  const resultB = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 7,
    threads: 2,
    writer: fakeB.writer,
    chunkSize: 2,
    fetchImpl: runB.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.deepEqual(resultB, {
    totalBytes: 7,
    chunkSize: 2,
    chunkCount: 4,
    threads: 2,
    downloadedBytes: 7,
  });
  assert.deepEqual(
    runB.calls.map((c) => c.range).sort(),
    ['bytes=0-1', 'bytes=2-3', 'bytes=4-5', 'bytes=6-6'].sort(),
  );
  assert.deepEqual(fakeB.data, sourceB);
  assert.equal(fakeB.writes.length, 4);
});

/* -------------------------------------------------------------------------- */
/* onProgress                                                                 */
/* -------------------------------------------------------------------------- */

test('downloadSegments: onProgress gets an initial zero call and one update per written chunk', async () => {
  const source = makeSource(30);
  const run = createRangeFetch(source);
  const fake = createFakeWriter(30);
  const progress = [];
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 30,
    threads: 3,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    onProgress: (p) => progress.push({ ...p }),
  });

  assert.equal(result.chunkCount, 3);
  assert.equal(progress.length, 4, 'initial call + one call per successful write');

  const initial = progress[0];
  assert.equal(initial.downloadedBytes, 0);
  assert.equal(initial.completedChunks, 0);
  assert.equal(initial.totalBytes, 30);
  assert.equal(initial.totalChunks, 3);
  if ('percent' in initial) assert.equal(initial.percent, 0);

  for (let i = 1; i < progress.length; i += 1) {
    const p = progress[i];
    assert.equal(p.completedChunks, i, `completedChunks at update ${i}`);
    assert.equal(p.totalChunks, 3, `totalChunks at update ${i}`);
    assert.equal(p.totalBytes, 30);
    assert.equal(p.downloadedBytes, i * 10, `downloadedBytes at update ${i}`);
    if ('percent' in p) {
      const expected = (i * 10 * 100) / 30;
      assert.ok(Math.abs(p.percent - expected) < 1e-9, `percent at update ${i}`);
    }
  }

  const last = progress.at(-1);
  assert.equal(last.completedChunks, 3);
  assert.equal(last.downloadedBytes, 30);
  if ('percent' in last) assert.equal(last.percent, 100);
  assert.deepEqual(fake.data, source);
});

test('downloadSegments: onProgress errors (sync throw or async rejection) are swallowed', async () => {
  const source = makeSource(20);
  const runA = createRangeFetch(source);
  const fakeA = createFakeWriter(20);
  let syncCalls = 0;
  const resultA = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    threads: 2,
    writer: fakeA.writer,
    chunkSize: 10,
    fetchImpl: runA.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    onProgress: () => {
      syncCalls += 1;
      throw new Error('UI callback exploded');
    },
  });
  assert.equal(resultA.downloadedBytes, 20);
  assert.equal(syncCalls, 3, 'initial + 2 chunks; every throw is swallowed');
  assert.equal(runA.calls.length, 2);
  assert.deepEqual(fakeA.data, source);

  // Async rejection from the callback must not produce an unhandled rejection
  // or fail the download.
  const runB = createRangeFetch(source);
  const fakeB = createFakeWriter(20);
  let asyncCalls = 0;
  const resultB = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    threads: 2,
    writer: fakeB.writer,
    chunkSize: 10,
    fetchImpl: runB.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    onProgress: async () => {
      asyncCalls += 1;
      throw new Error('async UI callback exploded');
    },
  });
  assert.equal(resultB.downloadedBytes, 20);
  assert.equal(asyncCalls, 3);
  assert.deepEqual(fakeB.data, source);
  // Give Node a chance to surface any unhandled rejection from the callback.
  await delay(5);
});

/* -------------------------------------------------------------------------- */
/* Retry: statuses, network, short body, reader errors                        */
/* -------------------------------------------------------------------------- */

test('downloadSegments: retries retryable statuses (503/429/408) and succeeds', async () => {
  const source = makeSource(10);
  const planned = [503, 429, 408, null];
  const run = createRangeFetch(source, async (call) => {
    const status = planned[call.index];
    if (status === null || status === undefined) {
      return segmentResponse(source, call.start, call.end);
    }
    return statusResponse(status);
  });
  const fake = createFakeWriter(10);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 10,
    threads: 1,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    maxRetries: 3,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  assert.equal(run.calls.length, 4, 'initial attempt + 3 retries');
  assert.deepEqual(run.calls.map((c) => c.range), [
    'bytes=0-9',
    'bytes=0-9',
    'bytes=0-9',
    'bytes=0-9',
  ]);
  assert.equal(result.downloadedBytes, 10);
  assert.equal(result.threads, 1);
  assert.deepEqual(fake.data, source);
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

test('downloadSegments: gives up after maxRetries on retryable statuses', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source, async () => statusResponse(503));
  const fake = createFakeWriter(10);
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error && !isAbortError(error) && /HTTP 503/.test(error.message),
  );
  assert.equal(run.calls.length, 3, 'initial attempt + maxRetries=2');
  assert.equal(fake.writes.length, 0, 'failed response must not be written');
});

test('downloadSegments: retry backoff is min(retryMaxDelayMs, retryBaseDelayMs * 2**attemptIndex)', async () => {
  const source = makeSource(10);
  const observedDelays = async (retryBaseDelayMs, retryMaxDelayMs, statuses) => {
    const scheduled = [];
    const realSetTimeout = globalThis.setTimeout;
    const run = createRangeFetch(source, async (call) => {
      if (call.index < statuses.length) return statusResponse(statuses[call.index]);
      return segmentResponse(source, call.start, call.end);
    });
    const fake = createFakeWriter(10);
    // Record the requested backoff and let the timer fire immediately so the
    // test is fast and deterministic (the engine calls the global setTimeout).
    globalThis.setTimeout = (fn, ms, ...args) => {
      scheduled.push(ms);
      return realSetTimeout(fn, 0, ...args);
    };
    try {
      const result = await downloadSegments({
        url: DEFAULT_URL,
        totalBytes: 10,
        threads: 1,
        writer: fake.writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
        maxRetries: 3,
        retryBaseDelayMs,
        retryMaxDelayMs,
        chunkTimeoutMs: 0,
      });
      assert.equal(result.downloadedBytes, 10);
      assert.deepEqual(fake.data, source);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.equal(run.calls.length, statuses.length + 1);
    return scheduled;
  };

  // 3 retries: attemptIndex 0 -> 100, 1 -> 200, 2 -> min(250, 400) = 250.
  assert.deepEqual(await observedDelays(100, 250, [503, 429, 408]), [100, 200, 250]);
  // base 1000 > cap 250: all backoffs are capped at 250.
  assert.deepEqual(await observedDelays(1000, 250, [500, 502, 504]), [250, 250, 250]);
});

test('downloadSegments: does not retry non-retryable 4xx statuses', async () => {
  const source = makeSource(10);
  for (const status of [400, 401, 403, 404, 410, 416]) {
    const run = createRangeFetch(source, async () => statusResponse(status));
    const fake = createFakeWriter(10);
    await assert.rejects(
      downloadSegments({
        url: DEFAULT_URL,
        totalBytes: 10,
        threads: 1,
        writer: fake.writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
        maxRetries: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 2,
      }),
      (error) =>
        error instanceof Error &&
        !isAbortError(error) &&
        error.message.includes(String(status)),
      `HTTP ${status}`,
    );
    assert.equal(run.calls.length, 1, `HTTP ${status} must not be retried`);
    assert.equal(fake.writes.length, 0);
  }
});

test('downloadSegments: retries network rejections and succeeds', async () => {
  const source = makeSource(20);
  let failuresLeft = 2;
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const parsed = parseRequestRange(init);
    calls.push({ start: parsed.start, range: parsed.raw });
    if (parsed.start === 0 && failuresLeft > 0) {
      failuresLeft -= 1;
      throw new TypeError('network blip');
    }
    return segmentResponse(source, parsed.start, parsed.end);
  };
  const fake = createFakeWriter(20);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    threads: 2,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl,
    maxRetries: 3,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  assert.equal(calls.filter((c) => c.start === 0).length, 3, 'chunk 0: 2 rejections + success');
  assert.equal(calls.filter((c) => c.start === 10).length, 1, 'chunk 1 succeeds first try');
  assert.equal(result.downloadedBytes, 20);
  assert.deepEqual(fake.data, source);
  assert.equal(fake.writes.length, 2, 'failed attempts must never be written');
});

test('downloadSegments: throws after exhausting retries on persistent network rejection', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source, async () => {
    throw new TypeError('offline');
  });
  const fake = createFakeWriter(10);
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error && !isAbortError(error) && /Không kết nối|mạng/i.test(error.message),
  );
  assert.equal(run.calls.length, 3, 'initial attempt + 2 retries');
  assert.equal(fake.writes.length, 0);
});

test('downloadSegments: retries a short body and succeeds; the short body is never written', async () => {
  const source = makeSource(20);
  let shortOnce = false;
  const run = createRangeFetch(source, async (call) => {
    if (call.start === 0 && !shortOnce) {
      shortOnce = true;
      // Content-Range describes the full chunk, but only 4 of 10 bytes arrive.
      return segmentResponse(source, call.start, call.end, {
        bytes: source.slice(call.start, call.start + 4),
      });
    }
    return segmentResponse(source, call.start, call.end);
  });
  const fake = createFakeWriter(20);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    threads: 1,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  // threads=1: chunk 0 (short) -> chunk 0 retry (ok) -> chunk 1 (ok).
  assert.equal(run.calls.length, 3);
  assert.deepEqual(run.calls.map((c) => c.range), ['bytes=0-9', 'bytes=0-9', 'bytes=10-19']);
  assert.equal(fake.writes.length, 2, 'short bodies must not be written');
  assert.deepEqual(fake.data, source);
  assert.equal(result.downloadedBytes, 20);
});

test('downloadSegments: a persistently short body fails after maxRetries without writing', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source, async (call) =>
    segmentResponse(source, call.start, call.end, {
      bytes: source.slice(call.start, call.start + 3),
    }),
  );
  const fake = createFakeWriter(10);
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error &&
      !isAbortError(error) &&
      /đủ byte|ngắn|thiếu/i.test(error.message),
  );
  assert.equal(run.calls.length, 3, 'initial attempt + 2 retries');
  assert.equal(fake.writes.length, 0);
});

test('downloadSegments: retries body-read failures and succeeds', async () => {
  const source = makeSource(10);
  let readFailures = 1;
  let fetchCalls = 0;
  const fetchImpl = async (_url, init) => {
    fetchCalls += 1;
    const parsed = parseRequestRange(init);
    const response = segmentResponse(source, parsed.start, parsed.end);
    if (readFailures > 0) {
      readFailures -= 1;
      response.arrayBuffer = async () => {
        throw new Error('stream reset while reading body');
      };
    }
    return response;
  };
  const fake = createFakeWriter(10);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 10,
    threads: 1,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  assert.equal(fetchCalls, 2, 'reader failure: one retry then success');
  assert.equal(result.downloadedBytes, 10);
  assert.deepEqual(fake.data, source);
  assert.equal(fake.writes.length, 1);
});

test('downloadSegments: a body longer than the requested segment is fatal and not retried', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source, async (call) =>
    segmentResponse(source, call.start, call.end, {
      bytes: new Uint8Array(11).fill(7),
    }),
  );
  const fake = createFakeWriter(10);
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      maxRetries: 3,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error && !isAbortError(error) && /dài hơn|long/i.test(error.message),
  );
  assert.equal(run.calls.length, 1, 'over-long body must not be retried');
  assert.equal(fake.writes.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Non-retryable fidelity errors: 200 mid-run, wrong Content-Range, encoding  */
/* -------------------------------------------------------------------------- */

test('downloadSegments: HTTP 200 mid-run is fatal and not retried', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source, async () => statusResponse(200));
  const fake = createFakeWriter(10);
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      ifRange: '"etag-1"',
      maxRetries: 3,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error &&
      !isAbortError(error) &&
      /HTTP 200|không còn hỗ trợ Range/i.test(error.message),
  );
  assert.equal(run.calls.length, 1, '200 mid-run must not be retried');
  assert.equal(run.calls[0].headers['If-Range'], '"etag-1"');
  assert.equal(fake.writes.length, 0);
});

test('downloadSegments: a mismatched/missing Content-Range is fatal and not retried', async () => {
  const source = makeSource(10);
  const cases = [
    ['wrong total', { contentRange: 'bytes 0-9/11' }],
    ['wrong end', { contentRange: 'bytes 0-8/10' }],
    ['wrong start', { contentRange: 'bytes 1-9/10' }],
    ['unknown total', { contentRange: 'bytes 0-9/*' }],
    ['missing header', { contentRange: null }],
    ['malformed header', { contentRange: 'bytes */10' }],
  ];
  for (const [label, options] of cases) {
    const run = createRangeFetch(source, async (call) =>
      segmentResponse(source, call.start, call.end, options),
    );
    const fake = createFakeWriter(10);
    await assert.rejects(
      downloadSegments({
        url: DEFAULT_URL,
        totalBytes: 10,
        threads: 1,
        writer: fake.writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
        maxRetries: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 2,
      }),
      (error) => error instanceof Error && !isAbortError(error),
      label,
    );
    assert.equal(run.calls.length, 1, `${label}: must not be retried`);
    assert.equal(fake.writes.length, 0, `${label}: must not be written`);
  }
});

test('downloadSegments: compressed chunk responses are fatal and not retried', async () => {
  const source = makeSource(10);
  for (const encoding of ['gzip', 'br', 'deflate', 'gzip, br']) {
    const run = createRangeFetch(source, async (call) =>
      segmentResponse(source, call.start, call.end, { encoding }),
    );
    const fake = createFakeWriter(10);
    await assert.rejects(
      downloadSegments({
        url: DEFAULT_URL,
        totalBytes: 10,
        threads: 1,
        writer: fake.writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
        maxRetries: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 2,
      }),
      (error) =>
        error instanceof Error &&
        !isAbortError(error) &&
        /nén|Content-Encoding/i.test(error.message),
      `encoding=${encoding}`,
    );
    assert.equal(run.calls.length, 1, `${encoding}: must not be retried`);
    assert.equal(fake.writes.length, 0);
  }

  // "identity" is not compressed and is accepted.
  const runOk = createRangeFetch(source, async (call) =>
    segmentResponse(source, call.start, call.end, { encoding: 'identity' }),
  );
  const fakeOk = createFakeWriter(10);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 10,
    threads: 1,
    writer: fakeOk.writer,
    chunkSize: 10,
    fetchImpl: runOk.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.equal(result.downloadedBytes, 10);
  assert.deepEqual(fakeOk.data, source);
});

/* -------------------------------------------------------------------------- */
/* If-Range / credentials / per-request parameters                            */
/* -------------------------------------------------------------------------- */

test('downloadSegments: sends Range, If-Range and credentials on every chunk request', async () => {
  const source = makeSource(20);
  const run = createRangeFetch(source);
  const fake = createFakeWriter(20);
  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    threads: 2,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    ifRange: '"etag-abc"',
    credentials: 'omit',
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  assert.equal(run.calls.length, 2);
  assert.equal(result.downloadedBytes, 20);
  assert.deepEqual(fake.data, source);
  assert.deepEqual(
    run.calls.map((c) => c.range).sort(),
    ['bytes=0-9', 'bytes=10-19'].sort(),
  );
  for (const call of run.calls) {
    assert.equal(call.url, DEFAULT_URL);
    assert.equal(call.init.method, 'GET');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.headers['If-Range'], '"etag-abc"');
    assert.equal(call.init.headers['If-Range'], '"etag-abc"');
  }
});

/* -------------------------------------------------------------------------- */
/* Abort                                                                      */
/* -------------------------------------------------------------------------- */

test('downloadSegments: pre-aborted signal rejects AbortError without fetching or writing', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source);
  const fake = createFakeWriter(10);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      signal: controller.signal,
    }),
    (error) => isAbortError(error),
  );
  assert.equal(run.calls.length, 0);
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

test('downloadSegments: external abort while fetching rejects AbortError and writes nothing', async () => {
  const source = makeSource(40);
  const controller = new AbortController();
  const state = { started: 0, settled: 0 };
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      state.started += 1;
      const onAbort = () => {
        state.settled += 1;
        reject(abortError());
      };
      if (init.signal.aborted) onAbort();
      else init.signal.addEventListener('abort', onAbort, { once: true });
    });
  const fake = createFakeWriter(40);
  const promise = downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 40,
    threads: 2,
    writer: fake.writer,
    chunkSize: 4,
    fetchImpl,
    signal: controller.signal,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  await waitFor(() => state.started >= 2);
  controller.abort();
  await assert.rejects(promise, (error) => isAbortError(error));

  assert.equal(state.settled, state.started, 'all in-flight fetches settled before rejecting');
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

test('downloadSegments: external abort while reading a body rejects AbortError without writing', async () => {
  const source = makeSource(40);
  const controller = new AbortController();
  const state = { bodyReads: 0, bodyAborted: 0 };
  const fetchImpl = async (_url, init) => {
    const parsed = parseRequestRange(init);
    if (!parsed.valid) return statusResponse(400);
    return {
      status: 206,
      headers: {
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${source.length}`,
      },
      url: DEFAULT_URL,
      body: { cancel: async () => {} },
      arrayBuffer: () =>
        new Promise((_resolve, reject) => {
          state.bodyReads += 1;
          const onAbort = () => {
            state.bodyAborted += 1;
            reject(abortError());
          };
          if (init.signal.aborted) onAbort();
          else init.signal.addEventListener('abort', onAbort, { once: true });
        }),
    };
  };
  const fake = createFakeWriter(40);
  const promise = downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 40,
    threads: 1,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl,
    signal: controller.signal,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });

  await waitFor(() => state.bodyReads >= 1);
  controller.abort();
  await assert.rejects(promise, (error) => isAbortError(error));

  assert.equal(state.bodyAborted, state.bodyReads, 'pending body read was rejected by abort');
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

test('downloadSegments: abort during retry backoff is prompt (sleep is abort-aware)', async () => {
  const source = makeSource(10);
  const controller = new AbortController();
  const run = createRangeFetch(source, async () => statusResponse(503));
  const fake = createFakeWriter(10);
  const startedAt = Date.now();
  const promise = downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 10,
    threads: 1,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    signal: controller.signal,
    maxRetries: 3,
    retryBaseDelayMs: 5000,
    retryMaxDelayMs: 5000,
  });

  await waitFor(() => run.calls.length >= 1);
  await delay(10); // let the 5s backoff timer be scheduled
  controller.abort();
  await assert.rejects(promise, (error) => isAbortError(error));
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1500, `abort should cut the 5s backoff short (elapsed ${elapsed}ms)`);
  assert.equal(run.calls.length, 1, 'no retry fetch after abort');
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

/* -------------------------------------------------------------------------- */
/* Failure propagation / lifecycle                                            */
/* -------------------------------------------------------------------------- */

test('downloadSegments: first worker error stops remaining workers and surfaces the first error', async () => {
  const state = { started: 0, settled: 0 };
  const fetchImpl = async (_url, init) => {
    const parsed = parseRequestRange(init);
    state.started += 1;
    if (parsed.start === 0) {
      state.settled += 1;
      return statusResponse(404);
    }
    // Other workers wait until the engine aborts its internal signal.
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        state.settled += 1;
        reject(abortError());
      };
      if (init.signal.aborted) onAbort();
      else init.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  const fake = createFakeWriter(40);

  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 40,
      threads: 2,
      writer: fake.writer,
      chunkSize: 4,
      fetchImpl,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) =>
      error instanceof Error && !isAbortError(error) && /HTTP 404/.test(error.message),
  );

  assert.equal(state.started, 2, 'the two initial workers were the only fetches');
  assert.equal(state.settled, state.started, 'all started workers settled before rejection');
  assert.equal(fake.writes.length, 0, 'no partial data from the aborted workers');
  assert.equal(fake.lifecycle.close, 0);
  assert.equal(fake.lifecycle.abort, 0);
});

test('downloadSegments: writer errors surface unchanged and are not retried', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source);
  const failure = new Error('OPFS write failed');
  const writer = {
    async writeAt() {
      throw failure;
    },
  };

  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      maxRetries: 3,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    (error) => error === failure,
  );
  assert.equal(run.calls.length, 1, 'writer failure must not trigger a fetch retry');
});

/* -------------------------------------------------------------------------- */
/* Input validation                                                           */
/* -------------------------------------------------------------------------- */

test('downloadSegments: validates URL, totalBytes, writer and fetchImpl before fetching', async () => {
  const source = makeSource(10);
  const run = createRangeFetch(source);
  const writer = createFakeWriter(10).writer;

  for (const totalBytes of [0, -1, 1.5, NaN, Infinity, '10', undefined, null]) {
    await assert.rejects(
      downloadSegments({
        url: DEFAULT_URL,
        totalBytes,
        threads: 1,
        writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
      }),
      Error,
      `totalBytes=${String(totalBytes)}`,
    );
  }

  for (const badUrl of ['ftp://example.test/x', 'not a url', '']) {
    await assert.rejects(
      downloadSegments({
        url: badUrl,
        totalBytes: 10,
        threads: 1,
        writer,
        chunkSize: 10,
        fetchImpl: run.fetchImpl,
      }),
      Error,
      `url=${JSON.stringify(badUrl)}`,
    );
  }

  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: {},
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
    }),
    Error,
  );
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer: null,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
    }),
    Error,
  );
  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 10,
      threads: 1,
      writer,
      chunkSize: 10,
      fetchImpl: null,
    }),
    Error,
  );

  assert.equal(run.calls.length, 0, 'invalid inputs must not trigger any fetch');
});

/* -------------------------------------------------------------------------- */
/* Pause / Resume (completedSegments + onSegmentComplete)                     */
/* -------------------------------------------------------------------------- */

test('downloadSegments: resume skips completedSegments, preserves initial progress, and reconstructs file', async () => {
  const source = makeSource(40);
  const fake = createFakeWriter(40);
  // Simulate segments 0 (bytes 0-9) and 2 (bytes 20-29) already written before pause.
  await fake.writer.writeAt(0, source.subarray(0, 10));
  await fake.writer.writeAt(20, source.subarray(20, 30));

  const run = createRangeFetch(source);
  const progress = [];
  const newlyCompleted = [];

  const result = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 40,
    threads: 2,
    writer: fake.writer,
    chunkSize: 10,
    fetchImpl: run.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    completedSegments: [0, 2],
    onSegmentComplete: (index) => newlyCompleted.push(index),
    onProgress: (p) => progress.push({ ...p }),
  });

  // Only missing segments 1 (bytes 10-19) and 3 (bytes 30-39) should be fetched.
  assert.deepEqual(
    run.calls.map((c) => c.range).sort(),
    ['bytes=10-19', 'bytes=30-39'],
  );
  assert.deepEqual(newlyCompleted.sort((a, b) => a - b), [1, 3]);
  // Initial progress must already reflect the 20 bytes / 2 chunks from before pause.
  assert.equal(progress[0].downloadedBytes, 20);
  assert.equal(progress[0].completedChunks, 2);
  assert.equal(progress[0].percent, 50);
  assert.equal(result.downloadedBytes, 40);
  assert.deepEqual(fake.data, source);
});

test('downloadSegments: aborts immediately if offset 0 has MZ Magic Bytes disguised as .pdf or .png', async () => {
  const mzPayload = new Uint8Array(20);
  mzPayload[0] = 0x4d; // 'M'
  mzPayload[1] = 0x5a; // 'Z'
  const run = createRangeFetch(mzPayload);
  const fake = createFakeWriter(20);

  await assert.rejects(
    downloadSegments({
      url: DEFAULT_URL,
      totalBytes: 20,
      filename: 'invoice.pdf',
      threads: 2,
      writer: fake.writer,
      chunkSize: 10,
      fetchImpl: run.fetchImpl,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
    }),
    /giả mạo định dạng \.pdf/i,
  );
  // Chunk 0 must never be written to disk when disguised executable is detected.
  assert.equal(fake.writes.some((w) => w.position === 0), false);

  // When checkMagicBytes is explicitly disabled (false), the check is skipped completely.
  const runSkip = createRangeFetch(mzPayload);
  const fakeSkip = createFakeWriter(20);
  const res = await downloadSegments({
    url: DEFAULT_URL,
    totalBytes: 20,
    filename: 'invoice.pdf',
    checkMagicBytes: false,
    threads: 2,
    writer: fakeSkip.writer,
    chunkSize: 10,
    fetchImpl: runSkip.fetchImpl,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
  });
  assert.equal(res.downloadedBytes, 20);
  assert.deepEqual(fakeSkip.data, mzPayload);
});
