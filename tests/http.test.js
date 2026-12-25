/**
 * Unit tests for the pure HTTP/Range helpers in `extension/lib/http.js`.
 *
 * Contract: docs/CONTRACT.md rev 2 §4.1. Every assertion here is derived from
 * that section (or from the explicit export list it names). No sockets, no
 * browser APIs, no dependencies.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIN_THREADS,
  MAX_THREADS,
  DEFAULT_THREADS,
  MIN_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  validateHttpUrl,
  originPatternForUrl,
  normalizeThreads,
  chooseAutoThreads,
  chooseHostDirectThreads,
  parseContentRange,
  parseContentDisposition,
  sanitizeFilename,
  chooseChunkSize,
  makeSegments,
  buildRangeHeader,
  isRetryableStatus,
  isDangerousExtension,
  detectDisguisedExecutable,
} from '../extension/lib/http.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

test('constants match the contract', () => {
  assert.equal(MIN_THREADS, 1);
  assert.equal(MAX_THREADS, 16);
  assert.equal(DEFAULT_THREADS, 4);
  assert.equal(MIN_CHUNK_SIZE, 256 * KIB);
  assert.equal(MAX_CHUNK_SIZE, 8 * MIB);
});

/* -------------------------------------------------------------------------- */
/* validateHttpUrl / originPatternForUrl                                      */
/* -------------------------------------------------------------------------- */

test('validateHttpUrl returns a trimmed URL object for http(s) input', () => {
  const fromString = validateHttpUrl('  https://example.test:8443/path?q=1#frag  ');
  assert.ok(fromString instanceof URL, 'must return a URL object, not a string');
  assert.equal(fromString.protocol, 'https:');
  assert.equal(fromString.hostname, 'example.test');
  assert.equal(fromString.port, '8443');
  assert.equal(fromString.pathname, '/path');
  assert.equal(fromString.search, '?q=1');
  assert.equal(fromString.hash, '#frag');

  const http = validateHttpUrl('http://example.test');
  assert.ok(http instanceof URL);
  assert.equal(http.href, 'http://example.test/');

  // URL instances are accepted too (no double parsing surprises).
  const source = new URL('http://example.test/a/b');
  const fromUrl = validateHttpUrl(source);
  assert.ok(fromUrl instanceof URL);
  assert.equal(fromUrl.href, source.href);

  // Scheme and host are normalized by the URL parser.
  const upper = validateHttpUrl('HTTPS://EXAMPLE.TEST/Path');
  assert.ok(upper instanceof URL);
  assert.equal(upper.href, 'https://example.test/Path');
});

test('validateHttpUrl throws Error (never null/string/false) for invalid input', () => {
  const invalid = [
    'ftp://example.test/file',
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    'data:text/plain,hello',
    'blob:https://example.test/1234',
    'mailto:someone@example.test',
    'ws://example.test/socket',
    '//example.test/protocol-relative',
    'not a url',
    'example.test/file',
    '',
    '   ',
    'http://',
    'https://',
    'https://exa mple.test/file',
    null,
    undefined,
    42,
    {},
    ['https://example.test/'],
  ];
  for (const value of invalid) {
    assert.throws(
      () => validateHttpUrl(value),
      (error) => error instanceof Error && error.message.length > 0,
      `expected Error for ${JSON.stringify(value)}`,
    );
  }
});

