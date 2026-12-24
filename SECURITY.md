# Security — Segmented Downloader (Local)

Security baseline: **v0.4.0** (2026-12-24).
Core principles: **100% local · zero external dependencies · no remote code · no telemetry · no outbound data beyond the user's download URL**.

---

## 1. Permissions & Trust Boundaries

### 1.1 `extension/manifest.json` Permissions
| Permission | Actual Usage | Mitigations |
|---|---|---|
| `downloads` | Intercept `onDeterminingFilename`, cancel/clean default browser downloads, and export OPFS blobs to Downloads. | Skips non-http(s), `byExtensionId === selfId`, and applies `minCaptureSizeBytes` + `domainRules` filters. |
| `host_permissions: ["<all_urls>"]` | Perform HTTP Range `fetch()` requests (with optional browser cookies) directly to the download URL. | Zero `content_scripts`, no `webRequest`, no page DOM access; `fetch()` only runs after explicit user action (**Tải ngay** / **Kiểm tra link**). |
| `offscreen` | Host `offscreen.html` so downloads keep running when the popup closes or tabs switch. | Offscreen documents only receive `chrome.runtime` messaging; privileged APIs stay in `service-worker.js` behind `sender.id === chrome.runtime.id` checks. |
| `nativeMessaging` | Local stdin/stdout IPC with `SegmentedDownloaderHost.exe` on Windows. | `allowed_origins` pins a single Extension ID (`key` in manifest); no `externally_connectable`. |

### 1.2 Internal Extension Controls
- **XSS Prevention:** Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`; every dynamic string (URLs, filenames, errors, paths, SHA-256 hashes) is rendered via `textContent`.
- **Sender Verification:** Every message to `service-worker.js` (`target === 'service-worker'`, `take-pending-capture`, `register-export-filename`) and every `native-bridge` port validates `sender.id === chrome.runtime.id` (`take-pending-capture` additionally verifies `sender.url` starts with `manager.html`).
- **Infinite-Loop Prevention:** `onDeterminingFilename` ignores all downloads where `byExtensionId === chrome.runtime.id` (except one-shot registered blob exports, which only `suggest` the filename and return immediately).

---

## 2. Configurable 4-Layer Local Security Pipeline

All checks execute locally on the user's machine and can be toggled independently via `securityOptions` under **Kiểm tra an toàn**:

1. **Risky Extension Warning (`warnRiskyExtensions`, default ON):**
   - Flags `.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.scr`, `.hta`, `.dll`, `.reg` with a prominent warning banner before the user starts downloading.
2. **Magic Bytes Inspection (`checkMagicBytes`, default ON):**
   - Inspects the first 2 bytes of chunk offset `0` before writing to disk. If the filename has a common document/media/archive extension (`.pdf`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.mp4`, `.mkv`, `.zip`, `.rar`, `.txt`, `.docx`) but begins with `0x4D 0x5A` (`MZ` — Windows PE header), `downloadSegments()` immediately aborts all workers and refuses to write the spoofed file.
3. **Mark of the Web — `Zone.Identifier` (`applyMotw`, default ON):**
   - Immediately after `saveEnd` renames the completed file in `native-host/Program.cs`, writes the NTFS Alternate Data Stream `<destPath>:Zone.Identifier` (`[ZoneTransfer]\r\nZoneId=3\r\n`) using Win32 `CreateFileW` so Windows SmartScreen treats it as an Internet-origin download. Best-effort on non-NTFS filesystems (FAT32/exFAT).
4. **Local Windows Defender Scan (`scanWithDefender`, default OFF):**
   - Invokes `MpCmdRun.exe -Scan -ScanType 3 -File "<escapedPath>"` directly via `ProcessStartInfo` (`UseShellExecute = false`, never `cmd.exe`), auto-discovering the latest Defender Platform binary under `ProgramData\Microsoft\Windows Defender\Platform\` (fallback `Program Files\Windows Defender\`), with a 60-second timeout and proper `CommandLineToArgvW` escaping.
5. **Local SHA-256 Verification (`hashFile`):**
   - Streams the completed file through `System.Security.Cryptography.SHA256.Create()` (constant low memory even for 5GB+ files) and compares against a user-pasted hash directly in the UI.

---

## 3. Filename Sanitization & Native Host Hardening

- **Filename Sanitization (`http.js` & `Program.cs`):**
  - Basename only (splits `/` and `\`, strips `..` traversal).
  - Strips C0/C1 control characters and **Unicode invisible/bidi spoofing characters**: `[\u200B-\u200F\u202A-\u202E\u2066-\u2069]` (including RLO `U+202E`).
  - Replaces Windows-forbidden characters (`<>:"/\|?*`) with `_`; trims leading/trailing dots and spaces.
  - Prefixes `_` to Windows reserved device names: `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`.
  - Caps filenames at 180 chars and final paths at < 240 chars; auto-uniquifies collisions (` (1)`, ` (2)`…) and never overwrites existing files.
- **Native Host Path & Bounds Validation:**
  - Accepts only absolute paths on local drives (`C:\…`, `D:\…`).
  - Rejects UNC network paths (`\\server\share`), Win32 device paths (`\\?\…`, `\\.\…`), control characters, and relative paths across all commands (`validateDir`, `saveBegin`, `moveFile`, `scanFile`, `hashFile`).
  - `saveWriteAt` enforces `offset >= 0` and `offset + bytes.Length <= ExpectedBytes`; caps messages at 64 MiB and chunks at 16 MiB.
  - `resumeTempName` is strictly validated against `.sd-part-<hex>.tmp` (no path separators, no `..`).

---

## 4. Residual Risks

1. **Broad Host & Downloads Permissions:** Inherently required for automatic download capture across arbitrary websites; users should only load trusted local source code.
2. **Native Helper Disk Scope:** When installed, the helper runs under the current Windows user and can write to any local directory writable by that user. It does not claim defense against an already-present local attacker. Users who want writes strictly confined to `Downloads` can uninstall the helper via `native-host\uninstall.ps1`.
3. **Orphaned Temp Files on Hard Kill:** Abrupt power loss or forced `TerminateProcess` of `SegmentedDownloaderHost.exe` may leave `.sd-part-*.tmp` / `.meta.json` files in the destination folder (normal disconnects and cancellations clean up automatically).
4. **Large-File Resource Exhaustion:** Total file size is intentionally uncapped to support 5GB+ downloads; users should verify the probed size before starting downloads from untrusted servers.
