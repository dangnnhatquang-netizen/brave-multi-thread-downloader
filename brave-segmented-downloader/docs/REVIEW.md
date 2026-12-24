# REVIEW — Segmented Downloader (Local)

Cập nhật: **2026-12-24** · Phiên bản: **v0.4.0** (MV3 Offscreen Document · Multi-Download · Native Direct `writeAt` / OPFS · Pause/Resume · Local Security Pipeline 4 tầng).

---

## 1. Tóm tắt kiểm chứng tự động

- **Kiểm tra cú pháp (`node --check`):** Pass toàn bộ các module JS trong `extension/` và `extension/lib/`.
- **Biên dịch Native Helper (`native-host\build.ps1`):** Pass (`SegmentedDownloaderHost.exe`, 28,672 bytes, .NET Framework `csc.exe`, 0 warning/error).
- **Bộ Unit Test (`node --test "tests/*.test.js"` trên Node 24):** **123/123 pass (0 fail, 0 skipped)** trong ~4.8 giây.

### Phân bổ coverage theo nhóm test

| File test | Phạm vi kiểm chứng chính | Trạng thái |
|---|---|---|
| `tests/http.test.js` | Validate URL, `normalizeThreads`, `chooseChunkSize`, `makeSegments`, `parseContentRange`, `parseContentDisposition` (RFC 5987), `sanitizeFilename` (traversal, C0/C1, RLO `U+202E`, zero-width, `CONIN$`/`CONOUT$`), `isDangerousExtension`, `detectDisguisedExecutable` (`MZ` đội lốt `.pdf`/`.png`/`.zip`/`.mp4`/`.docx`). | Pass |
| `tests/download.test.js` | `probeDownload`, `downloadSegments` (out-of-order reconstruction, worker cap, retry/backoff, non-retryable 200/4xx/compressed/mismatch, abort-aware sleep), Pause/Resume (`completedSegments` + `onSegmentComplete`), chặn `MZ` Magic Bytes ở offset `0` + bỏ qua khi `checkMagicBytes: false`. | Pass |
| `tests/fixture.test.js` | Localhost fixture server (`range-server.mjs`: `/file`, `/no-range`, `/blob`, `/sha256`, `If-Range`, throttle, clean shutdown). | Pass |
| `tests/native.test.js` | Adapter JS `native.js` (`detectNativeHost`, `validateNativeDir`, `saveFileToNative`, base64 round-trip, abort/disconnect). | Pass |
| `tests/native-host.test.js` | Tiến trình Windows thật `SegmentedDownloaderHost.exe`: `ping`, `validateDir` (chặn UNC/relative), `saveChunk` tuần tự + uniquify `(1)`, overflow/underflow/abort/disconnect cleanup, `moveFile`, **`saveWriteAt` out-of-order + `savePause`/resume + SHA-256 + xóa `.meta.json`**, **`Zone.Identifier` MOTW trên NTFS + `applyMotw: false`**, **`hashFile` SHA-256**, kiểm tra chặn UNC/thiếu file ở `hashFile`/`scanFile`. | Pass |
| `tests/service-worker.test.js` | Auto-capture (`suggest` đồng bộ trước `cancel`→`removeFile`→`erase`), loop guards (`byExtensionId`, non-http), `action.openPopup` + fallback window/tab, `take-pending-capture` (one-shot/TTL/sender), `register-export-filename`, `ensureOffscreenDocument` (dedupe + fallback `hasDocument`), router `GET_STATE`/`START_DOWNLOAD`, bộ lọc `minCaptureSizeBytes` + `ignoredDomains` + `domainRules` (`github.com(1MB)`), `verifyResumeProbe`. | Pass |

---

## 2. Những điểm đã kiểm chứng & giới hạn hiện tại

### Đã hoàn thiện so với bản v0.2.0
- Đã tách hoàn toàn engine tải khỏi popup sang `offscreen.html`/`offscreen.js` (giải quyết dứt điểm lỗi dừng tải khi đóng popup/đổi tab).
- Đã loại bỏ bước ghi đôi OPFS khi dùng Native Helper bằng `saveWriteAt` ghi trực tiếp theo offset.
- Đã bổ sung đa tải song song (`MAX_CONCURRENT_FILES = 3` + hàng đợi), Pause/Resume có xác minh `ETag`/`Last-Modified`/`totalBytes`, bộ lọc domain theo ngưỡng dung lượng (`github.com(1MB)`), và pipeline bảo mật cục bộ 4 tầng có thể bật/tắt độc lập.

### Hạng mục cần kiểm tra thủ công trên Brave thật
Các mục sau phụ thuộc UI/OS thật của Brave nên không chạy trong Node unit test:
1. **Tải file lớn (~5GB) & đóng popup / đổi tab:** Xác nhận `offscreen.html` giữ 100% tốc độ, `.sd-part-*.tmp` tăng dung lượng trực tiếp trong thư mục đích, mở lại popup đồng bộ đúng `%`, tốc độ và ETA.
2. **Pause / Resume thực tế:** Tạm dừng ở ~30% → xác nhận `.sd-part-*.tmp` + `.meta.json` tồn tại → bấm **Tiếp tục** → hoàn tất 100%, `.meta.json` tự xóa, đối chiếu SHA-256 bằng nút **Tính SHA-256** khớp với nguồn.
3. **Quét Windows Defender (`scanWithDefender`):** Bật tùy chọn trong **Kiểm tra an toàn**, tải 1 file thật qua Native Helper và xác nhận thẻ hiển thị kết quả quét từ `MpCmdRun.exe`.
4. **Hộp thoại `FolderBrowserDialog` (nút `Chọn…`):** Kiểm tra mở hộp thoại chọn thư mục Windows từ popup.
5. **Chế độ OPFS khi tắt *Ask where to save each file before downloading*:** Xác nhận file lưu thẳng vào Downloads không bật lại hộp thoại Save As.
