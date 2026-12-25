/**
 * Controller UI của manager.html — Action Popup / Tab quản lý (Manifest V3).
 *
 * - Toàn bộ logic tải HTTP Range, ghi file (Direct `writeAt` qua Native Helper hoặc OPFS
 *   fallback) và Pause/Resume chạy ngầm trong `offscreen.js`. Đóng popup hoặc chuyển tab
 *   không làm gián đoạn quá trình tải.
 * - Khi mở popup: gửi `GET_STATE` để đồng bộ ngay danh sách tiến độ thực tế.
 * - Các nút Tải ngay, Tạm dừng, Tiếp tục, Hủy tải chỉ gửi message sang `service-worker.js`
 *   → `offscreen.js`.
 * - Quản lý cài đặt lọc bắt link thông minh (`minCaptureSizeBytes`, `ignoredDomains`) trong
 *   `localStorage` và đồng bộ xuống `service-worker.js` qua `UPDATE_CAPTURE_SETTINGS`.
 * - Không `innerHTML`; toàn bộ nội dung động đi qua `textContent`.
 */

import {
  validateHttpUrl,
  normalizeThreads,
  chooseAutoThreads,
  chooseChunkSize,
  sanitizeFilename,
  isDangerousExtension,
  getFileExtension,
} from './lib/http.js';
import { isOpfsSupported, createDownloadId } from './lib/file-writer.js';
import { assertRequiredPermissions } from './lib/permissions.js';
import {
  detectNativeHost,
  validateNativeDir,
  pickNativeFolder,
  hashNativeFile,
} from './lib/native.js';

const DEFAULT_FILENAME = 'download.bin';
const MAX_ERROR_LENGTH = 240;
const DEST_STORAGE_KEY = 'segmentedDownloader.destDir';
const MIN_SIZE_STORAGE_KEY = 'segmentedDownloader.minCaptureSizeBytes';
const IGNORED_DOMAINS_STORAGE_KEY = 'segmentedDownloader.ignoredDomains';
const DOMAIN_RULES_STORAGE_KEY = 'segmentedDownloader.domainRules';
const SECURITY_OPTIONS_STORAGE_KEY = 'segmentedDownloader.securityOptions';
const NATIVE_DIRECT_ENGINE_STORAGE_KEY = 'segmentedDownloader.nativeDirectEngine';
const HISTORY_STORAGE_KEY = 'segmentedDownloader.history.v1';
const HISTORY_LIMIT = 50;

const DEFAULT_SECURITY_OPTIONS = {
  warnRiskyExtensions: true,
  checkMagicBytes: true,
  applyMotw: true,
  scanWithDefender: false,
};

const NATIVE_UNAVAILABLE_MESSAGE =
  'Chưa cài native helper — file sẽ tải qua OPFS rồi lưu vào Downloads mặc định. Chạy native-host\\install.ps1 (một lần) để ghi thẳng vào thư mục bạn chọn.';
const OPFS_MISSING_MESSAGE =
  'Trình duyệt không hỗ trợ OPFS; hãy chọn thư mục đích với native helper để tải đa kết nối.';
const PERMISSION_FALLBACK_MESSAGE =
  'Extension chưa được cấp đủ quyền bắt buộc. Hãy mở brave://extensions → "Segmented Downloader (Local)" → "Chi tiết" để bật quyền, hoặc xóa và cài lại extension, rồi tải lại tab này.';

const INVALID_URL_MESSAGE = 'Link không hợp lệ. Chỉ hỗ trợ URL http:// hoặc https://.';
const MANUAL_HINT =
  'Dán URL, chọn thư mục lưu và số kết nối rồi bấm "Tải ngay" (đóng popup vẫn tiếp tục tải).';
const CAPTURED_HINT =
  'Đã bắt link từ trang web. Chọn thư mục lưu và số kết nối rồi bấm "Tải ngay".';

const ui = {
  url: document.getElementById('url'),
  dangerWarning: document.getElementById('danger-warning'),
  threads: document.getElementById('threads'),
  sendCookies: document.getElementById('send-cookies'),
  nativeDirectEngine: document.getElementById('native-direct-engine'),
  nativeDirectHint: document.getElementById('native-direct-hint'),
  optWarnRisky: document.getElementById('opt-warn-risky'),
  optCheckMagic: document.getElementById('opt-check-magic'),
  optApplyMotw: document.getElementById('opt-apply-motw'),
  optScanDefender: document.getElementById('opt-scan-defender'),
  destDir: document.getElementById('dest-dir'),
  pickFolder: document.getElementById('pick-folder-button'),
  nativeStatus: document.getElementById('native-status'),
  destError: document.getElementById('dest-error'),
  check: document.getElementById('check-button'),
  start: document.getElementById('start-button'),
  fileInfo: document.getElementById('file-info'),
  fileName: document.getElementById('file-name'),
  fileSize: document.getElementById('file-size'),
  rangeStatus: document.getElementById('range-status'),
  chunkInfo: document.getElementById('chunk-info'),
  downloadsList: document.getElementById('downloads-list'),
  minCaptureSize: document.getElementById('min-capture-size'),
  ignoredDomains: document.getElementById('ignored-domains'),
  domainRuleSize: document.getElementById('domain-rule-size'),
  addDomainRuleBtn: document.getElementById('add-domain-rule-button'),
  domainRulesList: document.getElementById('domain-rules-list'),
  status: document.getElementById('status'),
  error: document.getElementById('error'),
  notice: document.getElementById('notice'),
};

const state = {
  permissionsOk: false,
  opfsOk: false,
  nativeAvailable: false,
  defaultDownloadsDir: '',
  destDir: '',
  probing: false,
  preparing: false,
  captured: false,
  nameHint: null,
  probeUrl: '',
  probeCookies: true,
  probe: null,
  /** @type {Array<{domain: string, maxBytes: number}>} */
  domainRules: [],
  /** @type {Map<string, any>} */
  tasks: new Map(),
};

const cardNodes = new Map();

// ---------------------------------------------------------------------------
// Giao tiếp với Service Worker <-> Offscreen
// ---------------------------------------------------------------------------

