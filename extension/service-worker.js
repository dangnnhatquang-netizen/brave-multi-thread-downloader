/**
 * Service worker của Segmented Downloader (Manifest V3, module).
 *
 * Vai trò:
 *  - Bắt lượt tải http(s) do người dùng khởi tạo qua `downloads.onDeterminingFilename`.
 *  - Gọi `suggest` ĐỒNG BỘ (đặt tên an toàn, `conflictAction: 'uniquify'`), sau đó
 *    best-effort `cancel` → `removeFile` → `erase` lượt tải mặc định.
 *  - Sau khi chuỗi dọn dẹp kết thúc (kể cả lỗi), nhớ link đã bắt vào bộ nhớ SW rồi mở
 *    **Browser Action Popup** (`chrome.action.openPopup()`) — popup lấy URL qua runtime
 *    message nội bộ `take-pending-capture` rồi chờ người dùng chọn thư mục/số kết nối và
 *    bấm "Tải ngay" (không tự tải). Nếu `action.openPopup` không khả dụng/reject thì fallback
 *    mở cửa sổ popup nhỏ (windows.create), rồi tab (tabs.create).
 *  - Bỏ qua mọi lượt tải không phải http(s) (blob:, data:, chrome-extension:, file:, ...)
 *    và lượt tải do chính extension tạo (`item.byExtensionId === chrome.runtime.id`) để
 *    fallback tải thường / export blob không bị bắt lại (chống vòng lặp vô hạn).
 *
 * Chỉ dùng các API: `downloads`, `action` (openPopup/onClicked dự phòng), `windows.create`/
 * `tabs.create` (fallback), `runtime` (getURL/onMessage/id). Không network, không storage
 * (pending capture chỉ nằm trong bộ nhớ SW), không `setTimeout`, không truyền thông điệp ra ngoài
 * extension.
 *
 * Các helper thuần được export để test bằng Node (không cần `chrome`).
 */

import { sanitizeFilename } from './lib/http.js';
import { NATIVE_HOST_NAME, abortPausedNativeTemp, scanNativeFile } from './lib/native.js';

const MANAGER_PAGE = 'manager.html';
const OFFSCREEN_PAGE = 'offscreen.html';
const OFFSCREEN_JUSTIFICATION =
  'Keep parallel HTTP Range downloads running in the background';
const DEFAULT_FILENAME = 'download.bin';
const SUGGEST_CONFLICT_ACTION = 'uniquify';
const EXPORT_NAME_TTL_MS = 2 * 60 * 1000;
const EXPORT_NAME_MAX = 20;
const PENDING_CAPTURE_TTL_MS = 60 * 1000;
const MANAGER_POPUP_WIDTH = 510;
const MANAGER_POPUP_HEIGHT = 740;

// Chống gọi trùng chrome.offscreen.createDocument() khi nhiều lệnh tới cùng lúc.
let creatingOffscreenPromise = null;

// Tự động đóng offscreen.html sau 8 giây rảnh để giải phóng toàn bộ RAM nền cho Brave.
export const OFFSCREEN_IDLE_CLOSE_MS = 8000;
let offscreenIdleTimer = null;

/** Hủy timer tự đóng offscreen khi có lượt tải / hoạt động mới. */
export function cancelOffscreenIdleClose() {
  if (offscreenIdleTimer !== null) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
  }
}

/**
 * Đặt timer đóng Offscreen Document khi không còn tác vụ nào đang chạy.
 * @param {typeof chrome} [chromeApi]
 * @param {number} [delayMs]
 */
export function scheduleOffscreenIdleClose(
  chromeApi = getChrome(),
  delayMs = OFFSCREEN_IDLE_CLOSE_MS,
) {
  cancelOffscreenIdleClose();
  const ms = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : OFFSCREEN_IDLE_CLOSE_MS;
  offscreenIdleTimer = setTimeout(async () => {
    offscreenIdleTimer = null;
    try {
      if (
        chromeApi &&
        chromeApi.offscreen &&
        typeof chromeApi.offscreen.closeDocument === 'function' &&
        (await hasOffscreenDocument(chromeApi))
      ) {
        await chromeApi.offscreen.closeDocument();
      }
    } catch {
      // best-effort: document có thể đã đóng trước đó
    }
  }, ms);
}

// Cấu hình lọc bắt link thông minh (mặc định 0 & rỗng để không phá hành vi cũ).
const captureSettings = {
  minCaptureSizeBytes: 0,
  ignoredDomains: [],
  /** @type {Array<{domain: string, maxBytes: number}>} */
  domainRules: [],
};

// Bắt link xong: giữ URL/tên trong bộ nhớ SW cho action popup lấy ngay khi mở. Chỉ một
// pending tại một thời điểm; popup lấy một lần (one-shot, TTL 60 giây). Nếu action popup
// không mở được, fallback dùng URL query như cũ và xóa pending.
let pendingCapture = null;

// Blob URL -> filename for exports started by this extension. Because Chrome
// ignores the `filename` option of downloads.download whenever any
// onDeterminingFilename listener exists, the export event must be answered
// with suggest({ filename }) to keep the real name. Entries are one-shot and
// only match downloads initiated by this extension with the exact blob URL.
const pendingExportNames = new Map();

