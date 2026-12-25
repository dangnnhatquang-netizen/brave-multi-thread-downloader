# Segmented Downloader (Local)

**A pure Manifest V3 multi-threaded (HTTP Range) download manager extension for Brave/Chromium — 100% local, zero external dependencies, no remote code. Features automatic download capture, background downloading via Offscreen Document (closing the popup or switching tabs never interrupts downloads), parallel multi-file downloads, Pause/Resume, direct disk writes via an optional Windows Native Helper, and a configurable 4-layer local file security pipeline.**

> **Native Helper (`native-host`) is optional:** You can install the extension and start using it right away. Depending on your setup, the extension supports 3 file-saving modes: **File System Access API** (via Brave flag), **Default OPFS** (works out of the box), and **Native Helper** (advanced Windows option for direct writes to a fixed folder).

---

## Table of Contents

1. [Overview & Requirements](#1-overview--requirements)
2. [Installing the Extension in Brave](#2-installing-the-extension-in-brave)
3. [Important Brave Settings](#3-important-brave-settings)
4. [Quick Comparison of the 3 Save Modes](#4-quick-comparison-of-the-3-save-modes)
5. [Quick Usage Guide](#5-quick-usage-guide)
6. [Troubleshooting](#6-troubleshooting)
7. [Testing & Project Structure](#7-testing--project-structure)

---

## 1. Overview & Requirements

- **Platform:** Brave or Chromium-based browsers (`minimum_chrome_version: "110"`, Manifest V3).
- **Automatic Download Capture:** When you click an `http://` or `https://` download link on the web, the extension cancels the browser's default download and opens the `manager.html` popup with the URL pre-filled.
- **Background Multi-Threaded Engine:** All HTTP Range downloading (`Auto (1–16)` or manual `1`–`16` connections per file with automatic step-down on HTTP `429`/`503`, up to `3` concurrent files with automatic queueing) runs inside `extension/offscreen.js`, so **closing the popup, switching tabs, or minimizing Brave will not pause or cancel downloads**.
- **3 Save Modes (depending on your configuration):**
  1. **File System Access API** (`brave://flags/#file-system-access-api`): No external script required; pick the save location once when starting a download, then write chunks directly to disk.
  2. **Default OPFS:** No flags and no `native-host` needed; downloads 100% into OPFS, then exports to your Downloads folder via `chrome.downloads.download`.
  3. **Native Helper (`native-host`) — optional advanced Windows mode:** Streams each chunk directly (`saveWriteAt`) to a pre-configured folder without re-prompting, bypasses browser download dialogs completely, and adds Pause/Resume `.meta.json`, Mark of the Web (`Zone.Identifier`), local Windows Defender scanning, and SHA-256 verification.

---

## 2. Installing the Extension in Brave

No `npm install` or build step is needed for the extension itself:

1. Open Brave and navigate to:
   ```text
   brave://extensions
   ```
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the **`extension/`** directory (the folder containing `manifest.json`, **not** the repository root).
4. Click the Extensions puzzle icon on the toolbar and **Pin** **Segmented Downloader (Local)** for quick access.
5. Whenever you update code, toggle flags, or install the Native Helper, return to `brave://extensions` and click **Reload** on the extension card.

---

## 3. Important Brave Settings

### 3.1 `brave://flags/#file-system-access-api` (Direct Chunk Writes — ~20 seconds)
Brave disables the File System Access API (`showSaveFilePicker`) by default for privacy reasons. To enable it (when using direct File System Access writes without installing an external helper):

1. Open a new tab and go to:
   ```text
   brave://flags/#file-system-access-api
   ```
2. Change **File System Access API** from **Default** (or **Disabled**) to **Enabled**.
3. Click **Relaunch** in the bottom-right corner to restart Brave.
4. Go to `brave://extensions`, click **Reload** on the extension (or reopen `manager.html`), and click **Tải ngay** (*Download now*) — the Save As dialog appears **once up front** and chunks are written directly to disk with no second prompt at 100%.

### 3.2 `brave://settings/downloads` (Downloads Settings)
Navigate to:
```text
brave://settings/downloads
```
- **Location:** Default Downloads folder used when saving in **OPFS** mode.
- **Ask where to save each file before downloading:**
  - If you use **Default OPFS** mode (without the flag above and without `native-host`), **turn this OFF**. When enabled, Brave overrides `saveAs: false` and pops up a Save As confirmation dialog again once the download finishes at 100%.

### 3.3 Security Prompts for Executable Files (`.exe`, `.msi`, `.bat`, …)
- In **OPFS** mode (exporting via `chrome.downloads.download`), Brave may show a **Keep / Discard** prompt for executable files. This is Brave's built-in Safe Browsing download protection, not an extension bug.
- In **Native Helper** mode, downloads bypass `chrome.downloads.download` and instead write a **Mark of the Web (`Zone.Identifier`)** Alternate Data Stream so Windows SmartScreen protects you when opening the file (toggleable under **Kiểm tra an toàn**).

### 3.4 `brave://settings/shields` & Brave Filters
Navigate to:
```text
brave://settings/shields
```
- If a specific site fails to probe or blocks HTTP Range requests, check whether **Brave Shields** or ad/script filters are blocking Range requests or redirects on that domain. You can lower Shields for that site or add the domain to the extension's **Bộ lọc bắt link** (*Capture Filter*).

### 3.5 `brave://extensions` (Errors & Reload)
Navigate to:
```text
brave://extensions
```
- Always click **Reload** on **Segmented Downloader (Local)** after changing flags or running `native-host\install.ps1`.
- Click **Errors** to inspect any runtime logs, or **Details** to verify **Site access** is set to **On all sites**.

---

## 4. Quick Comparison of the 3 Save Modes

| Feature | File System Access API | Default OPFS | Native Helper (`native-host`) |
|---|---|---|---|
| **Setup** | Enable `brave://flags/#file-system-access-api` → **Relaunch** | Works out of the box | Run `native-host\install.ps1` once (Windows) |
| **External script needed?** | No | No | Yes (local `.exe` compiled with built-in .NET Framework) |
| **Write path** | Pick destination once at start → write chunks directly to disk | Download 100% into OPFS → export to Downloads via `chrome.downloads.download` | Write chunks directly (`saveWriteAt`) to a configured folder, skipping OPFS |
| **Prompt after 100% completion** | None | May show Save As if *Ask where to save...* is ON (turn OFF in `brave://settings/downloads`) | Never shows browser download dialogs |
| **Extra capabilities** | Lightweight, no extra setup | Zero external components | Fixed destination folder, Pause/Resume `.meta.json`, `Zone.Identifier` MOTW, local Windows Defender scan & SHA-256 verification |

### Installing the Native Helper (Optional Advanced Mode on Windows)
Open PowerShell at the repository root and run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\install.ps1
```

Then:
1. Open `brave://extensions` → click **Reload** on the extension.
2. Open the extension popup, enter a local folder path in **Thư mục lưu file** (e.g., `D:\Downloads`) or click **Chọn…**.
3. Confirm the status line beneath the folder input displays:
   ```text
   Ghi trực tiếp (bỏ qua OPFS) vào: D:\Downloads
   ```

To uninstall the Native Helper at any time:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native-host\uninstall.ps1
```

---

## 5. Quick Usage Guide

- **Start a download:** Click any `http(s)` download link on the web (auto-filled into **URL file cần tải**) or open the toolbar popup and paste a URL → pick **Số kết nối** (**`Auto (1–16)`** by default, or any integer `1`–`16`) → click **Tải ngay** (or **Kiểm tra link** to preview filename, size, and Range support).
- **Multi-file downloads & per-file controls:** Paste additional URLs and click **Tải ngay** while earlier files are running (up to 3 concurrent active downloads; extras automatically queue). Each card has independent **Tạm dừng** (*Pause*) / **Tiếp tục** (*Resume*), **Hủy tải** (*Cancel*) / **Xóa** (*Remove*), plus **Tính SHA-256** and **So khớp SHA-256...** on completed Native Helper downloads.
- **Security Checks (`Kiểm tra an toàn` collapsible section):** Toggle each of the 4 local security layers independently (persisted in `localStorage`):
  - `warnRiskyExtensions` — Warn on executable/script extensions (`.exe`, `.msi`, `.bat`, `.ps1`, …) — **ON by default**
  - `checkMagicBytes` — Verify Magic Bytes at offset `0` / block `MZ` executables disguised as `.pdf`/`.png`/`.zip`/etc. — **ON by default**
  - `applyMotw` — Attach `Zone.Identifier` (`ZoneId=3`) for Windows SmartScreen — **ON by default**
  - `scanWithDefender` — Run local Windows Defender (`MpCmdRun.exe`) scan after completion — **OFF by default**
- **Capture Filter (`Bộ lọc bắt link` collapsible section):**
  - **Minimum file size (`Bỏ qua file nhỏ hơn`):** `Unlimited`, `1 MB`, `5 MB`, `10 MB`.
  - **Ignored domains (`Domain ngoại lệ`):** Enter one or more comma-separated domains, pick a per-domain threshold (`Tất cả`, `1MB`, `5MB`, `10MB`, `50MB`, `100MB`), and click **Xác nhận** (*Confirm*). Saved rules appear as removable chips like `github.com(1MB)` with an individual `×` button.

---

## 6. Troubleshooting

- **Still getting a Save As dialog or Keep / Discard prompt at 100%:**
  - Check the status line under **Thư mục lưu file**: if it says OPFS/Downloads instead of `Ghi trực tiếp (bỏ qua OPFS) vào: ...`, either the folder field is blank or you need to run `native-host\install.ps1` and **Reload** the extension.
  - If intentionally using **OPFS** mode, go to `brave://settings/downloads` and turn OFF **Ask where to save each file before downloading**. The **Keep / Discard** prompt on `.exe`/`.msi` files is Brave's default Safe Browsing warning for `chrome.downloads.download`.
- **Enabled `brave://flags/#file-system-access-api` but nothing changed:**
  - Flags only take effect after clicking **Relaunch** (full browser restart) and clicking **Reload** on the extension in `brave://extensions`.
- **Monitoring downloads after switching tabs or closing the popup:**
  - Downloads run inside `offscreen.html`. Reopen the extension popup at any time — it sends `GET_STATE` to immediately synchronize all active/queued/completed download cards, speeds, and ETAs.
- **SSD wear note for very large files (5GB+):**
  - **Default OPFS** mode writes the full file to browser OPFS storage (typically on `C:\`) and then copies it to Downloads (double write). For frequent multi-gigabyte downloads, use **Native Helper** pointed directly at your target drive (or **File System Access API**) to write only once directly to disk.

---

## 7. Testing & Project Structure

Run the full automated unit test suite (Node.js >= 20, zero dependencies):

```powershell
# Run all 125 unit tests
npm test
# or:
node --test "tests/*.test.js"

# Start the local HTTP Range fixture server (/file, /no-range, /blob, /sha256)
npm run serve:fixture
```

Repository layout:

```text
├── extension/
│   ├── manifest.json          # MV3 manifest (downloads, nativeMessaging, offscreen, <all_urls>)
│   ├── service-worker.js      # Auto-capture, domain/size filters, ensureOffscreenDocument(), router
│   ├── offscreen.html         # Background Offscreen Document host
│   ├── offscreen.js           # Multi-file engine (Map), Direct writeAt / OPFS, Pause/Resume, Defender scan
│   ├── manager.html           # Action Popup UI (form, download cards, security & filter panels)
│   ├── manager.css            # Vanilla CSS (light/dark mode)
│   ├── manager.js             # UI controller
│   └── lib/                   # http.js, download.js, file-writer.js, native.js, permissions.js
├── native-host/
│   ├── Program.cs             # C# Native Host (saveWriteAt, .meta.json, Zone.Identifier, Defender, SHA-256)
│   ├── build.ps1              # Compiles SegmentedDownloaderHost.exe via csc.exe
│   ├── install.ps1            # Builds + registers HKCU NativeMessagingHosts for Brave/Chrome
│   └── uninstall.ps1          # Unregisters NativeMessagingHosts
├── tests/                     # 125 unit tests + range-server.mjs
├── ARCHITECTURE.md            # System architecture & data flows
├── CONTRACT.md                # Module interfaces, message & Native Host protocols
├── SECURITY.md                # Threat model, 4-layer local security pipeline & residual risks
├── REVIEW.md                  # Automated verification summary & manual Brave checklist
└── package.json
```