function sendCommand(type, payload = {}) {
  return new Promise((resolve, reject) => {
    const runtime = globalThis.chrome && globalThis.chrome.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') {
      reject(new Error('Trình duyệt thiếu chrome.runtime.sendMessage.'));
      return;
    }
    try {
      runtime.sendMessage({ target: 'service-worker', type, payload }, (response) => {
        const lastError = runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message || 'Không gửi được lệnh tới extension.'));
          return;
        }
        resolve(response || { ok: false, error: 'Không nhận được phản hồi.' });
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers format / localStorage
// ---------------------------------------------------------------------------

function safeDetail(error, fallback = '') {
  let raw = '';
  if (error && typeof error.message === 'string') raw = error.message.trim();
  else if (typeof error === 'string') raw = error.trim();
  if (!raw) return fallback;
  let cleaned = raw.replace(
    /\b(?:https?:\/\/(?:[A-Za-z0-9]|\[[0-9a-fA-F:]+\])[^\s"'<>]*|(?:blob|data|chrome-extension|file|ftp):[^\s"'<>]+)/gi,
    '[URL]',
  );
  cleaned = cleaned.replace(/\s+/g, ' ').trim().replace(/[.!?;]+$/, '');
  if (cleaned.length > MAX_ERROR_LENGTH) cleaned = `${cleaned.slice(0, MAX_ERROR_LENGTH)}…`;
  return cleaned || fallback;
}

function setStatus(text) {
  ui.status.textContent = text;
}

function showError(message) {
  ui.error.textContent = message;
  ui.error.hidden = false;
}

function clearError() {
  ui.error.textContent = '';
  ui.error.hidden = true;
}

function showNotice(text) {
  ui.notice.textContent = text || '';
  ui.notice.hidden = !text;
}

function clearNotice() {
  ui.notice.textContent = '';
  ui.notice.hidden = true;
}

function showDestError(text) {
  ui.destError.textContent = text || '';
  ui.destError.hidden = !text;
}

function clearDestError() {
  ui.destError.textContent = '';
  ui.destError.hidden = true;
}

function readStorage(key, fallback = '') {
  try {
    const value = globalThis.localStorage && globalThis.localStorage.getItem(key);
    return typeof value === 'string' ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (!globalThis.localStorage) return;
    if (value) globalThis.localStorage.setItem(key, String(value));
    else globalThis.localStorage.removeItem(key);
  } catch {
    // best-effort
  }
}

function formatBytes(bytes, digits = null) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let index = -1;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  let decimals;
  if (digits !== null) decimals = digits;
  else if (value >= 100) decimals = 0;
  else if (value >= 10) decimals = 1;
  else decimals = 2;
  return `${value.toFixed(decimals)} ${units[index]}`;
}

function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  if (bytesPerSecond < 1024) return `${Math.max(1, Math.round(bytesPerSecond))} B/s`;
  const units = ['KiB/s', 'MiB/s', 'GiB/s'];
  let value = bytesPerSecond / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const decimals = value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[index]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds === 0) return '0 giây';
  const whole = Math.round(seconds);
  if (whole < 60) return `${Math.max(1, whole)} giây`;
  if (whole < 3600) {
    const minutes = Math.floor(whole / 60);
    return `${minutes} phút ${whole % 60} giây`;
  }
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return `${hours} giờ ${minutes} phút`;
}

function badgeLabelForStatus(status) {
  switch (status) {
    case 'queued':
      return 'Hàng đợi';
    case 'probing':
      return 'Kiểm tra';
    case 'downloading':
      return 'Đang tải';
    case 'paused':
      return 'Tạm dừng';
    case 'exporting':
      return 'Đang lưu';
    case 'completed':
      return 'Hoàn tất';
    case 'cancelled':
      return 'Đã hủy';
    case 'error':
      return 'Lỗi';
    default:
      return status || '—';
  }
}

// ---------------------------------------------------------------------------
// Native Helper destination & Capture settings
// ---------------------------------------------------------------------------

/** Thư mục đích hiệu lực cho Native Host: ưu tiên thư mục người dùng chọn, nếu trống dùng Downloads mặc định của Windows để vẫn ghi trực tiếp không qua OPFS. */
function getEffectiveNativeDestDir() {
  if (!state.nativeAvailable) return '';
  return state.destDir || state.defaultDownloadsDir || '';
}

function updateNativeStatus() {
  if (!state.nativeAvailable) {
    ui.nativeStatus.textContent = NATIVE_UNAVAILABLE_MESSAGE;
    return;
  }
  if (state.destDir) {
    ui.nativeStatus.textContent = `Ghi trực tiếp qua Native Helper (không qua OPFS) vào: ${state.destDir}`;
  } else if (state.defaultDownloadsDir) {
    ui.nativeStatus.textContent = `Ghi trực tiếp qua Native Helper (không qua OPFS) vào: ${state.defaultDownloadsDir} (mặc định)`;
  } else {
    ui.nativeStatus.textContent = 'Để trống = dùng OPFS tạm rồi lưu vào thư mục Downloads mặc định.';
  }
}

async function syncDestFromField() {
  if (!state.nativeAvailable) return true;
  const raw = ui.destDir.value.trim();
  if (raw === state.destDir) {
    clearDestError();
    updateNativeStatus();
    return true;
  }
  if (raw === '') {
    state.destDir = '';
    ui.destDir.value = '';
    writeStorage(DEST_STORAGE_KEY, '');
    clearDestError();
    updateNativeStatus();
    return true;
  }
  try {
    const checked = await validateNativeDir(raw);
    state.destDir = checked.destDir || '';
    ui.destDir.value = state.destDir;
    writeStorage(DEST_STORAGE_KEY, state.destDir);
    clearDestError();
    updateNativeStatus();
    return true;
  } catch (error) {
    showDestError(
      `Thư mục lưu không dùng được: ${safeDetail(error, 'không rõ lý do')}. Hãy sửa đường dẫn hoặc để trống để dùng thư mục Downloads.`,
    );
    updateNativeStatus();
    return false;
  }
}

async function initNativeDestination() {
  clearDestError();
  ui.nativeStatus.textContent = 'Đang kiểm tra native helper...';
  ui.destDir.disabled = true;
  ui.pickFolder.disabled = true;

  const status = await detectNativeHost();
  state.nativeAvailable = status.available === true;
  state.defaultDownloadsDir = status.defaultDownloadsDir || '';
  if (!state.nativeAvailable) {
    state.destDir = '';
    state.defaultDownloadsDir = '';
    ui.destDir.value = '';
    updateNativeStatus();
    return;
  }

  const saved = readStorage(DEST_STORAGE_KEY, '').trim();
  if (saved) {
    try {
      const checked = await validateNativeDir(saved);
      state.destDir = checked.destDir || '';
      ui.destDir.value = state.destDir;
      if (state.destDir !== saved) writeStorage(DEST_STORAGE_KEY, state.destDir);
    } catch (error) {
      state.destDir = '';
      ui.destDir.value = '';
      writeStorage(DEST_STORAGE_KEY, '');
      showDestError(
        `Thư mục đã lưu trước đây không dùng được: ${safeDetail(error, 'không rõ lý do')}.`,
      );
    }
  } else {
    state.destDir = '';
    ui.destDir.value = '';
  }

  ui.destDir.disabled = false;
  ui.pickFolder.disabled = false;
  updateNativeStatus();
  syncControls();
}

async function pickDestination() {
  if (!state.nativeAvailable || state.preparing) return;
  clearDestError();
  state.preparing = true;
  syncControls();
  try {
    const picked = await pickNativeFolder(ui.destDir.value.trim());
    if (!picked.cancelled && picked.destDir) {
      state.destDir = picked.destDir;
      ui.destDir.value = picked.destDir;
      writeStorage(DEST_STORAGE_KEY, picked.destDir);
      updateNativeStatus();
    }
  } catch (error) {
    showDestError(
      `Không chọn được thư mục: ${safeDetail(error, 'không rõ lý do')}.`,
    );
  } finally {
    state.preparing = false;
    syncControls();
  }
}

function normalizeDomainInput(entry) {
  if (typeof entry !== 'string') return '';
  let host = entry.trim().toLowerCase();
  if (!host) return '';
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return host.replace(/^[*]+\./, '').replace(/^\.+|\.+$/g, '').split('/')[0].split(':')[0];
}

function formatRuleSizeLabel(maxBytes) {
  const bytes = Number(maxBytes) || 0;
  if (bytes <= 0) return 'Tất cả';
  const mb = bytes / (1024 * 1024);
  if (Number.isInteger(mb)) return `${mb}MB`;
  return `${mb.toFixed(1)}MB`;
}

function renderDomainRules() {
  if (!ui.domainRulesList) return;
  ui.domainRulesList.replaceChildren();
  if (state.domainRules.length === 0) {
    ui.domainRulesList.hidden = true;
    return;
  }
  ui.domainRulesList.hidden = false;
  for (const rule of state.domainRules) {
    const chip = document.createElement('span');
    chip.className = 'domain-chip';

    const label = document.createElement('span');
    label.className = 'domain-chip-label';
    label.textContent = `${rule.domain}(${formatRuleSizeLabel(rule.maxBytes)})`;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'domain-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.title = `Xóa ${rule.domain}`;
    removeBtn.setAttribute('aria-label', `Xóa ${rule.domain}`);
    removeBtn.addEventListener('click', () => {
      state.domainRules = state.domainRules.filter((item) => item.domain !== rule.domain);
      renderDomainRules();
      void syncCaptureSettingsToSw();
    });

    chip.append(label, removeBtn);
    ui.domainRulesList.appendChild(chip);
  }
}

async function handleAddDomainRules() {
  if (!ui.ignoredDomains) return;
  const raw = ui.ignoredDomains.value.trim();
  if (!raw) return;

  const maxBytes = ui.domainRuleSize ? Number(ui.domainRuleSize.value) || 0 : 0;
  const parts = raw.split(/[\s,;]+/);
  const byDomain = new Map(state.domainRules.map((r) => [r.domain, r]));
  let added = 0;

  for (const part of parts) {
    const domain = normalizeDomainInput(part);
    if (!domain) continue;
    byDomain.set(domain, { domain, maxBytes });
    added += 1;
  }

  if (added === 0) return;
  state.domainRules = Array.from(byDomain.values());
  ui.ignoredDomains.value = '';
  renderDomainRules();
  await syncCaptureSettingsToSw();
}

async function syncCaptureSettingsToSw() {
  const minBytes = ui.minCaptureSize ? Number(ui.minCaptureSize.value) || 0 : 0;
  writeStorage(MIN_SIZE_STORAGE_KEY, minBytes > 0 ? String(minBytes) : '');
  writeStorage(
    DOMAIN_RULES_STORAGE_KEY,
    state.domainRules.length > 0 ? JSON.stringify(state.domainRules) : '',
  );
  // Xóa key cũ sau khi đã lưu dạng domainRules.
  writeStorage(IGNORED_DOMAINS_STORAGE_KEY, '');
  try {
    await sendCommand('UPDATE_CAPTURE_SETTINGS', {
      minCaptureSizeBytes: minBytes,
      ignoredDomains: [],
      domainRules: state.domainRules,
    });
  } catch {
    // best-effort
  }
}

async function initCaptureSettings() {
  const savedMin = readStorage(MIN_SIZE_STORAGE_KEY, '0');
  if (ui.minCaptureSize) {
    const valid = Array.from(ui.minCaptureSize.options).some((opt) => opt.value === savedMin);
    ui.minCaptureSize.value = valid ? savedMin : '0';
  }

  let rules = [];
  const savedRulesJson = readStorage(DOMAIN_RULES_STORAGE_KEY, '');
  if (savedRulesJson) {
    try {
      const parsed = JSON.parse(savedRulesJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const domain = normalizeDomainInput(item && item.domain);
          if (!domain) continue;
          const maxBytes = Number.isFinite(Number(item.maxBytes)) && Number(item.maxBytes) > 0
            ? Math.floor(Number(item.maxBytes))
            : 0;
          rules.push({ domain, maxBytes });
        }
      }
    } catch {
      rules = [];
    }
  } else {
    // Tự động chuyển dữ liệu cũ (chuỗi phân tách bởi dấu phẩy) nếu có.
    const legacy = readStorage(IGNORED_DOMAINS_STORAGE_KEY, '');
    if (legacy) {
      for (const part of legacy.split(/[\s,;]+/)) {
        const domain = normalizeDomainInput(part);
        if (domain) rules.push({ domain, maxBytes: 0 });
      }
    }
  }

  state.domainRules = rules;
  renderDomainRules();
  await syncCaptureSettingsToSw();
}

