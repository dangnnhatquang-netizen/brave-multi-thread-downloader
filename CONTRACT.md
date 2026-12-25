# Technical Contract — Segmented Downloader (Local, MV3)

Contract version: **v0.4.0** (2026-12-24).
Defines module exports, internal message schemas, Native Host JSON protocol, and UI DOM invariants enforced by the automated test suite (`127/127 pass` on Node 24; the real-exe `tests/native-host.test.js` file is 8/8 on the built host).

---

## 1. Manifest (`extension/manifest.json`)

- `manifest_version`: `3`
- `minimum_chrome_version`: `"110"`
- `permissions`: `["downloads", "nativeMessaging", "offscreen", "cookies"]` (no `storage`, `tabs`, `webRequest`, or `scripting`). `cookies` is used only for the optional `chrome.cookies.getAll({ url })` lookup (`SW_GET_COOKIES`) when the user enables **Send cookies**, forwarding the download session cookie to the fetch/host direct engine.
- `host_permissions`: `["<all_urls>"]`
- `key`: Fixed public key pinning the Extension ID for Native Host `allowed_origins`.
- `background`: `{ "service_worker": "service-worker.js", "type": "module" }`
- `action.default_popup`: `"manager.html"`

---

## 2. Pure & Adapter Modules (`extension/lib/`)