test('originPatternForUrl builds protocol//host/* without port, null when invalid', () => {
  assert.equal(originPatternForUrl('https://example.test:8443/a/b?x=1'), 'https://example.test/*');
  assert.equal(originPatternForUrl('http://sub.example.test/file'), 'http://sub.example.test/*');
  assert.equal(
    originPatternForUrl(new URL('https://example.test:9000/x')),
    'https://example.test/*',
  );
  assert.equal(originPatternForUrl('  https://example.test/a  '), 'https://example.test/*');

  for (const value of [
    'ftp://example.test/file',
    'blob:https://example.test/1234',
    'data:text/plain,hello',
    'file:///C:/x',
    'not a url',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(originPatternForUrl(value), null, `expected null for ${JSON.stringify(value)}`);
  }
});

/* -------------------------------------------------------------------------- */
/* normalizeThreads                                                           */
/* -------------------------------------------------------------------------- */

test('normalizeThreads truncates and clamps finite values into 1..16', () => {
  assert.equal(normalizeThreads(1), 1);
  assert.equal(normalizeThreads(8), 8);
  assert.equal(normalizeThreads(16), 16);
  assert.equal(normalizeThreads(4), 4);
  assert.equal(normalizeThreads(17), 16);
  assert.equal(normalizeThreads(99), 16);
  assert.equal(normalizeThreads(1000), 16);
  assert.equal(normalizeThreads(0), 1);
  assert.equal(normalizeThreads(-5), 1);
  assert.equal(normalizeThreads(4.9), 4);
  assert.equal(normalizeThreads(1.9), 1);
  assert.equal(normalizeThreads(16.9), 16);
  assert.equal(normalizeThreads('4.9'), 4);
  assert.equal(normalizeThreads(' 3 '), 3);
  assert.equal(normalizeThreads('0'), 1);
  assert.equal(normalizeThreads('99'), 16);
});

test('chooseAutoThreads smoothly maps file sizes across every step 1..16', () => {
  const MIB = 1024 * 1024;
  const GIB = 1024 * MIB;

  // No Range support or unknown/non-positive size -> 1
  assert.equal(chooseAutoThreads(500 * MIB, false), 1);
  assert.equal(chooseAutoThreads(2 * GIB, false), 1);
  assert.equal(chooseAutoThreads(0, true), 1);
  assert.equal(chooseAutoThreads(-10, true), 1);
  assert.equal(chooseAutoThreads(NaN, true), 1);
  assert.equal(chooseAutoThreads(null, true), 1);

  // Under 10 MiB -> 1
  assert.equal(chooseAutoThreads(1, true), 1);
  assert.equal(chooseAutoThreads(10 * MIB - 1, true), 1);

  // 10 MiB .. < 1 GiB -> monotonic progression covering every integer 2..15
  assert.equal(chooseAutoThreads(10 * MIB, true), 2);
  const seen = new Set();
  let prev = 1;
  for (let i = 0; i <= 200; i += 1) {
    const size = Math.floor(10 * MIB * (1024 / 10) ** (i / 200));
    if (size >= GIB) break;
    const t = chooseAutoThreads(size, true);
    assert.ok(t >= prev, `expected monotonic increase at ${size}: got ${t} < ${prev}`);
    assert.ok(t >= 2 && t <= 15, `expected 2..15 for ${size}, got ${t}`);
    seen.add(t);
    prev = t;
  }
  for (let n = 2; n <= 15; n += 1) {
    assert.equal(seen.has(n), true, `expected chooseAutoThreads to reach step ${n}`);
  }

  // >= 1 GiB -> 16
  assert.equal(chooseAutoThreads(GIB, true), 16);
  assert.equal(chooseAutoThreads(5 * GIB, true), 16);
});

test('chooseHostDirectThreads ramps earlier and never goes below chooseAutoThreads', () => {
  const MIB = 1024 * 1024;
  const GIB = 1024 * MIB;

  // Non-Range / invalid / tiny -> 1, same floor as the browser curve.
  assert.equal(chooseHostDirectThreads(500 * MIB, false), 1);
  assert.equal(chooseHostDirectThreads(2 * GIB, false), 1);
  assert.equal(chooseHostDirectThreads(0, true), 1);
  assert.equal(chooseHostDirectThreads(NaN, true), 1);
  assert.equal(chooseHostDirectThreads(null, true), 1);
  assert.equal(chooseHostDirectThreads(1, true), 1);
  assert.equal(chooseHostDirectThreads(10 * MIB - 1, true), 1);

  // At the 10 MiB floor it starts at 2.
  assert.equal(chooseHostDirectThreads(10 * MIB, true), 2);

  // Reaches the 16-socket cap at 128 MiB, earlier than the 1 GiB browser curve.
  assert.equal(chooseHostDirectThreads(128 * MIB, true), 16);
  assert.equal(chooseHostDirectThreads(GIB, true), 16);
  assert.equal(chooseHostDirectThreads(5 * GIB, true), 16);

  // Monotonic non-decreasing across the whole auto range and always within 1..16.
  let prev = 1;
  for (let i = 0; i <= 200; i += 1) {
    const size = Math.floor(10 * MIB * (1024 / 10) ** (i / 200));
    const t = chooseHostDirectThreads(size, true);
    assert.ok(t >= 1 && t <= 16, `expected 1..16 for ${size}, got ${t}`);
    assert.ok(t >= prev, `expected monotonic increase at ${size}: got ${t} < ${prev}`);
    prev = t;
  }

  // The host owns its sockets and scales per-connection, so its auto count is never
  // lower than the browser fetch/OPFS curve (which stays pool-friendly).
  for (let i = 0; i <= 300; i += 1) {
    const size = Math.floor(1 * MIB * (5 * GIB / (1 * MIB)) ** (i / 300));
    assert.ok(
      chooseHostDirectThreads(size, true) >= chooseAutoThreads(size, true),
      `host threads should be >= auto threads at ${size}`,
    );
  }
});

test('normalizeThreads falls back to DEFAULT_THREADS for non-finite/unparseable values', () => {
  for (const value of [
    NaN,
    Infinity,
    -Infinity,
    undefined,
    null,
    '',
    '   ',
    'abc',
    '4x',
    {},
    [],
    true,
    false,
  ]) {
    assert.equal(
      normalizeThreads(value),
      DEFAULT_THREADS,
      `expected DEFAULT_THREADS for ${String(value)}`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* parseContentRange                                                          */
/* -------------------------------------------------------------------------- */

test('parseContentRange parses bytes ranges, including unknown total (*)', () => {
  assert.deepEqual(parseContentRange('bytes 0-0/1234'), { start: 0, end: 0, total: 1234 });
  assert.deepEqual(parseContentRange('bytes 5-10/11'), { start: 5, end: 10, total: 11 });
  assert.deepEqual(parseContentRange('bytes 100-199/1000'), { start: 100, end: 199, total: 1000 });
  assert.deepEqual(parseContentRange('bytes 0-0/*'), { start: 0, end: 0, total: null });
  assert.deepEqual(parseContentRange('  bytes 0-0/1234  '), { start: 0, end: 0, total: 1234 });
});

test('parseContentRange returns null for unsatisfied, impossible or malformed values', () => {
  const invalid = [
    'bytes */1234', // unsatisfied range (no start-end)
    'bytes */*',
    'bytes 0-0/0', // total must be > 0
    'bytes 0-10/10', // end >= total (10 >= 10)
    'bytes 5-5/5', // end >= total (5 >= 5)
    'bytes 10-5/100', // start > end
    'bytes 0-0', // missing total
    'bytes 0-0/', // missing total
    'items 0-0/10', // wrong unit
    'bytes 0-0/abc',
    'bytes 0-0/12x',
    'bytes -1-0/10',
    'bytes 0-0/1234 extra',
    'bytes 0-1-2/10',
    'bytes 0.5-1/10',
    '',
    'bytes',
    null,
    undefined,
    123,
  ];
  for (const value of invalid) {
    assert.equal(parseContentRange(value), null, `expected null for ${JSON.stringify(value)}`);
  }
  // Explicit sanity check of the boundary that is valid: end === total - 1.
  assert.deepEqual(parseContentRange('bytes 0-0/1'), { start: 0, end: 0, total: 1 });
});

/* -------------------------------------------------------------------------- */
/* parseContentDisposition                                                    */
/* -------------------------------------------------------------------------- */

test('parseContentDisposition reads plain and quoted filename parameters', () => {
  assert.equal(parseContentDisposition('attachment; filename="report.pdf"'), 'report.pdf');
  assert.equal(parseContentDisposition('inline; filename=report.pdf'), 'report.pdf');
  assert.equal(
    parseContentDisposition('attachment; filename="report final (1).pdf"'),
    'report final (1).pdf',
  );
  // A semicolon inside a quoted filename must not split the parameter.
  assert.equal(parseContentDisposition('attachment; filename="a;b.txt"'), 'a;b.txt');
  // The helper decodes but does not sanitize: traversal is the caller's job.
  assert.equal(
    parseContentDisposition('attachment; filename="../../etc/passwd"'),
    '../../etc/passwd',
  );
  assert.equal(parseContentDisposition('attachment; filename=plain.txt'), 'plain.txt');
});

test('parseContentDisposition prefers RFC 5987 filename* over filename', () => {
  assert.equal(
    parseContentDisposition(
      'attachment; filename="fallback.txt"; filename*=UTF-8\'\'%E2%82%AC%20rates.txt',
    ),
    '€ rates.txt',
  );
  // Language tag is ignored; only the encoded value is decoded.
  assert.equal(
    parseContentDisposition('attachment; filename*=UTF-8\'vi\'B%C3%A1o%20c%C3%A1o.pdf'),
    'Báo cáo.pdf',
  );
  // filename* wins regardless of parameter order.
  assert.equal(
    parseContentDisposition(
      'attachment; filename*=UTF-8\'\'%E2%9C%93.txt; filename="fallback.txt"',
    ),
    '✓.txt',
  );
  // ISO-8859-1 extended values are decoded with latin-1.
  assert.equal(
    parseContentDisposition('attachment; filename*=ISO-8859-1\'\'%E9t%E9.txt'),
    'été.txt',
  );
  // Path separators percent-encoded inside filename* stay raw for the sanitizer.
  assert.equal(
    parseContentDisposition('attachment; filename*=UTF-8\'\'..%2F..%2Fsecret.txt'),
    '../../secret.txt',
  );
});

test('parseContentDisposition returns null when no usable filename is present', () => {
  for (const value of [
    'attachment',
    'inline',
    'form-data; name="file"',
    'attachment; filename=""',
    'attachment; filename="   "',
    'attachment; filename*=UTF-8\'\'',
    '',
    '   ',
    null,
    undefined,
    123,
  ]) {
    assert.equal(
      parseContentDisposition(value),
      null,
      `expected null for ${JSON.stringify(value)}`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* sanitizeFilename                                                           */
/* -------------------------------------------------------------------------- */

test('sanitizeFilename keeps only the basename across / and \\ separators', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('..\\..\\Windows\\System32\\cmd.exe'), 'cmd.exe');
  assert.equal(sanitizeFilename('C:\\Users\\me\\Downloads\\photo.png'), 'photo.png');
  assert.equal(sanitizeFilename('/var/tmp/a/b/c.txt'), 'c.txt');
  assert.equal(sanitizeFilename('safe.txt'), 'safe.txt');
  assert.equal(sanitizeFilename('folder/'), 'folder');
  assert.equal(sanitizeFilename('folder\\'), 'folder');
});

test('sanitizeFilename strips control characters (C0/C1)', () => {
  assert.equal(sanitizeFilename('bad\u0000\u0007\u001f\u007f\u009fname.txt'), 'badname.txt');
  assert.equal(sanitizeFilename('a\nb\tc\r.txt'), 'abc.txt');
});

test('sanitizeFilename replaces forbidden characters with a single underscore each', () => {
  // < > : " | ? * are forbidden; no path separators in this sample so each
  // maps to exactly one '_'.
  assert.equal(sanitizeFilename('a<b>c:d"e|f?g*.txt'), 'a_b_c_d_e_f_g_.txt');
  assert.equal(sanitizeFilename('na<me>:"|?*.txt'), 'na_me______.txt');
  // Spaces are allowed in the middle and unicode is preserved.
  assert.equal(sanitizeFilename('Báo cáo € (final).pdf'), 'Báo cáo € (final).pdf');
  assert.equal(sanitizeFilename('日本語のファイル.txt'), '日本語のファイル.txt');
});

test('sanitizeFilename trims leading/trailing spaces and dots', () => {
  assert.equal(sanitizeFilename('  .hidden.  '), 'hidden');
  assert.equal(sanitizeFilename('name. '), 'name');
  assert.equal(sanitizeFilename('  report.txt  '), 'report.txt');
  assert.equal(sanitizeFilename('.env'), 'env');
  assert.equal(sanitizeFilename('...'), 'download.bin');
});

test('sanitizeFilename prefixes Windows reserved device names with _', () => {
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFilename('con.txt'), '_con.txt');
  assert.equal(sanitizeFilename('PRN'), '_PRN');
  assert.equal(sanitizeFilename('AUX.log'), '_AUX.log');
  assert.equal(sanitizeFilename('NUL'), '_NUL');
  assert.equal(sanitizeFilename('COM1'), '_COM1');
  assert.equal(sanitizeFilename('COM9.txt'), '_COM9.txt');
  assert.equal(sanitizeFilename('LPT1.tar.gz'), '_LPT1.tar.gz');
  assert.equal(sanitizeFilename('LPT9'), '_LPT9');
  // The check is on the part before the first dot, case-insensitively.
  assert.equal(sanitizeFilename('CON.foo.bar'), '_CON.foo.bar');
  assert.equal(sanitizeFilename('CONIN$'), '_CONIN$');
  assert.equal(sanitizeFilename('CONIN$.txt'), '_CONIN$.txt');
  assert.equal(sanitizeFilename('conout$.log'), '_conout$.log');
  assert.equal(sanitizeFilename('CONOUT$'), '_CONOUT$');
  // Similar-looking names are not reserved device names.
  assert.equal(sanitizeFilename('CONSOLE.txt'), 'CONSOLE.txt');
  assert.equal(sanitizeFilename('COM10.txt'), 'COM10.txt');
  assert.equal(sanitizeFilename('LPT0.txt'), 'LPT0.txt');
  assert.equal(sanitizeFilename('null.txt'), 'null.txt');
  assert.equal(sanitizeFilename('community.txt'), 'community.txt');
});

test('sanitizeFilename strips Unicode bidi/RLO and zero-width spoofing characters', () => {
  // RLO (U+202E) extension spoofing: "invoice_\u202Efdp.exe" -> "invoice_fdp.exe"
  assert.equal(sanitizeFilename('invoice_\u202Efdp.exe'), 'invoice_fdp.exe');
  // Zero-width space/joiners/marks (U+200B..U+200F)
  assert.equal(sanitizeFilename('re\u200Bpo\u200Crt\u200D\u200E\u200F.pdf'), 'report.pdf');
  // Bidi embedding/override/isolates (U+202A..U+202E, U+2066..U+2069)
  assert.equal(
    sanitizeFilename('\u202Aa\u202Bb\u202Cc\u202Dd\u2066e\u2067f\u2068g\u2069.zip'),
    'abcdefg.zip',
  );
  // String consisting solely of invisible bidi characters falls back safely.
  assert.equal(sanitizeFilename('\u200B\u202E\u2066'), 'download.bin');
});

test('isDangerousExtension flags executable/script extensions case-insensitively', () => {
  for (const name of [
    'setup.exe',
    'INSTALL.MSI',
    'run.bat',
    'script.cmd',
    'deploy.ps1',
    'macro.vbs',
    'loader.js',
    'screensaver.scr',
    'app.hta',
    'lib.dll',
    'patch.reg',
  ]) {
    assert.equal(isDangerousExtension(name), true, `expected dangerous: ${name}`);
  }
  for (const safe of ['report.pdf', 'photo.png', 'video.mp4', 'archive.zip', 'notes.txt', 'README']) {
    assert.equal(isDangerousExtension(safe), false, `expected safe: ${safe}`);
  }
});

test('detectDisguisedExecutable catches MZ header masquerading as common document/media/archive', () => {
  const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00]);
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF

  assert.equal(detectDisguisedExecutable('invoice.pdf', mz).disguised, true);
  assert.equal(detectDisguisedExecutable('avatar.PNG', mz).disguised, true);
  assert.equal(detectDisguisedExecutable('backup.zip', mz).disguised, true);
  assert.equal(detectDisguisedExecutable('clip.mp4', mz).disguised, true);
  assert.equal(detectDisguisedExecutable('doc.docx', mz).disguised, true);

  // Legitimate PDF or legitimate .exe must not be flagged as disguised.
  assert.equal(detectDisguisedExecutable('invoice.pdf', pdf).disguised, false);
  assert.equal(detectDisguisedExecutable('installer.exe', mz).disguised, false);
});

test('sanitizeFilename caps length at 180 and keeps a short extension', () => {
  const longTxt = sanitizeFilename(`${'a'.repeat(500)}.txt`);
  assert.equal(longTxt.length, 180);
  assert.equal(longTxt, `${'a'.repeat(176)}.txt`);
  assert.ok(longTxt.endsWith('.txt'));

  const noExt = sanitizeFilename('b'.repeat(181));
  assert.equal(noExt, 'b'.repeat(180));

  // Surrogate pairs are never split by truncation.
  const emoji = sanitizeFilename(`${'😀'.repeat(200)}.bin`);
  assert.equal(emoji, `${'😀'.repeat(88)}.bin`);
  assert.equal(emoji.length, 180);
});

test('sanitizeFilename falls back when nothing usable remains', () => {
  // Default fallback.
  for (const value of [
    '',
    '   ',
    '.',
    '..',
    '../..',
    '///',
    '...',
    null,
    undefined,
    '..\\..\\..',
  ]) {
    assert.equal(
      sanitizeFilename(value),
      'download.bin',
      `expected default fallback for ${JSON.stringify(value)}`,
    );
  }

  // Caller-provided fallback is used when usable...
  assert.equal(sanitizeFilename('..', 'custom-name.bin'), 'custom-name.bin');
  assert.equal(sanitizeFilename('', 'custom-name.bin'), 'custom-name.bin');
  // ...and is itself sanitized (basename, forbidden chars, etc.).
  assert.equal(sanitizeFilename('', '../evil/name.txt'), 'name.txt');
  assert.equal(sanitizeFilename('', 'a<b>.bin'), 'a_b_.bin');
  // ...while an unusable fallback degrades to the hard fallback.
  assert.equal(sanitizeFilename('', '..'), 'download.bin');
  assert.equal(sanitizeFilename('..', '///'), 'download.bin');
});

/* -------------------------------------------------------------------------- */
/* chooseChunkSize                                                            */
/* -------------------------------------------------------------------------- */

test('chooseChunkSize returns MIN_CHUNK_SIZE for non-finite or non-positive totals', () => {
  for (const total of [0, -1, -1000, NaN, Infinity, -Infinity, 'abc', undefined, null]) {
    assert.equal(
      chooseChunkSize(total, 4),
      MIN_CHUNK_SIZE,
      `expected MIN_CHUNK_SIZE for total=${String(total)}`,
    );
  }
});

test('chooseChunkSize rounds to 64 KiB and clamps to [MIN_CHUNK_SIZE, MAX_CHUNK_SIZE]', () => {
  // 10,000,000 / (4*4) = 625,000 -> ceil to 10 * 64 KiB = 655,360.
  const rounded = chooseChunkSize(10_000_000, 4);
  assert.equal(rounded, 655_360);
  assert.equal(rounded % (64 * KIB), 0);

  // 1,000,000 / 16 = 62,500 -> rounds to 65,536, then clamps up to MIN.
  assert.equal(chooseChunkSize(1_000_000, 4), MIN_CHUNK_SIZE);

  // 64 MiB / 16 = 4 MiB exactly (a multiple of 64 KiB).
  assert.equal(chooseChunkSize(64 * MIB, 4), 4 * MIB);

  // 1 GiB / 4 = 256 MiB -> clamps down to MAX.
  assert.equal(chooseChunkSize(GIB, 1), MAX_CHUNK_SIZE);

  // Exact MIN boundary and the first value above it.
  assert.equal(chooseChunkSize(16 * MIN_CHUNK_SIZE, 4), MIN_CHUNK_SIZE);
  assert.equal(chooseChunkSize(16 * MIN_CHUNK_SIZE + 1, 4), 320 * KIB);

  // Every returned chunk size for positive finite totals is a 64 KiB multiple
  // inside the allowed bounds.
  for (const total of [1, 123_456, 700_000, 5 * MIB, 100 * MIB, 2 * GIB]) {
    for (const threads of [1, 2, 3, 4, 8]) {
      const size = chooseChunkSize(total, threads);
      assert.ok(size >= MIN_CHUNK_SIZE && size <= MAX_CHUNK_SIZE, `bounds for ${total}/${threads}`);
      assert.equal(size % (64 * KIB), 0, `64 KiB multiple for ${total}/${threads}`);
    }
  }
});

test('chooseChunkSize normalizes threads before computing', () => {
  assert.equal(chooseChunkSize(64 * MIB, 99), chooseChunkSize(64 * MIB, 16));
  assert.equal(chooseChunkSize(64 * MIB, 99), 1 * MIB);
  assert.equal(chooseChunkSize(64 * MIB, 0), chooseChunkSize(64 * MIB, 1));
  assert.equal(chooseChunkSize(64 * MIB, 0), MAX_CHUNK_SIZE);
  assert.equal(chooseChunkSize(64 * MIB, 'abc'), chooseChunkSize(64 * MIB, 4));
  assert.equal(chooseChunkSize(64 * MIB, '16'), chooseChunkSize(64 * MIB, 16));
});

/* -------------------------------------------------------------------------- */
/* makeSegments                                                               */
/* -------------------------------------------------------------------------- */

test('makeSegments returns [] for zero/non-finite/non-positive inputs', () => {
  for (const [total, chunk] of [
    [0, 10],
    [0, 0],
    [-10, 5],
    [10, 0],
    [10, -1],
    [10, -100],
    [NaN, 5],
    [10, NaN],
    [Infinity, 5],
    [10, Infinity],
  ]) {
    assert.deepEqual(makeSegments(total, chunk), [], `expected [] for ${total}/${chunk}`);
  }
});

test('makeSegments splits into inclusive segments covering the file', () => {
  assert.deepEqual(makeSegments(10, 4), [
    { start: 0, end: 3 },
    { start: 4, end: 7 },
    { start: 8, end: 9 },
  ]);
  assert.deepEqual(makeSegments(5, 5), [{ start: 0, end: 4 }]);
  assert.deepEqual(makeSegments(10, 10), [{ start: 0, end: 9 }]);
  assert.deepEqual(makeSegments(10, 20), [{ start: 0, end: 9 }]);
  assert.deepEqual(makeSegments(1, 1), [{ start: 0, end: 0 }]);
  assert.deepEqual(makeSegments(9, 3), [
    { start: 0, end: 2 },
    { start: 3, end: 5 },
    { start: 6, end: 8 },
  ]);
});

test('makeSegments has no gaps/overlaps for an uneven split', () => {
  const total = 1000;
  const chunk = 7;
  const segments = makeSegments(total, chunk);
  assert.equal(segments.length, Math.ceil(total / chunk));
  let expectedStart = 0;
  for (const segment of segments) {
    assert.equal(segment.start, expectedStart, 'segments are contiguous');
    assert.ok(segment.end >= segment.start, 'end is inclusive and >= start');
    assert.ok(segment.end - segment.start + 1 <= chunk, 'segment length <= chunkSize');
    expectedStart = segment.end + 1;
  }
  assert.equal(expectedStart, total, 'segments cover every byte exactly once');
});

/* -------------------------------------------------------------------------- */
/* buildRangeHeader                                                           */
/* -------------------------------------------------------------------------- */

test('buildRangeHeader formats inclusive byte ranges', () => {
  assert.equal(buildRangeHeader(0, 0), 'bytes=0-0');
  assert.equal(buildRangeHeader(0, 1023), 'bytes=0-1023');
  assert.equal(buildRangeHeader(100, 199), 'bytes=100-199');
});

test('buildRangeHeader rejects invalid ranges with RangeError', () => {
  for (const [start, end] of [
    [-1, 10],
    [10, 9],
    [0, 1.5],
    [0.5, 2],
    [NaN, 1],
    [0, Infinity],
    [Infinity, Infinity],
  ]) {
    assert.throws(
      () => buildRangeHeader(start, end),
      RangeError,
      `expected RangeError for ${start}-${end}`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* isRetryableStatus                                                          */
/* -------------------------------------------------------------------------- */

test('isRetryableStatus is true only for the contract retry statuses', () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableStatus(status), true, `expected retryable: ${status}`);
    assert.equal(isRetryableStatus(String(status)), true, `expected retryable (string): ${status}`);
  }
  for (const status of [
    100,
    200,
    204,
    206,
    301,
    302,
    304,
    400,
    401,
    403,
    404,
    405,
    409,
    410,
    412,
    416,
    418,
    422,
    428,
    501,
    505,
    507,
    511,
    600,
    0,
    -1,
    '200',
    '404',
    'abc',
    null,
    undefined,
  ]) {
    assert.equal(
      isRetryableStatus(status),
      false,
      `expected non-retryable: ${String(status)}`,
    );
  }
});