// ---------------------------------------------------------------------------
// Điều khiển form & thông tin probe
// ---------------------------------------------------------------------------

function syncControls() {
  const busy = state.probing || state.preparing;
  ui.url.disabled = busy;
  ui.threads.disabled = busy;
  ui.sendCookies.disabled = busy;
  ui.destDir.disabled = busy || !state.nativeAvailable;
  ui.pickFolder.disabled = busy || !state.nativeAvailable;
  if (ui.nativeDirectEngine) {
    ui.nativeDirectEngine.disabled = busy || !state.nativeAvailable;
  }
  if (ui.nativeDirectHint) {
    ui.nativeDirectHint.textContent = state.nativeAvailable
      ? 'Bật: Native Host tự mở tới 16 socket TCP độc lập và ghi thẳng ra đĩa (tốc độ cao kiểu NDM/IDM). Tắt: tải qua trình duyệt như cũ.'
      : 'Cần cài Native Host để bật chế độ này (hiện đang dùng OPFS của trình duyệt).';
  }
  ui.check.disabled = busy || !state.permissionsOk;
  ui.start.disabled = busy || !state.permissionsOk;
}

function resolveSuggestedName() {
  const probeName = state.probe?.filename ? sanitizeFilename(state.probe.filename) : '';
  if (probeName && probeName !== DEFAULT_FILENAME) return probeName;
  const hint = state.nameHint ? sanitizeFilename(state.nameHint) : '';
  if (hint && hint !== DEFAULT_FILENAME) return hint;
  const rawUrl = ui.url && typeof ui.url.value === 'string' ? ui.url.value.trim() : '';
  if (rawUrl) {
    try {
      const segs = new URL(rawUrl).pathname.split('/').filter(Boolean);
      if (segs.length > 0) {
        const last = decodeURIComponent(segs[segs.length - 1]);
        const clean = sanitizeFilename(last, '');
        if (clean && clean !== DEFAULT_FILENAME) return clean;
      }
    } catch {
      // ignore invalid URL while typing
    }
  }
  return DEFAULT_FILENAME;
}

