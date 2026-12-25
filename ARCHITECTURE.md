# Architecture — Segmented Downloader (Local)

Current version: **v0.4.0** (MV3 Offscreen Document · Multi-Download · Native Direct `writeAt` / OPFS · Pause/Resume · 4-Layer Local Security Pipeline).
Module & protocol contract: [CONTRACT.md](CONTRACT.md). Threat model & security controls: [SECURITY.md](SECURITY.md).

---

## 1. Component Overview

The extension is split into four cleanly isolated execution contexts:

| Component | Files | Primary Role | Allowed APIs |
|---|---|---|---|
| **UI (Action Popup / Tab)** | `extension/manager.html`, `manager.css`, `manager.js` | Renders form, per-file progress cards, security toggles, and capture filters; sends commands and renders `DOWNLOAD_PROGRESS` snapshots. **Never runs chunk `fetch()` loops.** | `chrome.runtime`, `chrome.permissions`, `chrome.runtime.sendNativeMessage` (`detectNativeHost`, `validateNativeDir`, `pickNativeFolder`, `hashNativeFile`), `localStorage` |
| **Service Worker (Router)** | `extension/service-worker.js` | Intercepts `http(s)` downloads via `downloads.onDeterminingFilename`, applies size/domain capture filters, manages `offscreen.html` lifecycle (`ensureOffscreenDocument()`), routes UI ↔ Offscreen messages, executes `chrome.downloads` for OPFS exports, and bridges `native-bridge` ports to `connectNative`. | `chrome.downloads`, `chrome.offscreen`, `chrome.action`, `chrome.windows`, `chrome.tabs`, `chrome.runtime` (incl. `connectNative`) |
| **Offscreen Document (Engine)** | `extension/offscreen.html`, `offscreen.js` | Runs the entire multi-threaded HTTP Range download engine in the background (`Map<downloadId, Task>`, max `MAX_CONCURRENT_FILES = 3`), Pause/Resume, Native Direct `writeAt` or OPFS writes, Magic Bytes verification, and post-download Defender scan triggers. | Web APIs (`fetch`, OPFS, `URL.createObjectURL`, `AbortController`, `localStorage`) + `chrome.runtime` messaging/ports |
| **Native Helper (Windows Local)** | `native-host/Program.cs` → `SegmentedDownloaderHost.exe` | Local C# .NET Framework helper speaking 4-byte length-prefixed JSON over stdin/stdout. It exposes (a) local file IPC — positional `saveWriteAt`, `.meta.json` persistence, `savePause`/`saveEnd`/`saveAbort`, Mark of the Web (`Zone.Identifier`), Windows Defender scan (`MpCmdRun.exe`), `SHA-256` hashing, `FolderBrowserDialog`; and (b) an optional host-side HTTP Range downloader (`downloadStart`/`downloadPause`/`downloadCancel` plus `downloadProgress`/`downloadComplete`/`downloadError` events) that opens up to 16 sockets only to the download URL/redirects supplied by the extension, writes per-worker buffered ranges, and reports progress. No remote code, no shell commands, no telemetry. | Local Windows filesystem, Win32 `CreateFileW` (ADS), `MpCmdRun.exe`, `SHA256`, outbound HTTP(S) Range GET to the supplied download host and its redirects only |

---

## 2. Data & Message Flow

```text
[Web Page] ──(click http/s download)──► chrome.downloads.onDeterminingFilename
                                                │
                                                ▼
                                     [service-worker.js]
                    • Skip non-http(s), byExtensionId === self,
                      fileSize < minCaptureSizeBytes, matching ignoredDomains/domainRules
                    • Own blob export matching pendingExportNames → suggest filename & return
                    • Otherwise: suggest(safeName) → cancel → removeFile → erase
                    • Store pendingCapture (RAM, TTL 60s) → chrome.action.openPopup()
                                                │
                                                ▼
                                   [manager.html / manager.js]
                    • take-pending-capture + GET_STATE (sync active/queued/finished list)
                    • Show risky-extension banner if warnRiskyExtensions = true
                    • Start / Pause / Resume / Cancel / Remove
                      ──► { target: 'service-worker', type, payload }
                                                │
                                                ▼
                                     [service-worker.js]
                    • ensureOffscreenDocument() (deduplicated via shared promise)
                    • Forward ──► { target: 'offscreen', type, payload }
                                                │
                                                ▼
                                        [offscreen.js]
                    • downloads = new Map() (key: downloadId UUID)
                    • pumpQueue() enforces MAX_CONCURRENT_FILES = 3 active tasks
                    │
                    ├─► Mode 'native' (nativeAvailable && destDir):
                    │     • Direct engine ON (default checkbox): host-side downloader
                    │       downloadStart(url, ranges, cookie/UA) → host HTTP Range workers,
                    │       per-worker FileStream + reused 2 MiB accumulator, 32 MiB steal
                    │       threshold, downloadProgress events; pause/cancel → downloadPause/Cancel.
                    │     • Direct engine OFF: extension fetch → native-bridge port
                    │       saveBegin(randomAccess) → saveWriteAt(offset, base64 ≤ 2 MiB)
                    │     → Pause: savePause/downloadPause (meta → .meta.json)
                    │     → Done: saveEnd/downloadComplete(applyMotw) → (scanWithDefender) SW_SCAN_FILE
                    │
                    ├─► Mode 'opfs' (fallback when destDir is empty or helper unavailable):
                    │     OPFS createOpfsWriter({ resumeTempName }) + localStorage meta
                    │     → Done: URL.createObjectURL → SW_START_BLOB_DOWNLOAD → dispose
                    │
                    └─► Broadcast (~350–400ms):
                          { target: 'ui', type: 'DOWNLOAD_PROGRESS', downloadId, task, downloads }
                                                │
                                                ▼
                                    [manager.js] (updates per-file cards)
```

