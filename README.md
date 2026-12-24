# Segmented Downloader (Local)

**Extension tải file đa luồng (HTTP Range) chuẩn Manifest V3 dành cho Brave/Chromium — chạy hoàn toàn cục bộ trên máy (không dependency, không mã từ xa), tự động bắt link tải, chạy ngầm trong Offscreen Document (đóng popup/đổi tab không dừng tải), hỗ trợ tải song song nhiều file, Tạm dừng/Tiếp tục và kiểm tra an toàn file cục bộ 4 tầng.**

> **Không bắt buộc cài Native Helper (`native-host`):** Bạn có thể cài extension và dùng ngay. Extension hỗ trợ 3 cơ chế lưu file tùy theo thiết lập của bạn: **File System Access API** (bật flag trong Brave), **OPFS mặc định** (dùng ngay không cần chỉnh gì), và **Native Helper** (tùy chọn nâng cao trên Windows để ghi thẳng vào thư mục cố định).

---

## Mục lục

1. [Giới thiệu & Yêu cầu](#1-giới-thiệu--yêu-cầu)
2. [Cài đặt Extension trong Brave](#2-cài-đặt-extension-trong-brave)
3. [Cài đặt quan trọng trong Brave](#3-cài-đặt-quan-trọng-trong-brave)
4. [So sánh nhanh 3 chế độ lưu file](#4-so-sánh-nhanh-3-chế-độ-lưu-file)
5. [Hướng dẫn sử dụng nhanh](#5-hướng-dẫn-sử-dụng-nhanh)
6. [Xử lý sự cố thường gặp (Troubleshooting)](#6-xử-lý-sự-cố-thường-gặp-troubleshooting)
7. [Kiểm thử & Cấu trúc dự án](#7-kiểm-thử--cấu-trúc-dự-án)

---

## 1. Giới thiệu & Yêu cầu

- **Nền tảng:** Brave hoặc trình duyệt nhân Chromium (`minimum_chrome_version: "110"`, Manifest V3).
- **Tự động bắt link:** Khi bạn bấm tải một file `http://` hoặc `https://` trên web, extension tự hủy lượt tải mặc định của trình duyệt và mở popup `manager.html` với URL đã điền sẵn.
- **Tải đa luồng chạy ngầm:** Toàn bộ vòng lặp tải HTTP Range (`1`–`8` kết nối/file, tối đa `3` file chạy song song, tự xếp hàng đợi nếu thêm nhiều hơn) chạy trong `extension/offscreen.js` nên **đóng popup hoặc chuyển tab không làm ngắt quá trình tải**.
- **3 cơ chế lưu file (tùy thiết lập):**
  1. **File System Access API** (`brave://flags/#file-system-access-api`): Không cần cài script ngoài; chọn nơi lưu 1 lần ngay lúc bấm tải rồi ghi thẳng từng chunk xuống ổ cứng.
  2. **OPFS mặc định**: Không cần bật flag, không cần cài `native-host`; tải đủ 100% vào OPFS rồi xuất ra thư mục Downloads qua `chrome.downloads.download`.
  3. **Native Helper (`native-host`) — tùy chọn nâng cao trên Windows**: Ghi thẳng từng chunk (`saveWriteAt`) vào thư mục cấu hình sẵn mà không cần chọn lại mỗi lần, bỏ qua hoàn toàn hộp thoại của Brave và hỗ trợ thêm quét Windows Defender + tính SHA-256 cục bộ.

---

## 2. Cài đặt Extension trong Brave

Không cần `npm install`, không cần build bước nào cho phần extension:

1. Mở Brave, nhập vào thanh địa chỉ:
   ```text
   brave://extensions
   ```
2. Bật công tắc **Developer mode** *(Chế độ dành cho nhà phát triển)* ở góc trên bên phải.
3. Bấm **Load unpacked** *(Tải tiện ích đã giải nén)* và chọn đúng thư mục **`extension/`** (thư mục chứa file `manifest.json`, **không** chọn thư mục gốc của repo).
4. Bấm biểu tượng mảnh ghép (Extensions) trên thanh công cụ Brave → **Ghim (Pin)** icon **Segmented Downloader (Local)** để dễ mở popup và theo dõi tiến độ.
5. Mỗi khi cập nhật mã nguồn, đổi flag hoặc cài Native Helper, quay lại `brave://extensions` và bấm nút **Reload** (mũi tên xoay tròn) trên thẻ extension.

---

## 3. Cài đặt quan trọng trong Brave

### 3.1 `brave://flags/#file-system-access-api` (Ghi trực tiếp từng chunk xuống ổ cứng — ~20 giây)
Trên Brave, File System Access API (`showSaveFilePicker`) bị tắt mặc định vì lý do quyền riêng tư. Để bật (khi dùng chế độ ghi trực tiếp bằng File System Access API không cần cài script ngoài):

1. Mở tab mới và truy cập:
   ```text
   brave://flags/#file-system-access-api
   ```
2. Ở mục **File System Access API**, đổi từ **Default** (hoặc **Disabled**) sang **Enabled**.
3. Bấm **Relaunch** ở góc dưới bên phải để khởi động lại Brave.
4. Quay lại `brave://extensions` bấm **Reload** extension (hoặc mở lại `manager.html`) rồi bấm **Tải ngay** — hộp thoại Save As sẽ hiện lên **1 lần ngay từ đầu** và ghi trực tiếp từng chunk xuống ổ cứng, tải xong 100% không hỏi lại nữa.

### 3.2 `brave://settings/downloads` (Cài đặt Tải xuống)
Truy cập:
```text
brave://settings/downloads
```
- **Location** *(Vị trí lưu mặc định)*: Thư mục Downloads mặc định mà Brave dùng khi extension lưu file ở chế độ **OPFS**.
- **Ask where to save each file before downloading** *(Hỏi vị trí lưu từng tệp trước khi tải xuống)*:
  - Nếu bạn dùng chế độ **OPFS mặc định** (không bật flag trên và không cài `native-host`), hãy **TẮT** mục này. Nếu để bật, Brave sẽ ghi đè `saveAs: false` và bật lại hộp thoại **Save As** thêm một lần nữa ngay lúc extension vừa tải xong 100%.

### 3.3 Cảnh báo bảo mật với file thực thi (`.exe`, `.msi`, `.bat`, …)
- Khi dùng chế độ **OPFS** (xuất file qua `chrome.downloads.download`), Brave có thể hiển thị nút **Giữ lại / Hủy bỏ** *(Keep / Discard)* với các tệp thực thi. Đây là cơ chế bảo mật mặc định của Brave, không phải lỗi của extension.
- Với chế độ **Native Helper**, extension không đi qua `chrome.downloads.download` mà gắn nhãn **Mark of the Web (`Zone.Identifier`)** để Windows SmartScreen bảo vệ khi bạn mở chạy file (có thể bật/tắt trong mục **Kiểm tra an toàn**).

### 3.4 `brave://settings/shields` & Bộ lọc Brave
Truy cập:
```text
brave://settings/shields
```
- Nếu gặp một số trang web không tải được hoặc báo lỗi kiểm tra link (`Range`), hãy kiểm tra xem **Brave Shields** hoặc bộ lọc chặn quảng cáo/script có đang chặn request `Range` hay chặn chuyển hướng trên domain đó hay không. Bạn có thể hạ mức Shields cho riêng trang đó hoặc thêm domain vào mục **Bộ lọc bắt link** của extension.

### 3.5 `brave://extensions` (Kiểm tra lỗi & Reload)
Truy cập:
```text
brave://extensions
```
- Sau khi bật flag, sửa cài đặt hoặc chạy script `native-host\install.ps1`, luôn bấm nút **Reload** trên thẻ **Segmented Downloader (Local)**.
- Nếu có sự cố, bấm nút **Errors** trên thẻ extension để xem log chi tiết, hoặc bấm **Chi tiết (Details)** để đảm bảo quyền **Site access** đang ở mức **On all sites** *(Trên tất cả các trang web)*.

---

## 4. So sánh nhanh 3 chế độ lưu file

| Tiêu chí | File System Access API | OPFS mặc định | Native Helper (`native-host`) |
|---|---|---|---|
| **Thiết lập** | Bật `brave://flags/#file-system-access-api` → **Enabled** → **Relaunch** | Cài extension xong dùng ngay | Chạy `native-host\install.ps1` một lần (Windows) |
| **Cần cài script ngoài?** | Không | Không | Có (`.exe` local biên dịch bằng .NET Framework có sẵn) |
| **Cách ghi file** | Chọn nơi lưu 1 lần lúc bấm tải → ghi thẳng từng chunk xuống ổ đĩa | Tải đủ 100% vào OPFS tạm → xuất ra Downloads qua `chrome.downloads.download` | Ghi thẳng từng chunk (`saveWriteAt`) vào thư mục cố định, bỏ qua hoàn toàn OPFS |
| **Hộp thoại sau khi tải xong 100%** | Không hỏi lại | Có thể hiện Save As nếu bật *Ask where to save...* (nên tắt trong `brave://settings/downloads`) | Không bao giờ hiện hộp thoại Brave |
| **Tiện ích bổ sung** | Nhẹ, không cần cấu hình thêm | Không cần quyền/ứng dụng ngoài | Chọn thư mục cố định không cần hỏi lại mỗi lần, Pause/Resume với `.meta.json`, gắn nhãn `Zone.Identifier`, quét Windows Defender & tính SHA-256 cục bộ |

### Cài đặt Native Helper (tùy chọn nâng cao trên Windows)
Mở PowerShell tại thư mục gốc của repo và chạy:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\install.ps1
```

Sau đó:
1. Vào `brave://extensions` → bấm **Reload** extension.
2. Mở popup extension, điền đường dẫn thư mục vào ô **Thư mục lưu file** (vd `D:\Downloads`) hoặc bấm **Chọn…**.
3. Xác nhận dòng trạng thái bên dưới ô thư mục hiển thị:
   ```text
   Ghi trực tiếp (bỏ qua OPFS) vào: D:\Downloads
   ```

Để gỡ Native Helper bất cứ lúc nào:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\uninstall.ps1
```

---

## 5. Hướng dẫn sử dụng nhanh

- **Tải file:** Bấm link tải trên web (tự điền vào ô **URL file cần tải**) hoặc mở icon extension rồi dán URL → chọn **Số kết nối** (`1`–`8`, mặc định `4`) → bấm **Tải ngay** (hoặc **Kiểm tra link** để xem trước tên/dung lượng/hỗ trợ Range).
- **Tải nhiều file & điều khiển từng file:** Có thể dán thêm URL và bấm **Tải ngay** liên tiếp (tối đa 3 file chạy song song, thêm nữa tự vào **Hàng đợi**). Mỗi thẻ tải có nút **Tạm dừng** / **Tiếp tục**, **Hủy tải** / **Xóa**, cùng nút **Tính SHA-256** và ô **So khớp SHA-256...** khi hoàn tất (chế độ Native Helper).
- **Kiểm tra an toàn (mục thu gọn trong popup):** Bật/tắt độc lập 4 lớp bảo mật cục bộ:
  - *Cảnh báo đuôi file nguy hiểm (`.exe`, `.msi`, `.bat`, `.ps1`…)* — mặc định **Bật**
  - *Kiểm tra chữ ký file / chặn giả mạo đuôi (Magic Bytes)* — mặc định **Bật**
  - *Gắn nhãn `Zone.Identifier` cho Windows SmartScreen* — mặc định **Bật**
  - *Quét bằng Windows Defender sau khi tải* — mặc định **Tắt**
- **Bộ lọc bắt link (mục thu gọn trong popup):**
  - **Bỏ qua file nhỏ hơn:** `Không giới hạn`, `1 MB`, `5 MB`, `10 MB`.
  - **Domain ngoại lệ (không bắt link):** nhập 1 hoặc nhiều domain (cách nhau bằng dấu phẩy), chọn ngưỡng (`Tất cả`, `1MB`, `5MB`, `10MB`, `50MB`, `100MB`) → bấm **Xác nhận**. Các mục đã lưu hiển thị dạng thẻ như `github.com(1MB)` kèm nút **`×`** để xóa riêng lẻ.

---

## 6. Xử lý sự cố thường gặp (Troubleshooting)

- **Đã chọn thư mục / tải xong 100% nhưng vẫn hiện hộp thoại Save As hoặc Giữ lại / Hủy bỏ:**
  - Kiểm tra dòng trạng thái dưới ô **Thư mục lưu file**: nếu đang báo dùng OPFS/Downloads thay vì `Ghi trực tiếp (bỏ qua OPFS) vào: ...`, nghĩa là bạn đang để trống ô thư mục hoặc chưa chạy `native-host\install.ps1` + **Reload** extension.
  - Nếu bạn chủ động dùng chế độ **OPFS**, hãy vào `brave://settings/downloads` và tắt **Ask where to save each file before downloading**. Nút **Giữ lại / Hủy bỏ** với file `.exe`/`.msi` là cảnh báo mặc định của Brave khi xuất qua `chrome.downloads.download`.
- **Đã bật `brave://flags/#file-system-access-api` nhưng vẫn chưa có tác dụng:**
  - Flag chỉ có hiệu lực sau khi bạn bấm **Relaunch** (khởi động lại toàn bộ Brave, kể cả tiến trình chạy nền) và bấm **Reload** extension tại `brave://extensions`.
- **Muốn theo dõi tiến trình tải khi chuyển sang tab khác hoặc đóng popup:**
  - Engine chạy ngầm trong `offscreen.html`, nên bạn có thể thoải mái chuyển tab hoặc đóng popup. Khi cần xem lại tiến độ, chỉ cần bấm lại icon extension trên thanh công cụ — popup tự gọi `GET_STATE` để đồng bộ ngay toàn bộ danh sách file đang tải, tốc độ và ETA.
- **Lưu ý độ bền SSD khi tải file dung lượng rất lớn (5GB+):**
  - Chế độ **OPFS mặc định** ghi toàn bộ file vào vùng lưu trữ OPFS (thường nằm trên ổ `C:\` SSD hệ thống) rồi mới chép sang thư mục Downloads (ghi 2 lần). Với các file lớn thường xuyên, nên dùng **Native Helper** trỏ thẳng sang ổ đĩa lưu trữ đích (hoặc bật **File System Access API**) để chỉ ghi đúng 1 lần xuống ổ cứng, tránh ghi/xóa file tạm lớn không cần thiết lên SSD hệ thống.

---

## 7. Kiểm thử & Cấu trúc dự án

Chạy toàn bộ bộ unit test (Node.js >= 20, không cần cài dependency):

```powershell
# Chạy toàn bộ 123 unit test
npm test
# hoặc:
node --test "tests/*.test.js"

# Chạy fixture server localhost để test thực tế (/file, /no-range, /blob, /sha256)
npm run serve:fixture
```

Cấu trúc chính của repo:

```text
brave-segmented-downloader/
├── extension/
│   ├── manifest.json          # MV3 manifest (downloads, nativeMessaging, offscreen, <all_urls>)
│   ├── service-worker.js      # Auto-capture, bộ lọc domain/kích thước, ensureOffscreenDocument(), router
│   ├── offscreen.html         # Trang Offscreen Document chạy ngầm
│   ├── offscreen.js           # Engine đa file (Map), Direct writeAt / OPFS, Pause/Resume, Defender scan
│   ├── manager.html           # Giao diện popup (form, danh sách thẻ tải, Kiểm tra an toàn, Bộ lọc bắt link)
│   ├── manager.css            # Style thuần (light/dark)
│   ├── manager.js             # Controller UI
│   └── lib/                   # http.js, download.js, file-writer.js, native.js, permissions.js
├── native-host/
│   ├── Program.cs             # Native Host C# (saveWriteAt, .meta.json, Zone.Identifier, Defender, SHA-256)
│   ├── build.ps1              # Build SegmentedDownloaderHost.exe
│   ├── install.ps1            # Build + đăng ký HKCU NativeMessagingHosts
│   └── uninstall.ps1          # Gỡ đăng ký NativeMessagingHosts
└── tests/                     # 123 unit tests + range-server.mjs
```