function getSecurityOptionsFromUi() {
  return {
    warnRiskyExtensions: ui.optWarnRisky ? ui.optWarnRisky.checked : DEFAULT_SECURITY_OPTIONS.warnRiskyExtensions,
    checkMagicBytes: ui.optCheckMagic ? ui.optCheckMagic.checked : DEFAULT_SECURITY_OPTIONS.checkMagicBytes,
    applyMotw: ui.optApplyMotw ? ui.optApplyMotw.checked : DEFAULT_SECURITY_OPTIONS.applyMotw,
    scanWithDefender: ui.optScanDefender ? ui.optScanDefender.checked : DEFAULT_SECURITY_OPTIONS.scanWithDefender,
  };
}

function saveSecurityOptions() {
  const opts = getSecurityOptionsFromUi();
  writeStorage(SECURITY_OPTIONS_STORAGE_KEY, JSON.stringify(opts));
  updateDangerWarning();
  return opts;
}

function initSecurityOptions() {
  let saved = null;
  try {
    const raw = readStorage(SECURITY_OPTIONS_STORAGE_KEY, '');
    if (raw) saved = JSON.parse(raw);
  } catch {
    saved = null;
  }
  const opts = {
    warnRiskyExtensions:
      saved && typeof saved.warnRiskyExtensions === 'boolean'
        ? saved.warnRiskyExtensions
        : DEFAULT_SECURITY_OPTIONS.warnRiskyExtensions,
    checkMagicBytes:
      saved && typeof saved.checkMagicBytes === 'boolean'
        ? saved.checkMagicBytes
        : DEFAULT_SECURITY_OPTIONS.checkMagicBytes,
    applyMotw:
      saved && typeof saved.applyMotw === 'boolean'
        ? saved.applyMotw
        : DEFAULT_SECURITY_OPTIONS.applyMotw,
    scanWithDefender:
      saved && typeof saved.scanWithDefender === 'boolean'
        ? saved.scanWithDefender
        : DEFAULT_SECURITY_OPTIONS.scanWithDefender,
  };
  if (ui.optWarnRisky) ui.optWarnRisky.checked = opts.warnRiskyExtensions;
  if (ui.optCheckMagic) ui.optCheckMagic.checked = opts.checkMagicBytes;
  if (ui.optApplyMotw) ui.optApplyMotw.checked = opts.applyMotw;
  if (ui.optScanDefender) ui.optScanDefender.checked = opts.scanWithDefender;
}

/** Hiển thị badge cảnh báo ngay khi phát hiện đuôi thực thi/script nguy hiểm (nếu bật). */
function updateDangerWarning() {
  if (!ui.dangerWarning) return;
  const opts = getSecurityOptionsFromUi();
  if (!opts.warnRiskyExtensions) {
    ui.dangerWarning.textContent = '';
    ui.dangerWarning.hidden = true;
    return;
  }
  const candidate = resolveSuggestedName();
  if (isDangerousExtension(candidate)) {
    const ext = getFileExtension(candidate);
    ui.dangerWarning.textContent = `Cảnh báo tệp thực thi (${ext}): Chỉ tải và chạy nếu bạn thực sự tin tưởng nguồn gốc file này.`;
    ui.dangerWarning.hidden = false;
  } else {
    ui.dangerWarning.textContent = '';
    ui.dangerWarning.hidden = true;
  }
}

function describeChunks(totalBytes, rawThreads, supportsRanges = true) {
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) return '—';
  const isAuto = rawThreads === 'auto';
  const safeThreads = isAuto
    ? chooseAutoThreads(total, supportsRanges)
    : normalizeThreads(rawThreads);
  const chunkSize = chooseChunkSize(total, safeThreads);
  const chunkCount = Math.max(1, Math.ceil(total / chunkSize));
  const prefix = isAuto ? `Auto (${safeThreads} kết nối)` : `${safeThreads} kết nối song song`;
  return `${prefix} · ${chunkCount} đoạn · mỗi đoạn ${formatBytes(chunkSize)}`;
}

function renderProbeInfo() {
  const probe = state.probe;
  if (!probe) {
    ui.fileInfo.hidden = true;
    return;
  }
  ui.fileName.textContent = resolveSuggestedName();
  ui.fileSize.textContent = formatBytes(Number(probe.totalBytes));
  ui.rangeStatus.textContent =
    probe.supportsRanges === true
      ? 'Có hỗ trợ (HTTP Range)'
      : 'Không hỗ trợ (server không chia đoạn)';
  ui.chunkInfo.textContent = describeChunks(
    probe.totalBytes,
    ui.threads.value,
    probe.supportsRanges === true,
  );
  ui.fileInfo.hidden = false;
}

// ---------------------------------------------------------------------------
// Render danh sách thẻ tiến độ (mỗi file 1 thẻ, có Tạm dừng / Tiếp tục / Hủy tải)
// ---------------------------------------------------------------------------