---

## 3. Multi-Download Management & Queueing

- **Per-Task Isolation (`downloadId`):** Each download gets a unique `crypto.randomUUID()` key inside `offscreen.js`'s `downloads = new Map()` (insertion order = FIFO queue order).
- **Independent State:** Every task owns its own `AbortController`, writer (`NativeDirectWriter` or `OpfsWriter`), `completedSegments: Set<number>`, EMA `speedTracker`, `securityOptions`, thread mode (`Auto (1–16)` — `chooseAutoThreads()` for the browser fetch/OPFS/IPC engines and the more aggressive `chooseHostDirectThreads()` for the host-side direct engine — or manual `1–16`, with automatic step-down on HTTP `429`/`503` in the JS engine), and `status` (`queued | probing | downloading | paused | exporting | completed | cancelled | error`).
- **Concurrency Cap:** `MAX_CONCURRENT_FILES = 3`. Additional downloads enter `queued`; `pumpQueue()` automatically promotes the next queued task whenever an active task transitions to `completed`, `paused`, `cancelled`, or `error`.
- **Isolated Cancellation:** `CANCEL_DOWNLOAD` aborts only the targeted `downloadId` and cleans up its temporary files without affecting sibling downloads.

---

## 4. Direct `writeAt` & Pause/Resume

### 4.1 Native Direct `writeAt` (`mode: 'native'`)
- When a valid `destDir` and Native Helper are available, `offscreen.js` opens a `native-bridge` port to `service-worker.js` (which connects to `SegmentedDownloaderHost.exe`).
- `saveBegin` creates `.sd-part-<guid>.tmp` with `FileOptions.RandomAccess`.
- In IPC direct-writer mode, completed HTTP Range chunks are sliced to ≤ 2 MiB (`NATIVE_CHUNK_BYTES = 2 * 1024 * 1024`, ~2.67 MiB base64 per message) and written at their exact byte offset via `saveWriteAt(offset, base64)` with strict bounds checking (`offset + len <= totalBytes`). In host-side direct-engine mode, `SegmentedDownloaderHost.exe` performs the Range GETs itself, accumulates each worker's bytes in a reused 2 MiB buffer, and writes contiguous ranges through that worker's own `FileStream`; an idle worker steals half of the largest remaining range only when at least 32 MiB remains (`TryStealRange`), defaulting to 8 connections.
- **Pause (`PAUSE_DOWNLOAD`):** Aborts active `fetch()` calls, invokes `savePause` to flush and close the `FileStream` while preserving `.sd-part-*.tmp`, and writes progress metadata (`id`, `url`, `filename`, `destDir`, `totalSize`, `chunkSize`, `etag`, `lastModified`, `completedSegments`, `mode`, `tempName`) to `.sd-part-*.tmp.meta.json`.
- **Resume (`RESUME_DOWNLOAD`):** Re-probes the URL and validates via `verifyResumeProbe()` (`supportsRanges`, `totalBytes`, `etag`, `lastModified`). On match, reopens the temp file with `saveBegin({ resumeTempName })` (`FileMode.Open`) and passes `completedSegments` into `downloadSegments()` to skip already-downloaded chunks.
- **Complete / Cancel:** `saveEnd` flushes/closes the stream, moves the temp file to a unique destination path (` (1)`, ` (2)`…), writes `Zone.Identifier` if `applyMotw` is enabled, and deletes `.meta.json`. `saveAbort` deletes both `.tmp` and `.meta.json`.

### 4.2 OPFS Fallback (`mode: 'opfs'`)
- Used when no destination folder is configured or the Native Helper is not installed.
- Writes temporary data to `segmented-downloader-tmp/part-*.tmp` inside extension OPFS.
- Pause closes the stream (preserving the OPFS file) and saves metadata in `localStorage`; Resume reopens with `createWritable({ keepExistingData: true })`.
- On completion, `offscreen.js` creates a `blob:` URL (`reasons: ['BLOBS']`), asks the service worker to register the filename (`registerExportFilename`) and invoke `chrome.downloads.download`, waits for `complete`, then revokes the blob URL and disposes the OPFS file.

---

## 5. Smart Capture Filtering

`service-worker.js` maintains in-memory `captureSettings` synchronized from `manager.js` (`localStorage`) via `UPDATE_CAPTURE_SETTINGS`:
- `minCaptureSizeBytes`: Global minimum file size threshold (default `0`). If `0 < item.fileSize < minCaptureSizeBytes`, the download is skipped.
- `domainRules`: Array of `{ domain, maxBytes }` (displayed in UI as `github.com(1MB)` or `docs.google.com(Tất cả)`). Matches exact hostnames and subdomains (longest/most-specific domain wins):
  - `maxBytes === 0`: Always ignore this domain.
  - `maxBytes > 0`: Skip files with `0 < fileSize < maxBytes` on this domain; larger files are still captured.
- `ignoredDomains`: Maintained for backward compatibility with plain string domain lists.