/**
 * Kiểm tra một giá trị có phải URL http(s) tuyệt đối, hợp lệ hay không.
 * @param {unknown} value
 * @returns {boolean}
 */
function isHttpUrl(value) {
  if (typeof value !== 'string' || value === '') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * URL đích để tải lại trong manager. Ưu tiên `finalUrl` http(s); nếu `finalUrl` có
 * mặt mà không phải http(s) (blob:, data:, file:, ...) thì trả `''` và KHÔNG quay lại
 * dùng `item.url`. Nếu không có `finalUrl` thì dùng `item.url` khi nó là http(s).
 *
 * @param {object | null | undefined} item DownloadItem (hoặc một phần của nó).
 * @returns {string} URL http(s) hoặc `''`.
 */
export function captureTargetUrl(item) {
  if (!item || typeof item !== 'object') return '';
  const finalUrl = item.finalUrl;
  if (typeof finalUrl === 'string' && finalUrl !== '') {
    return isHttpUrl(finalUrl) ? finalUrl : '';
  }
  return isHttpUrl(item.url) ? item.url : '';
}

/**
 * Chuẩn hóa một chuỗi domain đơn lẻ (chữ thường, bỏ protocol/path/port/dấu chấm thừa).
 * @param {unknown} entry
 * @returns {string}
 */
function normalizeSingleDomain(entry) {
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

/**
 * Chuẩn hóa danh sách domain ngoại lệ (chữ thường, bỏ protocol/path/port/dấu chấm thừa).
 * @param {unknown} raw Mảng chuỗi hoặc chuỗi phân tách bởi dấu phẩy/xuống dòng.
 * @returns {string[]}
 */
export function normalizeIgnoredDomains(raw) {
  let items = [];
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === 'string') items = raw.split(/[\s,;]+/);
  const result = [];
  const seen = new Set();
  for (const entry of items) {
    const host = normalizeSingleDomain(entry);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    result.push(host);
  }
  return result;
}

/**
 * Chuẩn hóa danh sách luật theo domain `{ domain, maxBytes }`.
 * `maxBytes === 0` nghĩa là bỏ qua mọi file trên domain đó; `maxBytes > 0` nghĩa là
 * bỏ qua file nhỏ hơn `maxBytes` trên domain đó.
 *
 * @param {unknown} raw
 * @returns {Array<{domain: string, maxBytes: number}>}
 */
export function normalizeDomainRules(raw) {
  if (!Array.isArray(raw)) return [];
  const byDomain = new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const domain = normalizeSingleDomain(entry.domain);
    if (!domain) continue;
    const size = Number(entry.maxBytes);
    const maxBytes = Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
    byDomain.set(domain, { domain, maxBytes });
  }
  return Array.from(byDomain.values());
}

/**
 * Tìm luật domain khớp với URL (khớp chính xác hoặc subdomain).
 * Ưu tiên domain cụ thể hơn (dài hơn) nếu nhiều luật cùng khớp.
 *
 * @param {string} urlString
 * @param {Array<{domain: string, maxBytes: number}>} rules
 * @returns {{domain: string, maxBytes: number} | null}
 */
export function matchDomainRule(urlString, rules = captureSettings.domainRules) {
  if (!Array.isArray(rules) || rules.length === 0) return null;
  if (!isHttpUrl(urlString)) return null;
  let hostname;
  try {
    hostname = new URL(urlString).hostname.toLowerCase();
  } catch {
    return null;
  }
  let best = null;
  for (const rule of rules) {
    if (!rule || !rule.domain) continue;
    if (hostname === rule.domain || hostname.endsWith(`.${rule.domain}`)) {
      if (!best || rule.domain.length > best.domain.length) {
        best = rule;
      }
    }
  }
  return best;
}

/**
 * Kiểm tra hostname của URL có nằm trong danh sách domain ngoại lệ không
 * (khớp chính xác hoặc là subdomain, vd `cdn.example.com` khớp `example.com`).
 * @param {string} urlString
 * @param {string[]} ignoredDomains
 * @returns {boolean}
 */