### 2.1 `extension/lib/http.js` (zero browser/Node dependencies)
Required exports:
- Constants: `MIN_THREADS` (`1`), `MAX_THREADS` (`16`), `DEFAULT_THREADS` (`4`), `MIN_CHUNK_SIZE` (`256 KiB`), `MAX_CHUNK_SIZE` (`8 MiB`), `DANGEROUS_EXTENSIONS`, `NON_EXECUTABLE_EXTENSIONS`.
- URL & HTTP Range helpers: `validateHttpUrl(value)`, `originPatternForUrl(value)`, `normalizeThreads(value)`, `chooseAutoThreads(totalBytes, supportsRanges)`, `chooseHostDirectThreads(totalBytes, supportsRanges)`, `chooseChunkSize(totalBytes, threads)`, `makeSegments(totalBytes, chunkSize)`, `buildRangeHeader(start, end)`, `isRetryableStatus(status)`, `parseContentRange(value)`, `parseContentDisposition(value)`.
- Filename sanitization & local safety:
  - `sanitizeFilename(value, fallback = 'download.bin')`: basename across `/` and `\`, strips C0/C1 control chars and Unicode invisible/bidi spoofing chars (`[\u200B-\u200F\u202A-\u202E\u2066-\u2069]`), replaces `<>:"/\|?*` with `_`, trims leading/trailing spaces and dots, prefixes `_` for Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`), caps length at 180 UTF-16 code units while preserving short extensions.
  - `getFileExtension(filename)`: lowercase extension including dot (e.g., `'.exe'`).
  - `isDangerousExtension(filename)`: `true` for `.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.scr`, `.hta`, `.dll`, `.reg`.
  - `detectDisguisedExecutable(filename, headBytes)`: returns `{ disguised, extension, reason }` — `disguised: true` when extension is in `NON_EXECUTABLE_EXTENSIONS` (`.pdf`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.mp4`, `.mkv`, `.zip`, `.rar`, `.txt`, `.docx`) and the first 2 bytes are `0x4D 0x5A` (`MZ`).

### 2.2 `extension/lib/download.js`
- `probeDownload(url, { fetchImpl, credentials, signal, fallbackName })` → `{ url, finalUrl, filename, totalBytes, supportsRanges, contentType, etag, lastModified, ifRange }`.
- `downloadSegments(options)`:
  - Options: `{ url, totalBytes, filename = '', checkMagicBytes = true, threads = 4, writer, credentials = 'include', ifRange = null, signal, fetchImpl, chunkSize = null, maxRetries = 3, retryBaseDelayMs = 500, retryMaxDelayMs = 8000, completedSegments = null, onSegmentComplete = null, onProgress = null }`.
  - `completedSegments`: skips already-completed segment indices and pre-accumulates their bytes/counts into initial progress.
  - Adaptive throttling: automatically halves active worker concurrency (down to `1`) when the server responds with HTTP `429` or `503`.
  - When `checkMagicBytes !== false && segment.start === 0 && filename`: runs `detectDisguisedExecutable(filename, bodyBytes)` **before** calling `writer.writeAt`; throws a fatal non-retryable error if disguised.

### 2.3 `extension/lib/file-writer.js`
- `isOpfsSupported()`, `createDownloadId()` (`crypto.randomUUID()`).
- `createOpfsWriter({ resumeTempName = '' })` → `{ tempName, writeAt(pos, bytes), close(), pause(), abort(), getFile(), dispose() }`.
- `deleteOpfsTempFile(tempName)`, `cleanupStaleTempFiles({ maxAgeMs })`.

### 2.4 `extension/lib/native.js`
- Constants: `NATIVE_HOST_NAME = 'com.segmenteddownloader.host'`, `NATIVE_CHUNK_BYTES = 2 * 1024 * 1024` (2 MiB raw; ~2.67 MiB base64 per IPC message).
- One-shot (`sendNativeMessage`): `detectNativeHost()`, `validateNativeDir(destDir)`, `pickNativeFolder(initial)`, `abortPausedNativeTemp(destDir, tempName)`, `scanNativeFile(filePath)`, `hashNativeFile(filePath)`.
- Persistent port (`connectNative` / `portConnector`):
  - `saveFileToNative(file, filename, destDir, options)` (backward-compatible).
  - `moveFileToNative(sourcePath, destDir, options)`.
  - `createNativeDirectWriter({ destDir, filename, totalBytes, resumeTempName, signal, chunkBytes, portConnector })` → `{ transferId, tempName, destDir, filename, writeAt(pos, bytes), saveMeta(meta), close({ applyMotw }), pause(meta), abort() }` (extension-fetch → `saveWriteAt` IPC mode).
  - `startNativeDirectDownload({ downloadId, url, destDir, filename, totalBytes, threads, ifRange, cookie, userAgent, checkMagicBytes, applyMotw, resumeTempName, ranges, onProgress, portConnector })` → `{ downloadId, tempName, destDir, filename, done, pause(meta), cancel() }` for the host-side `downloadStart` HTTP Range engine and its `downloadProgress`/`downloadComplete`/`downloadError` event stream.

---

## 3. Internal Extension Message Protocol

All internal messages include an explicit `target` field to prevent listener collisions:

| Direction | `target` | `type` | Payload / Response |
|---|---|---|---|
| UI → SW | `'service-worker'` | `GET_STATE` | → `{ ok, downloads: TaskSnapshot[], maxConcurrentFiles }` |
| UI → SW | `'service-worker'` | `PROBE_LINK` | `{ url, useCookies, nameHint }` → `{ ok, url, filename, probe }` |
| UI → SW | `'service-worker'` | `START_DOWNLOAD` | `{ downloadId, url, filename, nameHint, threads, useCookies, destDir, nativeAvailable, securityOptions, probe }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `PAUSE_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `RESUME_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `CANCEL_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `REMOVE_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, downloads }` |
| UI → SW | `'service-worker'` | `UPDATE_CAPTURE_SETTINGS` | `{ minCaptureSizeBytes, ignoredDomains, domainRules }` → `{ ok, settings }` |
| SW → Offscreen | `'offscreen'` | Forwards commands above after `ensureOffscreenDocument()` | Returns Offscreen response to UI |
| Offscreen → UI | `'ui'` | `DOWNLOAD_PROGRESS` | `{ downloadId, task, downloads }` |
| Offscreen → SW | `'service-worker'` | `SW_START_BLOB_DOWNLOAD`, `SW_CHECK_BROWSER_DOWNLOAD`, `SW_CANCEL_BROWSER_DOWNLOAD`, `SW_NATIVE_ABORT_PAUSED`, `SW_SCAN_FILE`, `SW_GET_COOKIES` | Executes SW-only APIs (`chrome.downloads`, `chrome.cookies`, native/Defender bridge) |
| Offscreen ↔ SW | Port `'native-bridge'` | Bidirectional JSON pipe to `connectNative(NATIVE_HOST_NAME)` | Tears down both sides on disconnect |
| UI → SW (legacy) | *(omitted)* | `take-pending-capture`, `register-export-filename` | Backward-compatible |

### `securityOptions` Schema
```js
{
  warnRiskyExtensions: true, // default ON
  checkMagicBytes: true,     // default ON
  applyMotw: true,           // default ON
  scanWithDefender: false,   // default OFF
}
```

---

## 4. Native Host Protocol (`native-host/Program.cs`, v0.4.0)

Chrome Native Messaging framing: 4-byte little-endian length prefix + UTF-8 JSON body. Every request carries an integer `id`; responses return `{ id, ok: true|false, ... }`.

| `type` | Inputs | `ok: true` Response |
|---|---|---|
| `ping` | — | `{ hostVersion, platform: "win32", supportsNativeDownload, defaultDownloadsDir }` |
| `validateDir` | `destDir` | `{ destDir, destDirExists }` |
| `pickFolder` | `initial?` | `{ cancelled, destDir? }` |
| `saveBegin` | `destDir`, `filename`, `totalBytes`, `randomAccess?`, `resumeTempName?` | `{ transferId, destDir, filename, tempName }` |
| `saveChunk` | `transferId`, `data` (base64) | `{ receivedBytes }` *(legacy sequential mode)* |
| `saveWriteAt` | `transferId`, `offset`, `data` (base64), `meta?` | `{ offset, writtenBytes, fileLength }` |
| `saveMeta` | `transferId` or `{ destDir, tempName }`, `meta` | `{ metaPath }` |
| `savePause` | `transferId`, `meta?` | `{ paused: true, tempName, metaPath }` |
| `saveEnd` | `transferId`, `applyMotw?` (default `true`) | `{ path, filename, bytes, motwApplied }` |
| `saveAbort` | `transferId` or `{ destDir, tempName }` | `{}` *(deletes both `.tmp` and `.meta.json`)* |
| `moveFile` | `sourcePath`, `destDir`, `filename?` | `{ path, filename, bytes }` |
| `scanFile` | `path` | `{ status: "clean"\|"threat"\|"unavailable"\|"error", exitCode, message }` |
| `hashFile` | `path` | `{ sha256, bytes }` |
| `downloadStart` | `downloadId`, `url`, `destDir`, `filename`, `totalBytes`, `threads?`, `cookie?`, `userAgent?`, `ifRange?`, `resumeTempName?`, `ranges?`, `checkMagicBytes?`, `applyMotw?` | `{ downloadId, destDir, filename, tempName, threads }`; then async events `downloadProgress` (`downloadedBytes`,`totalBytes`), `downloadComplete` (`path`,`filename`,`bytes`,`motwApplied`), `downloadError` (`error`) |
| `downloadPause` | `downloadId`, `meta?` | `{ paused, tempName, downloadedBytes, remainingRanges }` |
| `downloadCancel` | `downloadId` | `{ cancelled: true }` (deletes temp/meta) |

---

## 5. UI Contract (`extension/manager.html` / `manager.js`)

- All dynamic text MUST use `textContent` (`innerHTML` is forbidden).
- Key DOM IDs: `#url`, `#danger-warning`, `#dest-dir`, `#pick-folder-button`, `#native-status`, `#native-direct-engine`, `#native-direct-hint`, `#dest-error`, `#threads`, `#send-cookies`, `#start-button`, `#check-button`, `#status`, `#error`, `#notice`, `#file-info`, `#downloads-list`, `#security-settings` (`#opt-warn-risky`, `#opt-check-magic`, `#opt-apply-motw`, `#opt-scan-defender`), `#capture-settings` (`#min-capture-size`, `#ignored-domains`, `#domain-rule-size`, `#add-domain-rule-button`, `#domain-rules-list`).
- `localStorage` stores UI configuration (`destDir`, `minCaptureSizeBytes`, `domainRules`, `securityOptions`, temporary OPFS pause metadata) plus a capped, user-clearable local `downloadHistory` (`name`, `bytes`, `startedAt`, `endedAt`, `savedPath`; no download URL and no cookies).
