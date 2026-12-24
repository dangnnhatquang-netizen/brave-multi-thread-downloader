# SECURITY — Segmented Downloader (Local)

Phiên bản kiểm soát bảo mật: **v0.4.0** (2026-12-24).
Nguyên tắc cốt lõi: **100% cục bộ · zero-dependency · không mã từ xa · không telemetry · không gửi dữ liệu file ra ngoài**.

---

## 1. Quyền hạn & Bề mặt tin cậy

### 1.1 Quyền trong `extension/manifest.json`
| Quyền | Phạm vi sử dụng thực tế | Biện pháp giảm thiểu |
|---|---|---|
| `downloads` | Bắt sự kiện `onDeterminingFilename`, hủy lượt tải mặc định, xuất file Blob ở chế độ OPFS. | Bỏ qua non-http(s), `byExtensionId === selfId`, áp dụng bộ lọc `minCaptureSizeBytes` và `domainRules`. |
| `host_permissions: ["<all_urls>"]` | `fetch()` HTTP Range (kèm cookie tùy chọn) trực tiếp tới URL người dùng bấm/dán. | Không có `content_scripts`, không `webRequest`, không đọc DOM trang web; chỉ gọi `fetch()` khi người dùng bấm **Tải ngay** / **Kiểm tra link**. |
| `offscreen` | Tạo `offscreen.html` chạy ngầm engine tải khi popup đóng/đổi tab. | `offscreen.html` chỉ có quyền `chrome.runtime` messaging; mọi lệnh nhạy cảm đi qua `service-worker.js` có kiểm tra `sender.id === chrome.runtime.id`. |
| `nativeMessaging` | Giao tiếp cục bộ với `SegmentedDownloaderHost.exe` trên Windows. | `allowed_origins` khóa cứng duy nhất 1 Extension ID (`key` cố định); không có `externally_connectable`. |

### 1.2 Kiểm soát nội bộ Extension
- **Chống XSS:** Không dùng `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, `new Function`; toàn bộ chuỗi động (URL, tên file, lỗi, đường dẫn, mã băm) đều gán qua `textContent`.
- **Xác thực sender:** Mọi message gửi tới `service-worker.js` (`target === 'service-worker'`, `take-pending-capture`, `register-export-filename`) và port `native-bridge` đều kiểm tra `sender.id === chrome.runtime.id` (riêng `take-pending-capture` kiểm tra thêm `sender.url` phải là `manager.html` của extension).
- **Chống vòng lặp vô hạn:** `onDeterminingFilename` bỏ qua mọi lượt tải có `byExtensionId === chrome.runtime.id` (trừ mapping one-shot `pendingExportNames` cho blob export chỉ gọi `suggest` tên rồi `return`).

---

## 2. Pipeline kiểm tra an toàn cục bộ 4 tầng (tùy chọn bật/tắt)

Tất cả chạy hoàn toàn trên máy người dùng; có thể bật/tắt độc lập từng lớp qua `securityOptions` trong mục **Kiểm tra an toàn**:

1. **Cảnh báo đuôi nguy hiểm (`warnRiskyExtensions`, mặc định Bật):**
   - Phát hiện `.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.scr`, `.hta`, `.dll`, `.reg` và hiển thị cảnh báo đỏ trước khi người dùng bấm **Tải ngay**.
2. **Kiểm tra Magic Bytes (`checkMagicBytes`, mặc định Bật):**
   - Tại chunk đầu tiên (`offset === 0`), kiểm tra 2 byte đầu trước khi ghi xuống đĩa. Nếu đuôi thuộc nhóm tài liệu/media/nén phổ biến (`.pdf`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.mp4`, `.mkv`, `.zip`, `.rar`, `.txt`, `.docx`) nhưng 2 byte đầu là `0x4D 0x5A` (`MZ` — Windows PE executable), `downloadSegments()` lập tức hủy toàn bộ worker và không ghi dữ liệu giả mạo xuống đĩa.
3. **Mark of the Web — `Zone.Identifier` (`applyMotw`, mặc định Bật):**
   - Sau `saveEnd` trong `native-host/Program.cs`, ghi Alternate Data Stream `<destPath>:Zone.Identifier` với nội dung `[ZoneTransfer]\r\nZoneId=3\r\n` bằng Win32 `CreateFileW` để Windows SmartScreen nhận diện tệp tải từ Internet. Best-effort trên FAT32/exFAT.
