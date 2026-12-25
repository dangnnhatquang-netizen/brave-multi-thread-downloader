# Review — Segmented Downloader (Local)

Updated: **2026-12-25** · Version: **v0.4.0** (MV3 Offscreen Document · Multi-Download · Native Direct `writeAt` / host-side HTTP Range engine / OPFS · Pause/Resume · 4-Layer Local Security Pipeline).

---

## 1. Automated Verification Summary

- **Syntax checks (`node --check`):** All JavaScript modules under `extension/` and `extension/lib/` pass cleanly.
- **Native Helper build (`native-host\build.ps1`):** Compiles cleanly to `SegmentedDownloaderHost.exe` (47,616 bytes in the verified build, .NET Framework `csc.exe`, 0 errors).
- **Automated suite (`node --test "tests/*.test.js"` on Node 24):** **127/127 pass (0 fail, 0 skipped)** in ~5.6 seconds; the real-exe `tests/native-host.test.js` file is **8/8 pass** (~4.4 s), including host-side `downloadStart` multi-socket Range + SHA-256 + MZ guard.

### Test Coverage Breakdown

| Test File | Verified Scope | Status |
|---|---|---|
| `tests/http.test.js` | URL validation, `normalizeThreads` (`1..16`), `chooseAutoThreads` (monotonic across every step `1..16`), `chooseChunkSize`, `makeSegments`, `parseContentRange`, `parseContentDisposition` (RFC 5987), `sanitizeFilename` (traversal, C0/C1, RLO `U+202E`, zero-width, `CONIN$`/`CONOUT$`), `isDangerousExtension`, `detectDisguisedExecutable` (`MZ` disguised as `.pdf`/`.png`/`.zip`/`.mp4`/`.docx`). | Pass |
| `tests/download.test.js` | `probeDownload`, `downloadSegments` (out-of-order assembly, concurrency cap up to `MAX_THREADS=16`, retry/backoff, `429`/`503` step-down, non-retryable 200/4xx/compressed/mismatch, abort-aware sleep), Pause/Resume (`completedSegments` + `onSegmentComplete`), blocking `MZ` Magic Bytes at offset `0` + skipping when `checkMagicBytes: false`. | Pass |
| `tests/fixture.test.js` | Localhost fixture server (`range-server.mjs`: `/file`, `/no-range`, `/blob`, `/sha256`, `If-Range`, per-connection throttle, clean shutdown). | Pass |
| `tests/native.test.js` | JS Native Messaging adapter (`detectNativeHost`, `validateNativeDir`, `saveFileToNative`, base64 round-trip, abort/disconnect). | Pass |
| `tests/native-host.test.js` | Real Windows `SegmentedDownloaderHost.exe` process: `ping`, `validateDir` (UNC/relative rejection), sequential `saveChunk` + uniquify `(1)`, overflow/underflow/abort/disconnect cleanup, `moveFile`, **`saveWriteAt` out-of-order + `savePause`/resume + SHA-256 + `.meta.json` cleanup**, **`Zone.Identifier` MOTW on NTFS + `applyMotw: false`**, **`hashFile` SHA-256**, and UNC/missing-file rejection on `hashFile`/`scanFile`; **host-side `downloadStart` multi-socket HTTP Range downloader** with `downloadPause`/`downloadCancel`, progress/complete/error events, per-worker buffered `FileStream` writer and 32 MiB range stealing. | Pass |
| `tests/service-worker.test.js` | Auto-capture (`suggest` sync before `cancel`→`removeFile`→`erase`), loop guards (`byExtensionId`, non-http), `action.openPopup` + window/tab fallback, `take-pending-capture` (one-shot/TTL/sender), `register-export-filename`, `ensureOffscreenDocument` (deduplication + `hasDocument` fallback), `GET_STATE`/`START_DOWNLOAD` routing, `minCaptureSizeBytes` + `ignoredDomains` + `domainRules` (`github.com(1MB)`), `verifyResumeProbe`. | Pass |

---

## 2. Key Improvements Over v0.2.0 & Manual Verification Checklist

### Resolved Gaps
- Moved the entire download engine out of the popup into `offscreen.html`/`offscreen.js` (eliminating download stalls on popup close or tab switch).
- Eliminated the OPFS double-write penalty when using the Native Helper via direct positional `saveWriteAt`.
- Added parallel multi-file downloads (`MAX_CONCURRENT_FILES = 3` + FIFO queue), Pause/Resume with `ETag`/`Last-Modified`/`totalBytes` verification, per-domain size capture rules (`github.com(1MB)`), and a toggleable 4-layer local security pipeline.
- Added an optional host-side HTTP Range engine (`downloadStart`/`downloadPause`/`downloadCancel` + events) so the C# helper can pull multi-connection downloads directly to disk; network workers use per-worker `FileStream` writers with reused 2 MiB buffers and a 32 MiB range-steal threshold (default 8 connections), avoiding the single shared-writer queue bottleneck.

### Manual Brave Smoke Checklist (OS/UI-Dependent)
1. **5GB download with popup closed / tab switched:** Confirm `offscreen.html` maintains full speed, `.sd-part-*.tmp` grows directly in the destination folder, and reopening the popup syncs live progress, speed, and ETA.
2. **Live Pause / Resume:** Pause around ~30%, verify `.sd-part-*.tmp` and `.meta.json` persist on disk, click **Tiếp tục**, complete to 100%, confirm `.meta.json` is removed, and verify SHA-256 with **Tính SHA-256**.
3. **Windows Defender scan (`scanWithDefender`):** Enable the toggle under **Kiểm tra an toàn**, download a file via Native Helper, and confirm the scan result renders on the card.
4. **Windows `FolderBrowserDialog` (`Chọn…` button):** Confirm the native folder picker opens and persists the chosen path.
5. **OPFS mode with *Ask where to save each file before downloading* OFF:** Confirm downloads save directly to Brave's Downloads folder without a second Save As dialog.
