# Native Helper — Direct Write, Folder Picker, MOTW, Defender & SHA-256

Local Windows helper (C# .NET Framework, zero external dependencies) that enables Segmented Downloader to write chunks directly (`saveWriteAt`) into any user-selected local folder, manage Pause/Resume `.meta.json` files, apply Mark of the Web (`Zone.Identifier`), run local Windows Defender scans, and compute SHA-256 hashes.

This component is **optional**: without it, the extension falls back to OPFS + browser Downloads.

## Install / Uninstall / Build

```powershell
# From the repository root:
# Build + register Native Messaging Host (HKCU, no admin required)
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\install.ps1

# Rebuild SegmentedDownloaderHost.exe only
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\build.ps1

# Uninstall registry keys & host manifest
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\uninstall.ps1
```

After running `install.ps1`, open `brave://extensions` and click **Reload** on the extension.

`install.ps1` performs:
1. Compiles `Program.cs` into `SegmentedDownloaderHost.exe` using Windows' built-in .NET Framework compiler (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`).
2. Derives the pinned Extension ID from `"key"` in `extension/manifest.json` (`jgmmhhochakkojjcmabhbcbjkfocjjdi`).
3. Writes `%LOCALAPPDATA%\SegmentedDownloader\com.segmenteddownloader.host.json` restricting `allowed_origins` strictly to that Extension ID.
4. Registers both `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.segmenteddownloader.host` (read by Brave on Windows) and `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.segmenteddownloader.host`.

If you move the project directory, re-run `install.ps1` to update the executable path in the manifest.

## Protocol (v0.4.0)

Standard Chrome Native Messaging framing over stdin/stdout: 4-byte little-endian length prefix + UTF-8 JSON payload. Every request carries an integer `id`; the helper responds with `{ id, ok: true, ... }` or `{ id, ok: false, error }`.

| `type` | Input | Output / Behavior |
|---|---|---|
| `ping` | — | `{ hostVersion, platform: "win32" }` |
| `validateDir` | `destDir` | Validates/creates/tests write access; `{ destDir, destDirExists }` |
| `pickFolder` | `initial?` | Opens Windows `FolderBrowserDialog`; `{ cancelled, destDir? }` |
| `saveBegin` | `destDir`, `filename`, `totalBytes`, `randomAccess?`, `resumeTempName?` | Opens new `.sd-part-<guid>.tmp` or reopens existing temp file on resume; `{ transferId, destDir, filename, tempName }` |
| `saveWriteAt` | `transferId`, `offset`, `data` (base64), `meta?` | Thread-safe `Seek(offset)` + write with bounds validation; `{ offset, writtenBytes, fileLength }` |
| `saveChunk` | `transferId`, `data` (base64) | Legacy sequential append; `{ receivedBytes }` |
| `saveMeta` | `transferId` or `{ destDir, tempName }`, `meta` | Writes `.meta.json` beside the temp file; `{ metaPath }` |
| `savePause` | `transferId`, `meta?` | Flushes/closes stream without deleting `.tmp` or `.meta.json`; `{ paused: true, tempName, metaPath }` |
| `saveEnd` | `transferId`, `applyMotw?` (default `true`) | Verifies size, closes stream, moves to unique destination (` (1)`…), writes `:Zone.Identifier` if `applyMotw`, deletes `.meta.json`; `{ path, filename, bytes, motwApplied }` |
| `saveAbort` | `transferId` or `{ destDir, tempName }` | Closes stream and deletes both `.tmp` and `.meta.json`; `{}` |
| `moveFile` | `sourcePath`, `destDir`, `filename?` | Moves a finished local file into `destDir`; `{ path, filename, bytes }` |
| `scanFile` | `path` | Runs `MpCmdRun.exe -Scan -ScanType 3 -File "<path>"` (60s timeout, no `cmd.exe`); `{ status, exitCode, message }` |
| `hashFile` | `path` | Streams file through `SHA256`; `{ sha256, bytes }` |

## Security Boundaries

- **Offline & local only:** No network access, no shell execution (`cmd.exe`/`powershell.exe`), no background service, no autostart, no auto-updater.
- **Strict path validation:** Only absolute paths on local drives are accepted; UNC paths (`\\server\share`), device paths (`\\?\…`), and relative paths are rejected.
- **Filename hardening:** Basename-only, strips C0/C1 + Unicode invisible/bidi spoofing characters (`U+200B`–`U+200F`, `U+202A`–`U+202E`, `U+2066`–`U+2069`), blocks Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`), caps length at 180 chars, and never overwrites existing files.