export function isDomainIgnored(urlString, ignoredDomains = captureSettings.ignoredDomains) {
  if (!Array.isArray(ignoredDomains) || ignoredDomains.length === 0) return false;
  if (!isHttpUrl(urlString)) return false;
  let hostname;
  try {
    hostname = new URL(urlString).hostname.toLowerCase();
  } catch {
    return false;
  }
  for (const domain of ignoredDomains) {
    if (!domain) continue;
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
}

/**
 * Cập nhật cấu hình lọc bắt link trong service worker (được đồng bộ từ popup/manager).
 * @param {{minCaptureSizeBytes?: number, ignoredDomains?: string[] | string, domainRules?: Array<{domain: string, maxBytes: number}>}} [next]
 * @returns {{minCaptureSizeBytes: number, ignoredDomains: string[], domainRules: Array<{domain: string, maxBytes: number}>}}
 */
export function setCaptureSettings(next = {}) {
  if (next && typeof next === 'object') {
    if (next.minCaptureSizeBytes !== undefined) {
      const size = Number(next.minCaptureSizeBytes);
      captureSettings.minCaptureSizeBytes =
        Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
    }
    if (next.ignoredDomains !== undefined) {
      captureSettings.ignoredDomains = normalizeIgnoredDomains(next.ignoredDomains);
    }
    if (next.domainRules !== undefined) {
      captureSettings.domainRules = normalizeDomainRules(next.domainRules);
    }
  }
  return getCaptureSettings();
}

/**
 * Đọc bản sao cấu hình lọc bắt link hiện tại.
 * @returns {{minCaptureSizeBytes: number, ignoredDomains: string[], domainRules: Array<{domain: string, maxBytes: number}>}}
 */
export function getCaptureSettings() {
  return {
    minCaptureSizeBytes: captureSettings.minCaptureSizeBytes,
    ignoredDomains: [...captureSettings.ignoredDomains],
    domainRules: captureSettings.domainRules.map((r) => ({ ...r })),
  };
}

/**
 * Quyết định có bắt lượt tải hay không.
 *
 * Bỏ qua khi: item thiếu; `item.url` không phải http(s); `finalUrl` có mặt nhưng
 * không phải http(s); `byExtensionId` trùng `selfId`; `item.fileSize > 0` nhỏ hơn
 * `minCaptureSizeBytes`; domain nằm trong `ignoredDomains`; hoặc khớp một luật
 * trong `domainRules` (`maxBytes === 0` bỏ qua mọi file, `maxBytes > 0` bỏ qua file < `maxBytes`).
 *
 * @param {object | null | undefined} item DownloadItem.
 * @param {string | undefined} selfId `chrome.runtime.id` của extension này.
 * @param {{minCaptureSizeBytes?: number, ignoredDomains?: string[], domainRules?: Array<{domain: string, maxBytes: number}>}} [settings]
 * @returns {boolean}
 */
export function shouldCaptureDownload(item, selfId, settings = captureSettings) {
  if (!item || typeof item !== 'object') return false;
  if (
    typeof selfId === 'string' &&
    selfId !== '' &&
    item.byExtensionId === selfId
  ) {
    return false;
  }
  if (!isHttpUrl(item.url)) return false;
  const finalUrl = item.finalUrl;
  if (typeof finalUrl === 'string' && finalUrl !== '' && !isHttpUrl(finalUrl)) {
    return false;
  }

  const effectiveSettings = settings && typeof settings === 'object' ? settings : captureSettings;
  const minBytes = Number(effectiveSettings.minCaptureSizeBytes) || 0;
  const fileSize = Number(item.fileSize);
  if (minBytes > 0 && Number.isFinite(fileSize) && fileSize > 0 && fileSize < minBytes) {
    return false;
  }

  const target = captureTargetUrl(item);
  if (isDomainIgnored(target, effectiveSettings.ignoredDomains)) {
    return false;
  }

  const matchedRule = matchDomainRule(target, effectiveSettings.domainRules);
  if (matchedRule) {
    if (matchedRule.maxBytes === 0) return false;
    if (Number.isFinite(fileSize) && fileSize > 0 && fileSize < matchedRule.maxBytes) {
      return false;
    }
  }

  return true;
}

/**
 * Giải mã URL-component an toàn; chuỗi hỏng (`%` lẻ, UTF-8 không hợp lệ) được giữ
 * nguyên để `sanitizeFilename` xử lý tiếp.
 * @param {string} value
 * @returns {string}
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Lấy thành phần tên cuối cùng của một đường dẫn cục bộ (chấp nhận cả `\` và `/`).
 * @param {string} value
 * @returns {string}
 */
function basenameOfPath(value) {
  if (typeof value !== 'string' || value === '') return '';
  // Một đường dẫn kết thúc bằng dấu phân cách là thư mục, không có tên file.
  if (/[\\/]$/.test(value)) return '';
  const parts = value.split(/[\\/]+/);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part !== '' && part !== '.' && part !== '..') return part;
  }
  return '';
}

/**
 * Lấy thành phần tên cuối cùng từ pathname của một URL http(s).
 * Query/fragment không được đưa vào tên file.
 * @param {string} value
 * @returns {string}
 */
function basenameOfUrl(value) {
  if (!isHttpUrl(value)) return '';
  try {
    const { pathname } = new URL(value);
    const segments = pathname.split('/').filter((segment) => segment !== '');
    return segments.length > 0 ? safeDecode(segments[segments.length - 1]) : '';
  } catch {
    return '';
  }
}

/**
 * Chuẩn hoá một ứng viên tên file qua `sanitizeFilename`; nếu kết quả không phải
 * chuỗi không rỗng thì dùng tên mặc định.
 * @param {string} candidate
 * @returns {string}
 */
function sanitizeName(candidate) {
  const value = sanitizeFilename(candidate, DEFAULT_FILENAME);
  return typeof value === 'string' && value !== '' ? value : DEFAULT_FILENAME;
}

/** Remove expired/overflowing export-name entries (mutates the map). */
function prunePendingExportNames(now = Date.now()) {
  for (const [url, entry] of pendingExportNames) {
    if (!entry || now - entry.at > EXPORT_NAME_TTL_MS) pendingExportNames.delete(url);
  }
  while (pendingExportNames.size > EXPORT_NAME_MAX) {
    const oldest = pendingExportNames.keys().next().value;
    if (oldest === undefined) break;
    pendingExportNames.delete(oldest);
  }
}

