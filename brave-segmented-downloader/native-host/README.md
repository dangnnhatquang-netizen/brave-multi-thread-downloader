# Native helper — chọn thư mục lưu

Helper local (Windows, C# .NET Framework) để extension ghi file đã tải vào **thư mục bạn chọn**
ngoài thư mục Downloads. Đây là thành phần tuỳ chọn: không cài thì extension vẫn tải bình thường vào
Downloads.

## Cài / gỡ

```powershell
# trong thư mục gốc dự án
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\install.ps1
# reload extension trong brave://extensions rồi mở lại popup
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\uninstall.ps1
```

`install.ps1`:
1. build `SegmentedDownloaderHost.exe` bằng `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
   (không tải gì, không cần .NET SDK);
2. tính extension ID từ `"key"` trong `extension/manifest.json` (hiện tại
   `jgmmhhochakkojjcmabhbcbjkfocjjdi`);
3. ghi manifest `%LOCALAPPDATA%\SegmentedDownloader\com.segmenteddownloader.host.json` với
   `allowed_origins` chỉ chứa đúng extension ID đó và `path` trỏ tới exe;
4. ghi registry **HKCU** (không cần admin):
   `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.segmenteddownloader.host` (Brave trên
   Windows đọc key này) **và** `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.segmenteddownloader.host`.

Nếu di chuyển thư mục dự án, chạy lại `install.ps1` để cập nhật `path` trong manifest.

## Giao thức

Native messaging stdio: mỗi message = 4 byte độ dài little-endian + JSON UTF-8. Extension dùng
`chrome.runtime.sendNativeMessage` cho request ngắn và `chrome.runtime.connectNative` (port bền) cho
stream file. Mọi request có `id`; helper trả `{id, ok, ...}` hoặc `{id, ok:false, error}`.

| Type | Đầu vào | Đầu ra / hành vi |
|---|---|---|
| `ping` | — | `{hostVersion, platform:"win32"}` |
| `validateDir` | `destDir` | Chuẩn hoá/tạo/kiểm tra ghi được; `{destDir}`; rỗng = Downloads (không dùng cho save) |
| `pickFolder` | `initial` | Mở `FolderBrowserDialog`; `{cancelled, destDir}` |
| `saveBegin` | `destDir, filename, totalBytes` | Validate; tạo temp `.sd-part-<guid>.tmp` trong `destDir`; `{transferId, destDir, filename}` |
| `saveChunk` | `transferId, data` (base64) | Ghi nối tiếp; `{receivedBytes}`; vượt `totalBytes` → lỗi + abort |
| `saveEnd` | `transferId` | Kiểm đủ byte; `Flush`; đổi tên thành tên duy nhất (tự ` (1)`...); `{path, filename, bytes}` |
| `saveAbort` | `transferId` | Đóng + xoá temp; `{}` |
| `moveFile` | `sourcePath, destDir, filename?` | Chuyển file trình duyệt vừa tải xong vào `destDir`; cùng ổ đĩa `File.Move`, khác ổ đĩa copy + xoá nguồn; `{path, filename, bytes}` |

Giới hạn: message ≤ 64 MiB JSON, chunk ≤ 16 MiB decoded, đường dẫn cuối < 240 ký tự, `destDir` ≤ 180
ký tự; `destDir` phải tuyệt đối trên ổ đĩa cục bộ (từ chối UNC/device path, ký tự cấm). Tên file:
basename, thay ký tự cấm, chặn tên thiết bị Windows, cắt 180, không ghi đè.

## An toàn

- **Không mạng, không shell/exec, không service/autostart/updater.** Helper chỉ ghi/move file trong
  thư mục bạn chọn và mở hộp thoại chọn thư mục khi bạn bấm nút.
- Không nhận URL/cookie; extension không gửi URL sang helper. Helper không tự tải.
- `allowed_origins` chỉ đúng extension ID; extension không có `externally_connectable` và manager
  không web-accessible, nên trang web/extension khác không gọi được helper.
- Temp được dọn khi abort/EOF/lỗi; nếu tiến trình bị kill đột ngột có thể còn `.sd-part-*.tmp` /
  `.sd-move-*.tmp` trong thư mục đích (không có startup cleanup). Có thể xoá thủ công các file
  `.sd-*.tmp` nếu chắc chắn không có lượt lưu nào đang chạy.
- Chi tiết threat model + residual: `docs/SECURITY.md` (addendum bản 3); hành vi: `docs/CONTRACT.md`
  §3/§4.5/§5.
