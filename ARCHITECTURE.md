# Kiến trúc — Segmented Downloader (Local)

Phiên bản hiện tại: **v0.4.0** (MV3 Offscreen Document · Multi-Download · Native Direct `writeAt` / OPFS · Pause/Resume · Local Security Pipeline 4 tầng).
Nguồn chuẩn giao diện & hợp đồng module: [CONTRACT.md](CONTRACT.md). Mô hình đe dọa & bảo mật: [SECURITY.md](SECURITY.md).

---

## 1. Tổng quan thành phần

Extension gồm 4 bối cảnh thực thi tách biệt rõ ràng:

| Thành phần | File | Vai trò chính | API được phép |
|---|---|---|---|
| **UI (Action Popup / Tab)** | `extension/manager.html`, `manager.css`, `manager.js` | Hiển thị form, danh sách thẻ tiến độ, cài đặt bảo mật & bộ lọc bắt link; gửi lệnh điều khiển và nhận snapshot `DOWNLOAD_PROGRESS`. **Không chạy `fetch()` tải chunk.** | `chrome.runtime`, `chrome.permissions`, `chrome.runtime.sendNativeMessage` (`detectNativeHost`, `validateNativeDir`, `pickNativeFolder`, `hashNativeFile`), `localStorage` |
| **Service Worker (Router)** | `extension/service-worker.js` | Bắt link `http(s)` qua `downloads.onDeterminingFilename`, áp dụng bộ lọc kích thước/domain, quản lý vòng đời `offscreen.html` (`ensureOffscreenDocument()`), chuyển tiếp message UI ↔ Offscreen, thực thi API `chrome.downloads` cho OPFS export và cầu nối `native-bridge` tới `connectNative`. | `chrome.downloads`, `chrome.offscreen`, `chrome.action`, `chrome.windows`, `chrome.tabs`, `chrome.runtime` (gồm `connectNative`) |
| **Offscreen Document (Engine)** | `extension/offscreen.html`, `offscreen.js` | Chạy ngầm toàn bộ engine tải HTTP Range đa luồng (`Map<downloadId, Task>`, tối đa `MAX_CONCURRENT_FILES = 3`), Pause/Resume, ghi dữ liệu qua Native Direct `writeAt` hoặc OPFS fallback, kiểm tra Magic Bytes và gọi quét Defender sau khi lưu. | Web APIs (`fetch`, OPFS, `URL.createObjectURL`, `AbortController`, `localStorage`) + `chrome.runtime` messaging/port |
| **Native Helper (Windows Local)** | `native-host/Program.cs` → `SegmentedDownloaderHost.exe` | Tiến trình C# .NET Framework offline (không mạng, không shell) nhận JSON framing 4-byte qua stdin/stdout: ghi positional `saveWriteAt`, lưu `.meta.json`, `savePause`/`saveEnd`/`saveAbort`, gắn Mark of the Web (`Zone.Identifier`), quét Windows Defender (`MpCmdRun.exe`), tính `SHA-256`, mở `FolderBrowserDialog`. | Windows Filesystem cục bộ, Win32 `CreateFileW` (ADS), `MpCmdRun.exe`, `SHA256` |

---

## 2. Sơ đồ luồng dữ liệu & message

```text
[Trang web] ──(bấm tải http/s)──► chrome.downloads.onDeterminingFilename
                                         │
                                         ▼
                              [service-worker.js]
                    • Bỏ qua non-http(s), byExtensionId === self,
                      fileSize < minCaptureSizeBytes, khớp ignoredDomains/domainRules
                    • Own blob export khớp pendingExportNames → suggest tên & return
                    • Còn lại: suggest(safeName) → cancel → removeFile → erase
                    • Lưu pendingCapture (RAM, TTL 60s) → chrome.action.openPopup()
                                         │
                                         ▼
                             [manager.html / manager.js]
                    • take-pending-capture + GET_STATE (đồng bộ danh sách đang chạy)
                    • Hiển thị cảnh báo đuôi nguy hiểm (nếu warnRiskyExtensions = true)
                    • Bấm Tải ngay / Tạm dừng / Tiếp tục / Hủy tải / Xóa
                      ──► { target: 'service-worker', type, payload }
                                         │
                                         ▼
                              [service-worker.js]
                    • ensureOffscreenDocument() (chống tạo trùng bằng promise chung)
                    • Forward ──► { target: 'offscreen', type, payload }
                                         │
                                         ▼
                                 [offscreen.js]
                    • downloads = new Map() (key: downloadId UUID)
                    • pumpQueue() giữ tối đa MAX_CONCURRENT_FILES = 3 task active
                    │
                    ├─► Mode 'native' (khi nativeAvailable && destDir):
                    │     port 'native-bridge' ──► service-worker.js ──► SegmentedDownloaderHost.exe
                    │     saveBegin(randomAccess) → saveWriteAt(offset, base64)
                    │     → Pause: savePause(meta → .meta.json)
                    │     → Done:  saveEnd(applyMotw) → (nếu scanWithDefender) SW_SCAN_FILE
                    │
                    ├─► Mode 'opfs' (fallback khi chưa chọn destDir / chưa cài helper):
                    │     OPFS createOpfsWriter({ resumeTempName }) + localStorage meta
                    │     → Done: URL.createObjectURL → SW_START_BLOB_DOWNLOAD → dispose
                    │
                    └─► Broadcast (~350–400ms):
                          { target: 'ui', type: 'DOWNLOAD_PROGRESS', downloadId, task, downloads }
                                         │
                                         ▼
                             [manager.js] (cập nhật từng thẻ tải)
```