/**
 * Remember the desired filename for one extension-initiated blob export.
 * Called via the runtime message handshake before downloads.download, because
 * Chrome ignores downloads.download({filename}) while an onDeterminingFilename
 * listener is installed.
 *
 * @param {string} url blob URL of the export
 * @param {string} filename desired filename
 * @param {number} [now]
 * @returns {boolean} whether the entry was stored
 */
export function registerExportFilename(url, filename, now = Date.now()) {
  if (typeof url !== 'string' || !url.startsWith('blob:')) return false;
  if (typeof filename !== 'string' || filename.trim() === '') return false;
  prunePendingExportNames(now);
  pendingExportNames.set(url, { filename: sanitizeName(filename), at: now });
  prunePendingExportNames(now);
  return true;
}

/**
 * One-shot lookup for an own-extension blob export. Returns the desired
 * filename and consumes the entry, or null when this is not a registered export.
 *
 * @param {object | null | undefined} item DownloadItem from onDeterminingFilename
 * @param {string | undefined} selfId chrome.runtime.id
 * @returns {string | null}
 */
export function takeExportFilename(item, selfId) {
  if (!item || typeof item !== 'object') return null;
  if (typeof selfId !== 'string' || selfId === '' || item.byExtensionId !== selfId) return null;
  const url = item.url;
  if (typeof url !== 'string' || !url.startsWith('blob:')) return null;
  const entry = pendingExportNames.get(url);
  if (!entry) return null;
  pendingExportNames.delete(url);
  if (Date.now() - entry.at > EXPORT_NAME_TTL_MS) return null;
  return typeof entry.filename === 'string' && entry.filename !== '' ? entry.filename : null;
}

/**
 * Gợi ý tên file an toàn cho manager/fallback: basename của `item.filename` nếu có,
 * nếu không thì basename của URL đích; decode an toàn rồi qua `sanitizeFilename`.
 * Luôn trả về tên đã sanitize (fallback `download.bin`).
 *
 * @param {object | null | undefined} item DownloadItem.
 * @param {string} [targetUrl] URL đích đã chọn; nếu bỏ trống sẽ tự lấy từ item.
 * @returns {string}
 */
export function captureNameHint(item, targetUrl) {
  const target =
    typeof targetUrl === 'string' ? targetUrl : captureTargetUrl(item);

  let candidate = '';
  if (item && typeof item === 'object') {
    candidate = safeDecode(basenameOfPath(item.filename));
  }
  if (candidate === '') candidate = basenameOfUrl(target);

  return sanitizeName(candidate);
}

/**
 * Dựng URL của manager với query `url` và `name` được encode bằng `URLSearchParams`
 * (không nối chuỗi thô, chống injection qua URL/tên file).
 *
 * @param {object} item DownloadItem (để lấy URL đích và tên gợi ý).
 * @param {string} managerBaseUrl URL tuyệt đối của `manager.html`
 *        (`chrome.runtime.getURL('manager.html')`; base tương đối cũng được chấp nhận).
 * @returns {string}
 */
export function buildManagerUrl(item, managerBaseUrl) {
  const target = captureTargetUrl(item);
  const name = captureNameHint(item, target);
  const params = new URLSearchParams();
  params.set('url', target);
  params.set('name', name);

  if (typeof managerBaseUrl !== 'string' || managerBaseUrl === '') {
    throw new TypeError('managerBaseUrl phải là URL của manager.html');
  }

  let parsed = null;
  try {
    parsed = new URL(managerBaseUrl);
  } catch {
    parsed = null;
  }
  if (parsed) {
    parsed.searchParams.set('url', target);
    parsed.searchParams.set('name', name);
    return parsed.toString();
  }

  // Base tương đối (chủ yếu cho test/embedding): giữ nguyên base, chỉ nối query đã encode.
  const separator = managerBaseUrl.includes('?') ? '&' : '?';
  return `${managerBaseUrl}${separator}${params.toString()}`;
}

/** @returns {typeof chrome | undefined} */
function getChrome() {
  return globalThis.chrome;
}

/**
 * Gọi `suggest` đồng bộ. Chrome truyền `suggest` làm tham số thứ hai của listener
 * `onDeterminingFilename` (không có method `chrome.downloads.suggest`). Mọi lỗi bị
 * nuốt để chuỗi dọn dẹp/mở manager vẫn chạy.
 *
 * @param {unknown} suggest Hàm `suggest` do sự kiện truyền vào.
 * @param {string} filename
 */
function provideSuggestion(suggest, filename) {
  const options = { filename, conflictAction: SUGGEST_CONFLICT_ACTION };
  try {
    if (typeof suggest !== 'function') return;
    const result = suggest(options);
    // Không chờ suggest; chỉ gắn bắt lỗi để không có unhandled rejection nếu
    // một implementation nào đó trả về Promise bị reject.
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // Best-effort: không để lỗi suggest chặn bước hủy / mở manager.
  }
}

