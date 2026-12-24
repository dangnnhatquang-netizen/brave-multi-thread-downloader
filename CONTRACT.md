# Hợp đồng kỹ thuật — Segmented Downloader (Local, MV3)

Phiên bản hợp đồng: **v0.4.0** (2026-12-24).
Tài liệu này quy định giao diện module, định dạng message, giao thức Native Messaging và ràng buộc UI để đảm bảo tính ổn định cho toàn bộ bộ unit test (`123/123 pass`).

---

## 1. Manifest (`extension/manifest.json`)

- `manifest_version`: `3`
- `minimum_chrome_version`: `"110"`
- `permissions`: `["downloads", "nativeMessaging", "offscreen"]` (không thêm `storage`, `tabs`, `cookies`, `webRequest`, `scripting`).
- `host_permissions`: `["<all_urls>"]`
- `key`: public key cố định Extension ID để `allowed_origins` của Native Host ổn định.
- `background`: `{ "service_worker": "service-worker.js", "type": "module" }`
- `action.default_popup`: `"manager.html"`

---

## 2. Hợp đồng các module JS thuần (`extension/lib/`)

### 2.1 `extension/lib/http.js` (không phụ thuộc trình duyệt hay Node)
Exports bắt buộc:
- Hằng số: `MIN_THREADS` (`1`), `MAX_THREADS` (`8`), `DEFAULT_THREADS` (`4`), `MIN_CHUNK_SIZE` (`256 KiB`), `MAX_CHUNK_SIZE` (`8 MiB`), `DANGEROUS_EXTENSIONS`, `NON_EXECUTABLE_EXTENSIONS`.
- URL & Range: `validateHttpUrl(value)`, `originPatternForUrl(value)`, `normalizeThreads(value)`, `chooseChunkSize(totalBytes, threads)`, `makeSegments(totalBytes, chunkSize)`, `buildRangeHeader(start, end)`, `isRetryableStatus(status)`, `parseContentRange(value)`, `parseContentDisposition(value)`.
- Tên file & an toàn cục bộ:
  - `sanitizeFilename(value, fallback = 'download.bin')`: lấy basename qua `/` và `\`, bỏ C0/C1 + ký tự ẩn/đảo chiều Unicode (`[\u200B-\u200F\u202A-\u202E\u2066-\u2069]`), thay `<>:"/\|?*` bằng `_`, trim khoảng trắng/dấu chấm đầu cuối, thêm tiền tố `_` cho tên thiết bị Windows (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`), giới hạn 180 code unit giữ phần mở rộng ngắn.
  - `getFileExtension(filename)`: phần mở rộng viết thường gồm dấu chấm (vd `'.exe'`).
  - `isDangerousExtension(filename)`: `true` với `.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.scr`, `.hta`, `.dll`, `.reg`.
  - `detectDisguisedExecutable(filename, headBytes)`: trả `{ disguised, extension, reason }` — `disguised: true` khi đuôi thuộc `NON_EXECUTABLE_EXTENSIONS` (`.pdf`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.mp4`, `.mkv`, `.zip`, `.rar`, `.txt`, `.docx`) và 2 byte đầu là `0x4D 0x5A` (`MZ`).

### 2.2 `extension/lib/download.js`
- `probeDownload(url, { fetchImpl, credentials, signal, fallbackName })` → `{ url, finalUrl, filename, totalBytes, supportsRanges, contentType, etag, lastModified, ifRange }`.
- `downloadSegments(options)`:
  - Tham số: `{ url, totalBytes, filename = '', checkMagicBytes = true, threads = 4, writer, credentials = 'include', ifRange = null, signal, fetchImpl, chunkSize = null, maxRetries = 3, retryBaseDelayMs = 500, retryMaxDelayMs = 8000, completedSegments = null, onSegmentComplete = null, onProgress = null }`.
  - `completedSegments`: bỏ qua các chỉ số đoạn đã hoàn thành, cộng sẵn byte/chunk vào tiến độ ban đầu.
  - Nếu `checkMagicBytes !== false && segment.start === 0 && filename`: gọi `detectDisguisedExecutable(filename, bodyBytes)` **trước** khi ghi xuống writer; nếu `disguised === true` thì ném lỗi dứt điểm (không retry, không ghi).

### 2.3 `extension/lib/file-writer.js`
- `isOpfsSupported()`, `createDownloadId()` (`crypto.randomUUID()`).
- `createOpfsWriter({ resumeTempName = '' })` → `{ tempName, writeAt(pos, bytes), close(), pause(), abort(), getFile(), dispose() }`.
- `deleteOpfsTempFile(tempName)`, `cleanupStaleTempFiles({ maxAgeMs })`.

### 2.4 `extension/lib/native.js`
- Hằng số: `NATIVE_HOST_NAME = 'com.segmenteddownloader.host'`, `NATIVE_CHUNK_BYTES = 1048576` (1 MiB).
- Một lần (`sendNativeMessage`): `detectNativeHost()`, `validateNativeDir(destDir)`, `pickNativeFolder(initial)`, `abortPausedNativeTemp(destDir, tempName)`, `scanNativeFile(filePath)`, `hashNativeFile(filePath)`.
- Port bền (`connectNative` / `portConnector`):
  - `saveFileToNative(file, filename, destDir, options)` (tương thích ngược).
  - `moveFileToNative(sourcePath, destDir, options)`.
  - `createNativeDirectWriter({ destDir, filename, totalBytes, resumeTempName, signal, chunkBytes, portConnector })` → `{ transferId, tempName, destDir, filename, writeAt(pos, bytes), saveMeta(meta), close({ applyMotw }), pause(meta), abort() }`.

---

## 3. Giao thức Message nội bộ Extension

Mọi message nội bộ dùng trường `target` để tránh xung đột `sendResponse`:

| Hướng | `target` | `type` | Payload / Phản hồi chính |
|---|---|---|---|
| UI → SW | `'service-worker'` | `GET_STATE` | → `{ ok, downloads: TaskSnapshot[], maxConcurrentFiles }` |
| UI → SW | `'service-worker'` | `PROBE_LINK` | `{ url, useCookies, nameHint }` → `{ ok, url, filename, probe }` |
| UI → SW | `'service-worker'` | `START_DOWNLOAD` | `{ downloadId, url, filename, nameHint, threads, useCookies, destDir, nativeAvailable, securityOptions, probe }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `PAUSE_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `RESUME_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `CANCEL_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, task, downloads }` |
| UI → SW | `'service-worker'` | `REMOVE_DOWNLOAD` | `{ downloadId }` → `{ ok, downloadId, downloads }` |
| UI → SW | `'service-worker'` | `UPDATE_CAPTURE_SETTINGS` | `{ minCaptureSizeBytes, ignoredDomains, domainRules }` → `{ ok, settings }` |
| SW → Offscreen | `'offscreen'` | Chuyển tiếp các lệnh trên sau `ensureOffscreenDocument()` | Trả kết quả về UI |
| Offscreen → UI | `'ui'` | `DOWNLOAD_PROGRESS` | `{ downloadId, task, downloads }` |
| Offscreen → SW | `'service-worker'` | `SW_START_BLOB_DOWNLOAD`, `SW_CHECK_BROWSER_DOWNLOAD`, `SW_CANCEL_BROWSER_DOWNLOAD`, `SW_NATIVE_ABORT_PAUSED`, `SW_SCAN_FILE` | Thực thi API chỉ có trên SW |
| Offscreen ↔ SW | Port `'native-bridge'` | Chuyển tiếp JSON hai chiều tới `connectNative(NATIVE_HOST_NAME)` | Tự đóng cả 2 chiều khi disconnect |
| UI → SW (legacy) | *(không target)* | `take-pending-capture`, `register-export-filename` | Giữ tương thích ngược |

### Cấu trúc `securityOptions`
```js
{
  warnRiskyExtensions: true, // mặc định Bật
  checkMagicBytes: true,     // mặc định Bật
  applyMotw: true,           // mặc định Bật
  scanWithDefender: false,   // mặc định Tắt
}
```

---

## 4. Giao thức Native Host (`native-host/Program.cs`, v0.4.0)

Framing chuẩn Chrome Native Messaging: 4-byte little-endian length + UTF-8 JSON. Mỗi request có `id` số nguyên, host trả `{ id, ok: true|false, ... }`.

| `type` | Tham số chính | Kết quả `ok: true` |
|---|---|---|
| `ping` | — | `{ hostVersion, platform: "win32" }` |
| `validateDir` | `destDir` | `{ destDir, destDirExists }` |
| `pickFolder` | `initial?` | `{ cancelled, destDir? }` |
| `saveBegin` | `destDir`, `filename`, `totalBytes`, `randomAccess?`, `resumeTempName?` | `{ transferId, destDir, filename, tempName }` |
| `saveChunk` | `transferId`, `data` (base64) | `{ receivedBytes }` *(tương thích ngược tuần tự)* |
| `saveWriteAt` | `transferId`, `offset`, `data` (base64), `meta?` | `{ offset, writtenBytes, fileLength }` |
| `saveMeta` | `transferId` hoặc `{ destDir, tempName }`, `meta` | `{ metaPath }` |
| `savePause` | `transferId`, `meta?` | `{ paused: true, tempName, metaPath }` |
| `saveEnd` | `transferId`, `applyMotw?` (mặc định `true`) | `{ path, filename, bytes, motwApplied }` |
| `saveAbort` | `transferId` hoặc `{ destDir, tempName }` | `{}` *(xóa cả `.tmp` lẫn `.meta.json`)* |
| `moveFile` | `sourcePath`, `destDir`, `filename?` | `{ path, filename, bytes }` |
| `scanFile` | `path` | `{ status: "clean"\|"threat"\|"unavailable"\|"error", exitCode, message }` |
| `hashFile` | `path` | `{ sha256, bytes }` |

---

## 5. Hợp đồng UI (`extension/manager.html` / `manager.js`)

- Toàn bộ dữ liệu động đi qua `textContent` (cấm `innerHTML`).
- Các ID chính: `#url`, `#danger-warning`, `#dest-dir`, `#pick-folder-button`, `#native-status`, `#dest-error`, `#threads`, `#send-cookies`, `#start-button`, `#check-button`, `#status`, `#error`, `#notice`, `#file-info`, `#downloads-list`, `#security-settings` (`#opt-warn-risky`, `#opt-check-magic`, `#opt-apply-motw`, `#opt-scan-defender`), `#capture-settings` (`#min-capture-size`, `#ignored-domains`, `#domain-rule-size`, `#add-domain-rule-button`, `#domain-rules-list`).
- `localStorage` chỉ lưu cấu hình giao diện cục bộ (`destDir`, `minCaptureSizeBytes`, `domainRules`, `securityOptions`, và metadata OPFS tạm khi Pause) — không lưu lịch sử URL tải về.