---

## 3. Cơ chế quản lý đa file & Hàng đợi

- **Cô lập theo `downloadId`:** Mỗi lượt tải được cấp một UUID duy nhất (`crypto.randomUUID()`). `offscreen.js` lưu trữ trong `Map` theo đúng thứ tự FIFO.
- **Tài nguyên độc lập cho từng task:** `AbortController`, writer (`NativeDirectWriter` hoặc `OpfsWriter`), tập `completedSegments: Set<number>`, `speedTracker` (EMA), `status` (`queued | probing | downloading | paused | exporting | completed | cancelled | error`).
- **Giới hạn đồng thời:** `MAX_CONCURRENT_FILES = 3`. Task mới khi đã đủ 3 task đang chạy sẽ ở trạng thái `queued`; `pumpQueue()` tự động kích hoạt task kế tiếp ngay khi một task chuyển sang `completed`, `paused`, `cancelled` hoặc `error`.
- **Hủy độc lập:** `CANCEL_DOWNLOAD` chỉ tác động đúng `downloadId` mục tiêu, không ảnh hưởng các lượt tải song song khác.

---

## 4. Cơ chế ghi trực tiếp (Direct `writeAt`) & Pause/Resume

### 4.1 Luồng Native Direct `writeAt` (`mode: 'native'`)
- Khi người dùng đã cấu hình `destDir` hợp lệ và Native Helper sẵn sàng, `offscreen.js` mở port `native-bridge` tới `service-worker.js` (SW mở `chrome.runtime.connectNative`).
- `saveBegin` tạo file tạm `.sd-part-<guid>.tmp` với `FileOptions.RandomAccess`.
- Mỗi chunk tải xong từ `downloadSegments()` được cắt lát tối đa 1 MiB (`NATIVE_CHUNK_BYTES`) và ghi thẳng vào đúng byte offset bằng `saveWriteAt(offset, base64)` (có kiểm tra biên `offset + len <= totalBytes`).
- **Tạm dừng (`PAUSE_DOWNLOAD`):** abort `fetch()`, gọi `savePause` để flush & đóng `FileStream` nhưng giữ nguyên `.sd-part-*.tmp` và ghi metadata (`id`, `url`, `filename`, `destDir`, `totalSize`, `chunkSize`, `etag`, `lastModified`, `completedSegments`, `mode`, `tempName`) ra file `.sd-part-*.tmp.meta.json`.
- **Tiếp tục (`RESUME_DOWNLOAD`):** gọi `probeDownload()` kiểm tra `verifyResumeProbe()` (`supportsRanges`, `totalBytes`, `etag`, `lastModified`). Nếu khớp, gọi `saveBegin` với `resumeTempName` (`FileMode.Open`) và truyền `completedSegments` vào `downloadSegments()` để bỏ qua các đoạn đã tải xong.
- **Hoàn tất / Hủy:** `saveEnd` đóng stream, `File.Move` sang tên đích (tự thêm ` (1)`, ` (2)` nếu trùng), gắn `Zone.Identifier` (nếu `applyMotw: true`) và xóa `.meta.json`. `saveAbort` xóa cả `.tmp` lẫn `.meta.json`.

### 4.2 Luồng OPFS Fallback (`mode: 'opfs'`)
- Dùng khi chưa cài Native Helper hoặc ô thư mục đích để trống.
- Ghi tạm vào thư mục OPFS riêng `segmented-downloader-tmp/part-*.tmp`.
- Pause gọi `stream.close()` (giữ file tạm) + lưu metadata vào `localStorage`; Resume mở lại với `createWritable({ keepExistingData: true })`.
- Khi đủ 100%, tạo `blob:` URL trong `offscreen.js` (`reasons: ['BLOBS']`), nhờ SW đăng ký tên (`registerExportFilename`) và gọi `chrome.downloads.download`, chờ `complete`, rồi revoke blob URL và xóa file tạm OPFS.

---

## 5. Bộ lọc bắt link thông minh

`service-worker.js` giữ cấu hình `captureSettings` trong bộ nhớ (đồng bộ từ `localStorage` của `manager.js` qua `UPDATE_CAPTURE_SETTINGS`):
- `minCaptureSizeBytes`: ngưỡng dung lượng tối thiểu toàn cục (mặc định `0`). Nếu `item.fileSize > 0 && item.fileSize < minCaptureSizeBytes` → bỏ qua.
- `domainRules`: mảng `{ domain, maxBytes }` (hiển thị trên UI dạng `github.com(1MB)` hoặc `docs.google.com(Tất cả)`). Khớp chính xác domain và subdomain (ưu tiên domain dài hơn nếu trùng nhiều luật):
  - `maxBytes === 0`: luôn bỏ qua domain này.
  - `maxBytes > 0`: bỏ qua file có `0 < fileSize < maxBytes` trên domain này; file lớn hơn vẫn được bắt tải đa luồng.
- `ignoredDomains`: giữ tương thích ngược với danh sách chuỗi domain cũ.