/**
 * Hủy và dọn lượt tải mặc định: `cancel` → `removeFile` → `erase`. Mỗi bước độc lập,
 * lỗi bị nuốt; hàm luôn resolve sau khi cả ba bước đã thử xong.
 *
 * @param {typeof chrome} chromeApi
 * @param {number} downloadId
 * @returns {Promise<void>}
 */
async function cleanUpDefaultDownload(chromeApi, downloadId) {
  const downloads = chromeApi.downloads;
  try {
    await downloads.cancel(downloadId);
  } catch {
    // Lỗi cancel: vẫn thử removeFile/erase để không để lại file/history.
  }
  try {
    await downloads.removeFile(downloadId);
  } catch {
    // Lỗi removeFile: bỏ qua (file có thể đã bị xóa/không tồn tại).
  }
  try {
    await downloads.erase({ id: downloadId });
  } catch {
    // Lỗi erase: bỏ qua (mục lịch sử có thể đã bị xóa).
  }
}

/**
 * Fallback: mở manager trong cửa sổ popup nhỏ. Nếu `windows.create` không có/lỗi/reject
 * thì fallback sang tab thường để không mất lượt tải đã bị hủy. (Đường chuẩn khi bắt link
 * là action.openPopup; hàm này chỉ dùng khi action.openPopup không khả dụng/reject, hoặc
 * cho action.onClicked dự phòng.)
 *
 * @param {typeof chrome} chromeApi
 * @param {string} url URL tuyệt đối của manager.html (kèm query nếu có)
 * @returns {void}
 */
function openManagerEntry(chromeApi, url) {
  const openTab = () => {
    try {
      const result = chromeApi.tabs.create({ url, active: true });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // Best-effort: không còn cách mở UI thì thôi; lượt tải mặc định đã bị hủy.
    }
  };

  if (chromeApi.windows && typeof chromeApi.windows.create === 'function') {
    try {
      const result = chromeApi.windows.create({
        url,
        type: 'popup',
        width: MANAGER_POPUP_WIDTH,
        height: MANAGER_POPUP_HEIGHT,
        focused: true,
      });
      if (result && typeof result.catch === 'function') {
        result.catch(() => openTab());
      }
      return;
    } catch {
      // thử tab bên dưới
    }
  }
  openTab();
}

/**
 * Xóa pending capture (dùng khi fallback hoặc test).
 * @returns {void}
 */
export function clearPendingCapture() {
  pendingCapture = null;
}

/**
 * Lấy pending capture một lần (one-shot). Hết TTL hoặc không có → null.
 * @param {number} [now]
 * @returns {{url: string, name: string, at: number} | null}
 */
export function takePendingCapture(now = Date.now()) {
  if (!pendingCapture) return null;
  const capture = pendingCapture;
  pendingCapture = null;
  if (!capture || typeof capture.url !== 'string' || capture.url === '') return null;
  if (!Number.isFinite(capture.at) || now - capture.at > PENDING_CAPTURE_TTL_MS) return null;
  return capture;
}

/**
 * Mở action popup cho link vừa bắt. Pending capture nằm trong bộ nhớ SW để popup lấy qua
 * message `take-pending-capture` (không cần query URL, không cần storage).
 * Nếu `action.openPopup` không có/throw/reject → fallback cửa sổ popup nhỏ (query URL) để
 * không mất link; pending được xóa để không bị tiêu thụ nhầm sau này.
 *
 * @param {typeof chrome} chromeApi
 * @param {object} item
 * @returns {void}
 */
function openCapturedManager(chromeApi, item) {
  try {
    const target = captureTargetUrl(item);
    if (!target) return;
    const managerBaseUrl = chromeApi.runtime.getURL(MANAGER_PAGE);
    let name = DEFAULT_FILENAME;
    try {
      name = captureNameHint(item, target);
    } catch {
      name = DEFAULT_FILENAME;
    }

    const fallbackWindow = () => {
      pendingCapture = null;
      try {
        openManagerEntry(chromeApi, buildManagerUrl(item, managerBaseUrl));
      } catch {
        // Best-effort: lượt tải mặc định đã bị hủy.
      }
    };

    pendingCapture = { url: target, name, at: Date.now() };
    const action = chromeApi.action;
    if (action && typeof action.openPopup === 'function') {
      try {
        const result = action.openPopup();
        if (result && typeof result.then === 'function') {
          result.then(() => {}, () => fallbackWindow());
          return;
        }
        // Một số implementation trả undefined khi thành công; coi như đã mở popup.
        return;
      } catch {
        fallbackWindow();
        return;
      }
    }
    fallbackWindow();
  } catch {
    pendingCapture = null;
  }
}

/**
 * Xử lý một lượt tải: chỉ `suggest` đồng bộ rồi mới bắt đầu chuỗi hủy (không await
 * trước `suggest`). Trả về `undefined` — listener không trả Promise cho Chrome.
 *
 * @param {object | null | undefined} item DownloadItem do Chrome truyền vào.
 * @param {unknown} suggest Hàm suggest do Chrome truyền vào.
 * @returns {void}
 */