4. **Quét cục bộ Windows Defender (`scanWithDefender`, mặc định Tắt):**
   - Chạy trực tiếp `MpCmdRun.exe -Scan -ScanType 3 -File "<escapedPath>"` (tự dò bản mới nhất trong `ProgramData\Microsoft\Windows Defender\Platform\`, fallback `Program Files\Windows Defender\`).
   - **Không** chạy qua `cmd.exe` (`UseShellExecute = false`), escape tham số theo quy tắc `CommandLineToArgvW`, timeout 60 giây.
5. **Đối chiếu toàn vẹn SHA-256 cục bộ (`hashFile`):**
   - Đọc file theo stream qua `System.Security.Cryptography.SHA256.Create()` (không nạp cả file vào RAM), trả mã hex viết thường để so khớp trực tiếp trên UI.

---

## 3. Làm sạch tên file & Ràng buộc Native Host

- **Làm sạch tên file (`sanitizeFilename` trong cả `http.js` và `Program.cs`):**
  - Chỉ giữ basename (tách theo `/` và `\`, chặn `..` và path traversal).
  - Loại bỏ ký tự điều khiển C0/C1 và **ký tự ẩn / đảo chiều Unicode chống giả mạo đuôi file**: `[\u200B-\u200F\u202A-\u202E\u2066-\u2069]` (bao gồm RLO `U+202E`).
  - Thay thế ký tự cấm của Windows (`<>:"/\|?*`) bằng `_`; trim dấu chấm/khoảng trắng đầu cuối.
  - Thêm tiền tố `_` cho tên thiết bị Windows dành riêng: `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`.
  - Giới hạn tên file ≤ 180 ký tự và đường dẫn đích cuối < 240 ký tự; tự động đổi tên ` (1)`, ` (2)` nếu trùng (không ghi đè file có sẵn).
- **Ràng buộc đường dẫn Native Host:**
  - Chỉ chấp nhận đường dẫn tuyệt đối trên ổ đĩa cục bộ (`C:\...`, `D:\...`).
  - Từ chối mọi đường dẫn mạng UNC (`\\server\share`), device path (`\\?\...`, `\\.\...`), ký tự điều khiển và đường dẫn tương đối cho tất cả các lệnh (`validateDir`, `saveBegin`, `moveFile`, `scanFile`, `hashFile`).
  - `saveWriteAt` kiểm tra biên `offset >= 0` và `offset + bytes.Length <= ExpectedBytes`; giới hạn chunk ≤ 16 MiB và message ≤ 64 MiB.
  - `resumeTempName` bị ràng buộc chặt bằng pattern `.sd-part-<hex>.tmp` (không dấu phân cách thư mục, không `..`).

---

## 4. Rủi ro còn lại (Residual Risks)

1. **Quyền `<all_urls>` + `downloads`:** Là yêu cầu tất yếu của tính năng bắt link tải tự động; người dùng chỉ nên cài mã nguồn tin cậy và tự kiểm tra trước khi nạp unpacked.
2. **Bề mặt ghi file của Native Helper:** Khi cài `native-host`, helper chạy dưới quyền user hiện tại và có thể ghi vào thư mục cục bộ user chọn. Không tuyên bố chống kẻ tấn công đã có quyền thực thi cục bộ trên máy user. Nếu chỉ muốn giới hạn trong thư mục `Downloads`, hãy gỡ helper bằng `native-host\uninstall.ps1`.
3. **File tạm mồ côi khi tiến trình bị kill đột ngột:** Nếu máy mất điện hoặc `SegmentedDownloaderHost.exe` bị chấm dứt cưỡng bức (`TerminateProcess`), file `.sd-part-*.tmp` và `.meta.json` có thể còn lại trong thư mục đích cho đến khi người dùng xóa thủ công. (Trong trường hợp ngắt kết nối bình thường hoặc hủy tải, host tự dọn sạch.)
4. **DoS dung lượng từ server độc hại:** Engine không đặt trần cứng cho `totalBytes` để hỗ trợ file rất lớn (5GB+); người dùng cần kiểm tra tên/dung lượng trước khi tải từ nguồn không tin cậy.