function createTaskCard(downloadId) {
  const article = document.createElement('article');
  article.className = 'card progress-card';
  article.dataset.downloadId = downloadId;

  const head = document.createElement('div');
  head.className = 'section-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'task-title-wrap';

  const filenameEl = document.createElement('h2');
  filenameEl.className = 'task-filename';

  const substatusEl = document.createElement('p');
  substatusEl.className = 'task-substatus';

  const badgeEl = document.createElement('span');
  badgeEl.className = 'task-badge';

  const statusTextEl = document.createElement('span');

  substatusEl.append(badgeEl, statusTextEl);
  titleWrap.append(filenameEl, substatusEl);

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'task-actions';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn btn-secondary btn-compact';
  toggleBtn.hidden = true;
  toggleBtn.addEventListener('click', () => {
    const task = state.tasks.get(downloadId);
    if (!task) return;
    if (task.canPause) void pauseTask(downloadId);
    else if (task.canResume) void resumeTask(downloadId);
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-danger btn-compact';
  cancelBtn.addEventListener('click', () => {
    const task = state.tasks.get(downloadId);
    if (!task) return;
    if (task.canCancel) void cancelTask(downloadId);
    else void removeTask(downloadId);
  });

  actionsWrap.append(toggleBtn, cancelBtn);
  head.append(titleWrap, actionsWrap);

  const progressRow = document.createElement('div');
  progressRow.className = 'progress-row';

  const progressEl = document.createElement('progress');
  progressEl.max = 100;
  progressEl.value = 0;

  const percentEl = document.createElement('p');
  percentEl.className = 'percent';
  percentEl.textContent = '0%';

  progressRow.append(progressEl, percentEl);

  const metrics = document.createElement('dl');
  metrics.className = 'metrics';

  const makeMetric = (label) => {
    const wrap = document.createElement('div');
    wrap.className = 'metric';
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = '—';
    wrap.append(dt, dd);
    return { wrap, dd };
  };

  const downloadedMetric = makeMetric('Đã tải');
  const speedMetric = makeMetric('Tốc độ');
  const etaMetric = makeMetric('Còn lại');
  metrics.append(downloadedMetric.wrap, speedMetric.wrap, etaMetric.wrap);

  const errorEl = document.createElement('p');
  errorEl.className = 'task-error';
  errorEl.hidden = true;

  // Khối kiểm tra bảo mật sau khi tải xong (Defender + SHA-256 cục bộ).
  const securityWrap = document.createElement('div');
  securityWrap.className = 'task-security';
  securityWrap.hidden = true;

  const scanLine = document.createElement('p');
  scanLine.className = 'task-scan-line';
  scanLine.hidden = true;

  const hashRow = document.createElement('div');
  hashRow.className = 'task-hash-row';

  const hashBtn = document.createElement('button');
  hashBtn.type = 'button';
  hashBtn.className = 'btn btn-secondary btn-compact';
  hashBtn.textContent = 'Tính SHA-256';

  const hashInput = document.createElement('input');
  hashInput.type = 'text';
  hashInput.className = 'task-hash-input';
  hashInput.placeholder = 'So khớp SHA-256...';
  hashInput.autocomplete = 'off';
  hashInput.spellcheck = false;

  const hashMatchBadge = document.createElement('span');
  hashMatchBadge.className = 'task-hash-match';
  hashMatchBadge.hidden = true;

  const hashValueEl = document.createElement('p');
  hashValueEl.className = 'task-hash-value';
  hashValueEl.hidden = true;

  let computedHash = '';
  const updateHashMatch = () => {
    const expected = hashInput.value.replace(/\s+/g, '').toLowerCase();
    if (!computedHash || !expected) {
      hashMatchBadge.hidden = true;
      return;
    }
    hashMatchBadge.hidden = false;
    if (computedHash === expected) {
      hashMatchBadge.textContent = 'Khớp';
      hashMatchBadge.className = 'task-hash-match task-hash-match--ok';
    } else {
      hashMatchBadge.textContent = 'Không khớp';
      hashMatchBadge.className = 'task-hash-match task-hash-match--bad';
    }
  };

  hashInput.addEventListener('input', updateHashMatch);

  hashBtn.addEventListener('click', async () => {
    const task = state.tasks.get(downloadId);
    if (!task || !task.savedPath) return;
    hashBtn.disabled = true;
    hashBtn.textContent = 'Đang tính...';
    try {
      const res = await hashNativeFile(task.savedPath);
      computedHash = (res.sha256 || '').toLowerCase();
      hashValueEl.textContent = `SHA-256: ${computedHash}`;
      hashValueEl.hidden = !computedHash;
      updateHashMatch();
    } catch (err) {
      hashValueEl.textContent = `Lỗi tính SHA-256: ${safeDetail(err, 'không rõ')}`;
      hashValueEl.hidden = false;
    } finally {
      hashBtn.disabled = false;
      hashBtn.textContent = 'Tính SHA-256';
    }
  });

  hashRow.append(hashBtn, hashInput, hashMatchBadge);
  securityWrap.append(scanLine, hashRow, hashValueEl);

  article.append(head, progressRow, metrics, errorEl, securityWrap);

  return {
    root: article,
    filenameEl,
    badgeEl,
    statusTextEl,
    toggleBtn,
    cancelBtn,
    progressEl,
    percentEl,
    downloadedEl: downloadedMetric.dd,
    speedEl: speedMetric.dd,
    etaEl: etaMetric.dd,
    errorEl,
    securityWrap,
    scanLine,
    hashRow,
  };
}

function updateTaskCard(nodes, task) {
  nodes.filenameEl.textContent = task.filename || DEFAULT_FILENAME;
  nodes.badgeEl.textContent = badgeLabelForStatus(task.status);
  nodes.badgeEl.className = `task-badge task-badge--${task.status || 'queued'}`;
  nodes.statusTextEl.textContent = task.statusText || '';

  const downloaded = Number(task.downloadedBytes) || 0;
  const total = Number(task.totalBytes) || 0;
  const percent = Number.isFinite(task.percent)
    ? Math.min(100, Math.max(0, task.percent))
    : total > 0
      ? Math.min(100, (downloaded / total) * 100)
      : 0;

  nodes.progressEl.value = percent;
  nodes.percentEl.textContent = `${Math.floor(percent)}%`;
  nodes.downloadedEl.textContent =
    total > 0
      ? `${formatBytes(downloaded)} / ${formatBytes(total)}`
      : downloaded > 0
        ? formatBytes(downloaded)
        : '—';
  nodes.speedEl.textContent =
    task.status === 'downloading' ? formatSpeed(Number(task.speedBytesPerSec)) : '—';
  nodes.etaEl.textContent =
    task.status === 'downloading' && task.etaSeconds !== null && task.etaSeconds !== undefined
      ? formatEta(Number(task.etaSeconds))
      : '—';

  if (task.canPause) {
    nodes.toggleBtn.hidden = false;
    nodes.toggleBtn.textContent = 'Tạm dừng';
    nodes.toggleBtn.className = 'btn btn-secondary btn-compact';
    nodes.toggleBtn.disabled = false;
  } else if (task.canResume) {
    nodes.toggleBtn.hidden = false;
    nodes.toggleBtn.textContent = 'Tiếp tục';
    nodes.toggleBtn.className = 'btn btn-primary btn-compact';
    nodes.toggleBtn.disabled = false;
  } else {
    nodes.toggleBtn.hidden = true;
  }

  if (task.canCancel) {
    nodes.cancelBtn.textContent = 'Hủy tải';
    nodes.cancelBtn.className = 'btn btn-danger btn-compact';
    nodes.cancelBtn.disabled = false;
  } else {
    nodes.cancelBtn.textContent = 'Xóa';
    nodes.cancelBtn.className = 'btn btn-secondary btn-compact';
    nodes.cancelBtn.disabled = false;
  }

  if (task.error) {
    nodes.errorEl.textContent = task.error;
    nodes.errorEl.hidden = false;
  } else {
    nodes.errorEl.textContent = '';
    nodes.errorEl.hidden = true;
  }

  // Hiển thị kết quả Defender & công cụ SHA-256 cho file đã lưu trực tiếp qua native helper.
  const hasScanInfo = Boolean(task.scanStatus && task.scanMessage);
  const canHash = task.status === 'completed' && Boolean(task.savedPath);
  if (hasScanInfo || canHash) {
    nodes.securityWrap.hidden = false;
    if (hasScanInfo) {
      nodes.scanLine.hidden = false;
      nodes.scanLine.textContent = task.scanMessage;
      nodes.scanLine.className = `task-scan-line task-scan-line--${task.scanStatus}`;
    } else {
      nodes.scanLine.hidden = true;
    }
    nodes.hashRow.hidden = !canHash;
  } else {
    nodes.securityWrap.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Lịch sử tải: ghi các lượt đã hoàn tất (kể cả khi popup đóng, qua snapshot
// GET_STATE/DOWNLOAD_PROGRESS từ offscreen) và hiển thị ngay trong popup.
// Chỉ giữ metadata cục bộ: tên, dung lượng, thời gian, nơi lưu; không lưu URL/cookie.
// ---------------------------------------------------------------------------

function readHistory() {
  const raw = readStorage(HISTORY_STORAGE_KEY, '');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === 'object') : [];
  } catch {
    return [];
  }
}

function writeHistory(records) {
  writeStorage(HISTORY_STORAGE_KEY, JSON.stringify((Array.isArray(records) ? records : []).slice(0, HISTORY_LIMIT)));
}

function formatHistoryDateTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleString('vi-VN');
  } catch {
    return '—';
  }
}

function formatHistoryDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  let totalSeconds = Math.round(n / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  totalSeconds -= hours * 3600;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  if (hours > 0) return `${hours} giờ ${minutes} phút`;
  if (minutes > 0) return `${minutes} phút ${seconds} giây`;
  return `${seconds} giây`;
}

function syncCompletedHistory(list) {
  if (!Array.isArray(list)) return false;
  const history = readHistory();
  const known = new Set(history.map((r) => r && r.downloadId).filter(Boolean));
  const added = [];
  for (const task of list) {
    if (!task || task.status !== 'completed' || !task.savedPath || !task.downloadId) continue;
    if (known.has(task.downloadId)) continue;
    known.add(task.downloadId);
    const startedAt = Number(task.createdAt) || null;
    const endedAt = Number(task.completedAt) || Date.now();
    added.push({
      downloadId: task.downloadId,
      name: typeof task.filename === 'string' && task.filename ? task.filename : DEFAULT_FILENAME,
      bytes: Number(task.totalBytes) || Number(task.downloadedBytes) || 0,
      startedAt,
      endedAt,
      savedPath: String(task.savedPath),
    });
  }
  if (added.length === 0) return false;
  writeHistory([...added.reverse(), ...history]);
  return true;
}

function renderHistory() {
  const listEl = document.getElementById('history-list');
  if (!listEl) return;
  const records = readHistory();
  listEl.textContent = '';

  if (records.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'Chưa có lượt tải nào hoàn tất.';
    listEl.appendChild(empty);
    return;
  }

  for (const record of records.slice(0, HISTORY_LIMIT)) {
    const card = document.createElement('article');
    card.className = 'history-card';

    const started = formatHistoryDateTime(record.startedAt);
    const ended = formatHistoryDateTime(record.endedAt);
    const duration = formatHistoryDuration((Number(record.endedAt) || 0) - (Number(record.startedAt) || 0));
    const timeText = `${started} – ${ended} (${duration})`;

    const head = document.createElement('div');
    head.className = 'history-card-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'history-name';
    const displayName = record.name || DEFAULT_FILENAME;
    nameEl.textContent = displayName;
    nameEl.title = displayName;

    const bytesEl = document.createElement('span');
    bytesEl.className = 'history-bytes';
    bytesEl.textContent = formatBytes(record.bytes);

    head.append(nameEl, bytesEl);

    const addRow = (label, value, rowClass) => {
      const row = document.createElement('div');
      row.className = `history-row${rowClass ? ` ${rowClass}` : ''}`;
      const lab = document.createElement('span');
      lab.className = 'history-label';
      lab.textContent = label;
      const val = document.createElement('span');
      val.className = 'history-value';
      val.textContent = value;
      row.append(lab, val);
      card.appendChild(row);
    };

    card.appendChild(head);
    addRow('Thời gian tải', timeText, 'history-time-row');
    addRow('Địa chỉ lưu', record.savedPath || '—', 'history-path-row');

    listEl.appendChild(card);
  }
}

const clearHistoryButton = document.getElementById('clear-history-button');
if (clearHistoryButton) {
  clearHistoryButton.addEventListener('click', () => {
    writeHistory([]);
    renderHistory();
  });
}

function renderDownloadsList(list) {
  const safeList = Array.isArray(list) ? list : [];
  const historyChanged = syncCompletedHistory(safeList);
  if (historyChanged) renderHistory();
  state.tasks.clear();
  for (const task of safeList) {
    if (task && typeof task.downloadId === 'string') {
      state.tasks.set(task.downloadId, task);
    }
  }

  for (const [id, nodes] of cardNodes.entries()) {
    if (!state.tasks.has(id)) {
      nodes.root.remove();
      cardNodes.delete(id);
    }
  }

  if (safeList.length === 0) {
    ui.downloadsList.hidden = true;
    return;
  }

  ui.downloadsList.hidden = false;
  for (const task of safeList) {
    if (!task || !task.downloadId) continue;
    let nodes = cardNodes.get(task.downloadId);
    if (!nodes) {
      nodes = createTaskCard(task.downloadId);
      cardNodes.set(task.downloadId, nodes);
    }
    updateTaskCard(nodes, task);
    ui.downloadsList.appendChild(nodes.root);
  }
}

// ---------------------------------------------------------------------------
// Hành động người dùng
// ---------------------------------------------------------------------------

async function handleCheckClick() {
  if (state.probing || state.preparing || !state.permissionsOk) return;

  let url;
  try {
    url = validateHttpUrl(ui.url.value).href;
  } catch (error) {
    state.probe = null;
    state.probeUrl = '';
    ui.fileInfo.hidden = true;
    showError(safeDetail(error, '') || INVALID_URL_MESSAGE);
    setStatus('Link không hợp lệ. Hãy nhập link http(s) rồi thử lại.');
    return;
  }

  state.probing = true;
  clearError();
  clearNotice();
  ui.fileInfo.hidden = true;
  setStatus('Đang kiểm tra link...');
  syncControls();

  try {
    const useCookies = ui.sendCookies.checked;
    const response = await sendCommand('PROBE_LINK', {
      url,
      useCookies,
      nameHint: state.captured ? state.nameHint : null,
    });
    if (response && response.ok === true && response.probe) {
      state.probe = response.probe;
      state.probeUrl = url;
      state.probeCookies = useCookies;
      renderProbeInfo();
      updateDangerWarning();
      if (response.probe.supportsRanges === true) {
        setStatus('Link hợp lệ, hỗ trợ HTTP Range. Bấm "Tải ngay" để bắt đầu.');
      } else {
        showError('Server không hỗ trợ chia đoạn (HTTP Range), nên không thể tải đa kết nối.');
        setStatus('Server không hỗ trợ chia đoạn.');
      }
    } else {
      state.probe = null;
      state.probeUrl = '';
      showError(safeDetail(response && response.error, 'Không kiểm tra được link.'));
      setStatus('Không kiểm tra được link.');
    }
  } catch (error) {
    state.probe = null;
    state.probeUrl = '';
    showError(`Không gửi được lệnh kiểm tra link: ${safeDetail(error, 'Lỗi không xác định')}.`);
    setStatus('Không kiểm tra được link.');
  } finally {
    state.probing = false;
    syncControls();
  }
}

async function handleStartClick() {
  if (state.probing || state.preparing || !state.permissionsOk) return;

  state.preparing = true;
  syncControls();
  let destOk = true;
  try {
    destOk = await syncDestFromField();
  } catch {
    destOk = false;
  } finally {
    state.preparing = false;
  }
  syncControls();

  if (!destOk) {
    setStatus('Thư mục lưu không hợp lệ. Hãy sửa đường dẫn hoặc để trống để dùng Downloads.');
    return;
  }

  let url;
  try {
    url = validateHttpUrl(ui.url.value).href;
  } catch (error) {
    showError(safeDetail(error, '') || INVALID_URL_MESSAGE);
    setStatus('Link không hợp lệ. Hãy nhập link http(s) rồi bấm "Tải ngay".');
    return;
  }

  const effectiveDestDir = getEffectiveNativeDestDir();
  const useNative = state.nativeAvailable && Boolean(effectiveDestDir);
  if (!useNative && !state.opfsOk) {
    showError(OPFS_MISSING_MESSAGE);
    setStatus('Không có phương thức ghi file khả dụng.');
    return;
  }

  clearError();
  clearNotice();

  const useCookies = ui.sendCookies.checked;
  const rawThreads = ui.threads.value;
  const threads = rawThreads === 'auto' ? 'auto' : normalizeThreads(rawThreads);
  const reusableProbe =
    state.probe && state.probeUrl === url && state.probeCookies === useCookies
      ? state.probe
      : null;

  try {
    const response = await sendCommand('START_DOWNLOAD', {
      downloadId: createDownloadId(),
      url,
      filename: reusableProbe ? resolveSuggestedName() : state.nameHint || '',
      nameHint: state.nameHint,
      threads,
      useCookies,
      destDir: effectiveDestDir,
      nativeAvailable: state.nativeAvailable,
      useNativeDirectEngine:
        state.nativeAvailable && Boolean(ui.nativeDirectEngine && ui.nativeDirectEngine.checked),
      securityOptions: getSecurityOptionsFromUi(),
      captured: state.captured,
      probe: reusableProbe,
    });

    if (response && response.ok === true) {
      if (Array.isArray(response.downloads)) {
        renderDownloadsList(response.downloads);
      }
      const added = response.task;
      setStatus(
        added && added.status === 'queued'
          ? `Đã thêm "${added.filename}" vào hàng đợi.`
          : `Đang tải ngầm "${(added && added.filename) || 'file'}" — bạn có thể đóng popup hoặc thêm file khác.`,
      );
      ui.url.value = '';
      state.captured = false;
      state.nameHint = null;
      state.probe = null;
      state.probeUrl = '';
      ui.fileInfo.hidden = true;
      updateDangerWarning();
    } else {
      showError(safeDetail(response && response.error, 'Không thể bắt đầu tải.'));
      setStatus('Không thể bắt đầu tải.');
    }
  } catch (error) {
    showError(`Không khởi chạy được lượt tải: ${safeDetail(error, 'Lỗi không xác định')}.`);
    setStatus('Không thể bắt đầu tải.');
  }
}

async function pauseTask(downloadId) {
  const nodes = cardNodes.get(downloadId);
  if (nodes) nodes.toggleBtn.disabled = true;
  try {
    const response = await sendCommand('PAUSE_DOWNLOAD', { downloadId });
    if (response && Array.isArray(response.downloads)) {
      renderDownloadsList(response.downloads);
    }
  } catch (error) {
    showError(`Không tạm dừng được: ${safeDetail(error, 'Lỗi không xác định')}.`);
    if (nodes) nodes.toggleBtn.disabled = false;
  }
}

async function resumeTask(downloadId) {
  const nodes = cardNodes.get(downloadId);
  if (nodes) nodes.toggleBtn.disabled = true;
  try {
    const response = await sendCommand('RESUME_DOWNLOAD', { downloadId });
    if (response && Array.isArray(response.downloads)) {
      renderDownloadsList(response.downloads);
    }
  } catch (error) {
    showError(`Không tiếp tục được: ${safeDetail(error, 'Lỗi không xác định')}.`);
    if (nodes) nodes.toggleBtn.disabled = false;
  }
}

async function cancelTask(downloadId) {
  const nodes = cardNodes.get(downloadId);
  if (nodes) nodes.cancelBtn.disabled = true;
  try {
    const response = await sendCommand('CANCEL_DOWNLOAD', { downloadId });
    if (response && Array.isArray(response.downloads)) {
      renderDownloadsList(response.downloads);
    }
  } catch (error) {
    showError(`Không gửi được lệnh hủy: ${safeDetail(error, 'Lỗi không xác định')}.`);
    if (nodes) nodes.cancelBtn.disabled = false;
  }
}

async function removeTask(downloadId) {
  try {
    const response = await sendCommand('REMOVE_DOWNLOAD', { downloadId });
    if (response && Array.isArray(response.downloads)) {
      renderDownloadsList(response.downloads);
    }
  } catch (error) {
    showError(`Không xóa được thẻ tải: ${safeDetail(error, 'Lỗi không xác định')}.`);
  }
}

// ---------------------------------------------------------------------------
// Sự kiện input & lắng nghe tiến độ từ Offscreen
// ---------------------------------------------------------------------------

function onSourceChanged() {
  state.probe = null;
  state.probeUrl = '';
  clearError();
  clearNotice();
  ui.fileInfo.hidden = true;
}

function onThreadsChanged() {
  if (!state.probe) return;
  ui.chunkInfo.textContent = describeChunks(
    state.probe.totalBytes,
    ui.threads.value,
    state.probe.supportsRanges === true,
  );
}

function requestPendingCapture() {
  return new Promise((resolve) => {
    try {
      const runtime = globalThis.chrome && globalThis.chrome.runtime;
      if (!runtime || typeof runtime.sendMessage !== 'function') {
        resolve(null);
        return;
      }
      runtime.sendMessage({ type: 'take-pending-capture' }, (response) => {
        const lastError = runtime.lastError;
        if (lastError || !response || response.ok !== true || !response.capture) {
          resolve(null);
          return;
        }
        const capture = response.capture;
        const url = typeof capture.url === 'string' ? capture.url : '';
        const name = typeof capture.name === 'string' ? capture.name : '';
        resolve(url ? { url, name } : null);
      });
    } catch {
      resolve(null);
    }
  });
}

if (globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.onMessage) {
  globalThis.chrome.runtime.onMessage.addListener((message) => {
    if (
      !message ||
      typeof message !== 'object' ||
      message.target !== 'ui' ||
      message.type !== 'DOWNLOAD_PROGRESS'
    ) {
      return;
    }
    if (Array.isArray(message.downloads)) {
      renderDownloadsList(message.downloads);
    } else if (message.task && message.task.downloadId) {
      state.tasks.set(message.task.downloadId, message.task);
      renderDownloadsList(Array.from(state.tasks.values()));
    }
  });
}

// ---------------------------------------------------------------------------
// Khởi tạo
// ---------------------------------------------------------------------------

async function init() {
  state.permissionsOk = false;
  state.opfsOk = false;
  state.nativeAvailable = false;
  state.destDir = '';
  state.probing = false;
  state.preparing = false;
  state.captured = false;
  state.probe = null;
  state.probeUrl = '';

  ui.start.disabled = true;
  ui.check.disabled = true;
  ui.fileInfo.hidden = true;
  ui.downloadsList.hidden = true;
  renderHistory();
  clearError();
  clearNotice();
  clearDestError();
  setStatus('Đang khởi tạo...');

  const params = new URLSearchParams(location.search);
  let rawAutoUrl = params.get('url');
  let rawName = params.get('name');
  if (!rawAutoUrl) {
    const pending = await requestPendingCapture();
    if (pending) {
      rawAutoUrl = pending.url;
      if (!rawName && pending.name) rawName = pending.name;
    }
  }
  state.nameHint = rawName ? sanitizeFilename(rawName) : null;
  if (rawAutoUrl) ui.url.value = rawAutoUrl;

  try {
    const ok = await assertRequiredPermissions();
    if (ok === false) throw new Error('Extension chưa được cấp đủ quyền bắt buộc.');
    state.permissionsOk = true;
  } catch (error) {
    state.permissionsOk = false;
    showError(safeDetail(error, PERMISSION_FALLBACK_MESSAGE) || PERMISSION_FALLBACK_MESSAGE);
    setStatus('Không thể bắt đầu vì thiếu quyền.');
    syncControls();
    return;
  }

  state.opfsOk = isOpfsSupported();
  await initNativeDestination();
  if (ui.nativeDirectEngine) {
    const savedDirect = readStorage(NATIVE_DIRECT_ENGINE_STORAGE_KEY, '1');
    ui.nativeDirectEngine.checked = savedDirect !== '0';
  }
  await initCaptureSettings();
  initSecurityOptions();

  // Đồng bộ ngay danh sách tiến độ thực tế đang chạy trong offscreen.
  try {
    const res = await sendCommand('GET_STATE');
    if (res && res.ok === true && Array.isArray(res.downloads)) {
      renderDownloadsList(res.downloads);
    }
  } catch {
    // chưa có offscreen
  }

  if (rawAutoUrl) {
    let validated;
    try {
      validated = validateHttpUrl(rawAutoUrl);
    } catch (error) {
      ui.url.value = rawAutoUrl;
      showError(safeDetail(error, '') || 'Link đã bắt không hợp lệ.');
      setStatus('Link đã bắt không hợp lệ. Hãy nhập lại link rồi bấm "Tải ngay".');
      syncControls();
      return;
    }

    state.captured = true;
    ui.url.value = validated.href;
    try { history.replaceState(null, '', location.pathname); } catch {}
    syncControls();
    updateDangerWarning();
    setStatus(CAPTURED_HINT);
    ui.start.focus();
    return;
  }

  syncControls();
  updateDangerWarning();
  setStatus(MANUAL_HINT);
  ui.url.focus();
}

ui.url.addEventListener('input', () => {
  state.captured = false;
  state.nameHint = null;
  onSourceChanged();
  updateDangerWarning();
});
for (const el of [ui.optWarnRisky, ui.optCheckMagic, ui.optApplyMotw, ui.optScanDefender]) {
  if (el) {
    el.addEventListener('change', () => {
      saveSecurityOptions();
    });
  }
}
ui.sendCookies.addEventListener('change', onSourceChanged);
if (ui.nativeDirectEngine) {
  ui.nativeDirectEngine.addEventListener('change', () => {
    writeStorage(NATIVE_DIRECT_ENGINE_STORAGE_KEY, ui.nativeDirectEngine.checked ? '1' : '0');
  });
}
ui.threads.addEventListener('change', onThreadsChanged);
ui.destDir.addEventListener('change', () => {
  void syncDestFromField().then(syncControls);
});
ui.pickFolder.addEventListener('click', () => {
  void pickDestination();
});
ui.check.addEventListener('click', () => {
  void handleCheckClick();
});
ui.start.addEventListener('click', () => {
  void handleStartClick();
});
if (ui.minCaptureSize) {
  ui.minCaptureSize.addEventListener('change', () => {
    void syncCaptureSettingsToSw();
  });
}
if (ui.addDomainRuleBtn) {
  ui.addDomainRuleBtn.addEventListener('click', () => {
    void handleAddDomainRules();
  });
}
if (ui.ignoredDomains) {
  ui.ignoredDomains.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleAddDomainRules();
    }
  });
}

init().catch((error) => {
  if (ui.start) ui.start.disabled = true;
  showError(
    `Không khởi tạo được trình quản lý: ${safeDetail(error, 'Lỗi không xác định')}. Hãy tải lại tab này.`,
  );
  setStatus('Không khởi tạo được.');
});