function handleDeterminingFilename(item, suggest) {
  const chromeApi = getChrome();
  if (!chromeApi) return;

  const selfId = chromeApi.runtime ? chromeApi.runtime.id : undefined;

  // Own blob export: answer with the registered filename, but never cancel or
  // open a manager tab (this is the loop guard for exports).
  const exportName = takeExportFilename(item, selfId);
  if (exportName) {
    provideSuggestion(suggest, exportName);
    return;
  }

  const target = captureTargetUrl(item);
  if (!target || !shouldCaptureDownload(item, selfId)) return;

  let name = DEFAULT_FILENAME;
  try {
    name = captureNameHint(item, target);
  } catch {
    name = DEFAULT_FILENAME;
  }

  // 1) Đặt tên lượt tải mặc định ĐỒNG BỘ trước khi hủy. Chỉ gọi khi đã chắc chắn bắt.
  provideSuggestion(suggest, name);

  // 2) cancel → removeFile → erase (best-effort), rồi mới mở action popup dù lỗi hay không.
  cleanUpDefaultDownload(chromeApi, item.id).finally(() => {
    openCapturedManager(chromeApi, item);
  });
}

/**
 * Kiểm tra Offscreen Document (`offscreen.html`) đã tồn tại chưa.
 * Ưu tiên `chrome.runtime.getContexts`, fallback `chrome.offscreen.hasDocument`.
 *
 * @param {typeof chrome} [chromeApi]
 * @returns {Promise<boolean>}
 */
export async function hasOffscreenDocument(chromeApi = getChrome()) {
  if (!chromeApi) return false;
  const offscreenUrl =
    chromeApi.runtime && typeof chromeApi.runtime.getURL === 'function'
      ? chromeApi.runtime.getURL(OFFSCREEN_PAGE)
      : OFFSCREEN_PAGE;

  if (chromeApi.runtime && typeof chromeApi.runtime.getContexts === 'function') {
    try {
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [offscreenUrl],
      });
      return Array.isArray(contexts) && contexts.length > 0;
    } catch {
      // fallback sang chrome.offscreen.hasDocument bên dưới
    }
  }

  if (chromeApi.offscreen && typeof chromeApi.offscreen.hasDocument === 'function') {
    try {
      return (await chromeApi.offscreen.hasDocument()) === true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Đảm bảo Offscreen Document (`offscreen.html`) đã được tạo và sẵn sàng nhận message.
 * Dùng promise dùng chung (`creatingOffscreenPromise`) để tránh tạo trùng gây lỗi runtime.
 *
 * @param {typeof chrome} [chromeApi]
 * @returns {Promise<void>}
 */
export async function ensureOffscreenDocument(chromeApi = getChrome()) {
  if (!chromeApi || !chromeApi.offscreen || typeof chromeApi.offscreen.createDocument !== 'function') {
    throw new Error('Trình duyệt không hỗ trợ chrome.offscreen API.');
  }

  if (await hasOffscreenDocument(chromeApi)) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = (async () => {
    try {
      if (await hasOffscreenDocument(chromeApi)) return;
      await chromeApi.offscreen.createDocument({
        url: OFFSCREEN_PAGE,
        reasons: ['BLOBS'],
        justification: OFFSCREEN_JUSTIFICATION,
      });
    } catch (error) {
      // Nếu vừa có một context khác tạo xong đúng lúc này, coi như thành công.
      if (await hasOffscreenDocument(chromeApi)) return;
      throw error;
    } finally {
      creatingOffscreenPromise = null;
    }
  })();

  await creatingOffscreenPromise;
}

/**
 * Chuyển tiếp một lệnh tới `offscreen.js` (target: 'offscreen') và chờ phản hồi.
 *
 * @param {typeof chrome} chromeApi
 * @param {string} type
 * @param {unknown} payload
 * @returns {Promise<any>}
 */
function forwardToOffscreen(chromeApi, type, payload) {
  return new Promise((resolve, reject) => {
    const runtime = chromeApi && chromeApi.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') {
      reject(new Error('Thiếu chrome.runtime.sendMessage.'));
      return;
    }
    try {
      runtime.sendMessage({ target: 'offscreen', type, payload }, (response) => {
        const lastError = runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message || 'Không gửi được lệnh tới offscreen document.'));
          return;
        }
        resolve(response || { ok: true });
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Xử lý các message bất đồng bộ gửi tới service worker (`target === 'service-worker'`):
 * Điều phối lệnh UI -> Offscreen: `START_DOWNLOAD`, `PROBE_LINK`, `CANCEL_DOWNLOAD`,
 * `GET_STATE`, `RESET_STATE`.
 *
 * @param {typeof chrome} chromeApi
 * @param {Record<string, any>} message
 * @returns {Promise<Record<string, any>>}
 */
async function handleServiceWorkerCommand(chromeApi, message) {
  const type = message.type;
  const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};

  switch (type) {
    case 'UPDATE_CAPTURE_SETTINGS': {
      const settings = setCaptureSettings(payload);
      return { ok: true, settings };
    }

    case 'GET_CAPTURE_SETTINGS': {
      return { ok: true, settings: getCaptureSettings() };
    }

    case 'START_DOWNLOAD':
    case 'PROBE_LINK':
    case 'RESUME_DOWNLOAD': {
      cancelOffscreenIdleClose();
      await ensureOffscreenDocument(chromeApi);
      return forwardToOffscreen(chromeApi, type, payload);
    }

    case 'GET_STATE':
    case 'PAUSE_DOWNLOAD':
    case 'CANCEL_DOWNLOAD':
    case 'REMOVE_DOWNLOAD':
    case 'RESET_STATE': {
      if (!(await hasOffscreenDocument(chromeApi))) {
        return { ok: true, downloads: [], state: null };
      }
      return forwardToOffscreen(chromeApi, type, payload);
    }

    case 'SW_START_BLOB_DOWNLOAD': {
      const url = typeof payload.url === 'string' ? payload.url : '';
      const safeName = sanitizeName(payload.filename);
      if (!url.startsWith('blob:')) {
        return { ok: false, error: 'Blob URL không hợp lệ.' };
      }
      if (!chromeApi.downloads || typeof chromeApi.downloads.download !== 'function') {
        return { ok: false, error: 'Thiếu API chrome.downloads.' };
      }
      registerExportFilename(url, safeName);
      const downloadId = await chromeApi.downloads.download({
        url,
        filename: safeName,
        conflictAction: SUGGEST_CONFLICT_ACTION,
        saveAs: false,
      });
      if (typeof downloadId !== 'number' || !Number.isFinite(downloadId)) {
        return { ok: false, error: 'Trình duyệt không trả về mã lượt tải.' };
      }
      return { ok: true, downloadId };
    }

    case 'SW_CHECK_BROWSER_DOWNLOAD': {
      const downloadId = Number(payload.downloadId);
      if (!Number.isFinite(downloadId)) {
        return { ok: false, error: 'Mã lượt tải không hợp lệ.' };
      }
      if (!chromeApi.downloads || typeof chromeApi.downloads.search !== 'function') {
        return { ok: false, error: 'Thiếu API chrome.downloads.search.' };
      }
      const items = await chromeApi.downloads.search({ id: downloadId });
      const item =
        Array.isArray(items)
          ? items.find((entry) => entry && entry.id === downloadId) || null
          : null;
      return { ok: true, item };
    }

    case 'SW_CANCEL_BROWSER_DOWNLOAD': {
      const downloadId = Number(payload.downloadId);
      if (
        Number.isFinite(downloadId) &&
        chromeApi.downloads &&
        typeof chromeApi.downloads.cancel === 'function'
      ) {
        try {
          await chromeApi.downloads.cancel(downloadId);
        } catch {
          // best-effort
        }
      }
      return { ok: true };
    }

    case 'SW_NATIVE_ABORT_PAUSED': {
      await abortPausedNativeTemp(payload.destDir, payload.tempName);
      return { ok: true };
    }

    case 'SW_SCAN_FILE': {
      const scan = await scanNativeFile(payload.path);
      return { ok: true, scan };
    }

    case 'SW_OFFSCREEN_ACTIVITY': {
      const activeCount = Number(payload.activeCount) || 0;
      if (activeCount > 0) {
        cancelOffscreenIdleClose();
      } else {
        scheduleOffscreenIdleClose(chromeApi);
      }
      return { ok: true };
    }

    case 'SW_GET_COOKIES': {
      const targetUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
      if (!isHttpUrl(targetUrl)) return { ok: true, cookie: '' };
      if (!chromeApi || !chromeApi.cookies || typeof chromeApi.cookies.getAll !== 'function') {
        return { ok: true, cookie: '' };
      }
      try {
        const list = await chromeApi.cookies.getAll({ url: targetUrl });
        const header = Array.isArray(list)
          ? list
              .filter((c) => c && typeof c.name === 'string' && c.name.length > 0)
              .map((c) => `${c.name}=${c.value || ''}`)
              .join('; ')
          : '';
        return { ok: true, cookie: header };
      } catch {
        return { ok: true, cookie: '' };
      }
    }

    default:
      return { ok: false, error: `Lệnh không được hỗ trợ: ${String(type || '')}` };
  }
}

/**
 * Cầu nối Native Messaging giữa `offscreen.js` (không có `connectNative`) và
 * `SegmentedDownloaderHost.exe` thông qua port `native-bridge`.
 *
 * @param {chrome.runtime.Port} port
 */
function handleRuntimeConnect(port) {
  const chromeApi = getChrome();
  const selfId = chromeApi && chromeApi.runtime ? chromeApi.runtime.id : undefined;
  if (!port || port.name !== 'native-bridge') return;
  if (!port.sender || !selfId || port.sender.id !== selfId) {
    try { port.disconnect(); } catch {}
    return;
  }

  let nativePort = null;
  let closed = false;

  const closeBoth = (errorMessage = '') => {
    if (closed) return;
    closed = true;
    if (errorMessage) {
      try { port.postMessage({ __bridgeError: errorMessage }); } catch {}
    }
    try { port.disconnect(); } catch {}
    if (nativePort) {
      try { nativePort.disconnect(); } catch {}
      nativePort = null;
    }
  };

  try {
    nativePort = chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    closeBoth(error && error.message ? error.message : 'Không kết nối được tới native helper.');
    return;
  }

  nativePort.onMessage.addListener((msg) => {
    if (closed) return;
    try { port.postMessage(msg); } catch { closeBoth(); }
  });

  nativePort.onDisconnect.addListener(() => {
    const lastError = chromeApi.runtime && chromeApi.runtime.lastError;
    closeBoth(
      lastError && lastError.message
        ? lastError.message
        : 'Native helper đã ngắt kết nối giữa chừng.',
    );
  });

  port.onMessage.addListener((msg) => {
    if (closed || !nativePort) return;
    try { nativePort.postMessage(msg); }
    catch (error) {
      closeBoth(error && error.message ? error.message : 'Không gửi được dữ liệu tới native helper.');
    }
  });

  port.onDisconnect.addListener(() => {
    closeBoth();
  });
}

/**
 * Runtime message from our own manager/popup page or offscreen document:
 * - `register-export-filename`: register blob export name (same as before);
 * - `take-pending-capture`: action popup lấy URL/tên của lượt tải vừa bắt (one-shot);
 * - `target === 'service-worker'`: điều phối giữa UI và offscreen + chạy API chỉ có trên SW.
 *
 * @param {unknown} message
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @param {(response?: unknown) => void} sendResponse
 */
function handleRuntimeMessage(message, sender, sendResponse) {
  try {
    const chromeApi = getChrome();
    const selfId = chromeApi && chromeApi.runtime ? chromeApi.runtime.id : undefined;
    if (!message || typeof message !== 'object') return;

    // Bỏ qua các message hướng tới offscreen hoặc UI để không tranh sendResponse.
    if (message.target === 'offscreen' || message.target === 'ui') return;

    if (message.target === 'service-worker') {
      if (!sender || !selfId || sender.id !== selfId) {
        sendResponse({ ok: false, error: 'Unauthorized sender.' });
        return;
      }
      handleServiceWorkerCommand(chromeApi, message)
        .then((response) => {
          try {
            sendResponse(response);
          } catch {
            // kênh đã đóng
          }
        })
        .catch((error) => {
          try {
            sendResponse({
              ok: false,
              error: error && error.message ? error.message : String(error || 'Lỗi không xác định.'),
            });
          } catch {
            // kênh đã đóng
          }
        });
      return true;
    }

    if (message.type === 'take-pending-capture') {
      let managerBase = '';
      try {
        managerBase = chromeApi && chromeApi.runtime ? chromeApi.runtime.getURL(MANAGER_PAGE) : '';
      } catch {
        managerBase = '';
      }
      const fromManager =
        Boolean(sender) &&
        Boolean(selfId) &&
        sender.id === selfId &&
        typeof sender.url === 'string' &&
        managerBase !== '' &&
        sender.url.startsWith(managerBase);
      if (!fromManager) {
        sendResponse({ ok: false });
        return;
      }
      sendResponse({ ok: true, capture: takePendingCapture() });
      return;
    }

    if (message.type !== 'register-export-filename') return;
    if (!sender || !selfId || sender.id !== selfId) {
      sendResponse({ ok: false });
      return;
    }
    const ok = registerExportFilename(message.url, message.filename);
    sendResponse({ ok });
  } catch {
    try { sendResponse({ ok: false }); } catch {}
  }
}

/**
 * Dự phòng: nếu `action.onClicked` có bắn (manifest không có default_popup hoặc
 * trình duyệt cũ), mở manager không query trong cửa sổ popup nhỏ.
 * @returns {void}
 */
function handleActionClick() {
  const chromeApi = getChrome();
  if (!chromeApi) return;
  try {
    openManagerEntry(chromeApi, chromeApi.runtime.getURL(MANAGER_PAGE));
  } catch {
    // Best-effort: action click không được tạo unhandled error.
  }
}

/**
 * Đăng ký listener khi chạy trong extension. Trong Node (test import) không có
 * `globalThis.chrome` nên bỏ qua; các helper vẫn dùng được.
 * @param {typeof chrome} chromeApi
 */
function registerListeners(chromeApi) {
  try {
    if (chromeApi.action && chromeApi.action.onClicked) {
      chromeApi.action.onClicked.addListener(handleActionClick);
    }
  } catch {
    // Không đăng ký được action listener thì bỏ qua.
  }
  try {
    if (chromeApi.runtime && chromeApi.runtime.onMessage) {
      chromeApi.runtime.onMessage.addListener(handleRuntimeMessage);
    }
  } catch {
    // Không đăng ký được message listener thì bỏ qua (export sẽ rơi về tên mặc định).
  }
  try {
    if (chromeApi.runtime && chromeApi.runtime.onConnect) {
      chromeApi.runtime.onConnect.addListener(handleRuntimeConnect);
    }
  } catch {
    // Không đăng ký được port listener thì bỏ qua.
  }
  try {
    if (chromeApi.downloads && chromeApi.downloads.onDeterminingFilename) {
      chromeApi.downloads.onDeterminingFilename.addListener(handleDeterminingFilename);
    }
  } catch {
    // Không đăng ký được listener thì bỏ qua (helper vẫn export).
  }
}

const chromeAtLoad = getChrome();
if (chromeAtLoad) {
  registerListeners(chromeAtLoad);
}
