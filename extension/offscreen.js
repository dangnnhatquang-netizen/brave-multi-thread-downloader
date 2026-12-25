/**
 * Offscreen Document engine của Segmented Downloader (Manifest V3).
 *
 * Hỗ trợ:
 * 1. Tải song song nhiều file độc lập (`downloads = new Map()`, `MAX_CONCURRENT_FILES = 3`).
 * 2. Direct `writeAt` qua Native Helper (`mode: 'native'`): khi có `destDir` + native helper,
 *    ghi thẳng từng chunk tải xong vào `.sd-part-*.tmp` trong thư mục đích qua `saveWriteAt`,
 *    bỏ qua hoàn toàn bước trung gian OPFS. Khi chưa chọn thư mục đích hoặc không có helper,
 *    tự dùng OPFS tạm + xuất Blob qua Service Worker (`mode: 'opfs'`).
 * 3. Tạm dừng / Tiếp tục (Pause / Resume):
 *    - Lưu metadata tiến độ (id, url, filename, destDir, totalSize, chunkSize, etag,
 *      lastModified, completedSegments, mode, tempName) vào `.meta.json` cạnh file tạm
 *      (luồng native) hoặc `localStorage` (luồng OPFS — không cần thêm quyền `storage`).
 *    - Khi Resume: probe lại kiểm tra `ETag` / `Last-Modified` / `totalBytes`; nếu khớp thì
 *      chỉ tải các segment còn thiếu và giữ nguyên tiến độ `%`.
 *    - Khi tải xong 100% hoặc Hủy tải: xóa sạch cả file tạm lẫn `.meta.json` / metadata.
 */

import {
  validateHttpUrl,
  normalizeThreads,
  chooseAutoThreads,
  chooseHostDirectThreads,
  chooseChunkSize,
  sanitizeFilename,
  isDangerousExtension,
} from './lib/http.js';
import { probeDownload, downloadSegments } from './lib/download.js';
import {
  isOpfsSupported,
  createDownloadId,
  createOpfsWriter,
  deleteOpfsTempFile,
  cleanupStaleTempFiles,
} from './lib/file-writer.js';
import { createNativeDirectWriter, startNativeDirectDownload } from './lib/native.js';

export const MAX_CONCURRENT_FILES = 3;

const DEFAULT_FILENAME = 'download.bin';
const MAX_ERROR_LENGTH = 240;
const PROGRESS_THROTTLE_MS = 350;
const PROGRESS_HEARTBEAT_MS = 400;
const BROWSER_DOWNLOAD_POLL_MS = 300;
const OPFS_META_PREFIX = 'segmentedDownloader.opfsMeta.';
const INVALID_URL_MESSAGE = 'Link không hợp lệ. Chỉ hỗ trợ URL http:// hoặc https://.';

/** @type {Map<string, any>} */
const downloads = new Map();

/** @type {ReturnType<typeof setInterval> | null} */
let heartbeatTimer = null;

// ---------------------------------------------------------------------------
// Helpers thuần (export để test)
// ---------------------------------------------------------------------------

/**
 * Kiểm tra metadata probe mới khi Resume có khớp với lượt tải đang tạm dừng không.
 * @param {object} savedMeta
 * @param {object} freshProbe
 * @returns {{ok: boolean, reason: string}}
 */
export function verifyResumeProbe(savedMeta, freshProbe) {
  if (!freshProbe || freshProbe.supportsRanges !== true) {
    return {
      ok: false,
      reason: 'Server không còn hỗ trợ chia đoạn (HTTP Range). Hãy hủy và tải lại từ đầu.',
    };
  }
  const savedTotal = Number(savedMeta?.totalBytes);
  const freshTotal = Number(freshProbe.totalBytes);
  if (!Number.isFinite(freshTotal) || freshTotal <= 0 || freshTotal !== savedTotal) {
    return {
      ok: false,
      reason: 'Dung lượng file trên máy chủ đã thay đổi. Hãy hủy và tải lại từ đầu.',
    };
  }
  if (savedMeta?.etag && freshProbe.etag && savedMeta.etag !== freshProbe.etag) {
    return {
      ok: false,
      reason: 'File trên máy chủ đã thay đổi (ETag không khớp). Hãy hủy và tải lại từ đầu.',
    };
  }
  if (
    !savedMeta?.etag &&
    savedMeta?.lastModified &&
    freshProbe.lastModified &&
    savedMeta.lastModified !== freshProbe.lastModified
  ) {
    return {
      ok: false,
      reason: 'File trên máy chủ đã thay đổi (Last-Modified không khớp). Hãy hủy và tải lại từ đầu.',
    };
  }
  return { ok: true, reason: '' };
}

function makeAbortError(message = 'Đã hủy.') {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, 'AbortError');
    } catch {
      // fallthrough
    }
  }
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isAbortError(error) {
  if (!error) return false;
  if (error.name === 'AbortError') return true;
  return (
    typeof DOMException === 'function' &&
    error instanceof DOMException &&
    error.name === 'AbortError'
  );
}

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  throw makeAbortError('Đã hủy.');
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError('Đã hủy.'));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(makeAbortError('Đã hủy.'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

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
  if (cleaned.length > MAX_ERROR_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_ERROR_LENGTH)}…`;
  }
  return cleaned || fallback;
}

function resolveFinalFilename(probe, nameHint, explicitFilename) {
  const explicit = explicitFilename ? sanitizeFilename(explicitFilename) : '';
  if (explicit && explicit !== DEFAULT_FILENAME) return explicit;
  const probeName = probe?.filename ? sanitizeFilename(probe.filename) : '';
  const hint = nameHint ? sanitizeFilename(nameHint) : '';
  const chosen =
    probeName && probeName !== DEFAULT_FILENAME ? probeName : hint || DEFAULT_FILENAME;
  return sanitizeFilename(chosen, DEFAULT_FILENAME);
}

function isTaskActive(task) {
  return (
    task &&
    (task.status === 'probing' ||
      task.status === 'downloading' ||
      task.status === 'exporting')
  );
}

function countActiveDownloads() {
  let active = 0;
  for (const task of downloads.values()) {
    if (isTaskActive(task)) active += 1;
  }
  return active;
}

function countRunningOrQueuedDownloads() {
  let count = 0;
  for (const task of downloads.values()) {
    if (
      task.status === 'queued' ||
      task.status === 'probing' ||
      task.status === 'downloading' ||
      task.status === 'exporting' ||
      task.scanStatus === 'scanning'
    ) {
      count += 1;
    }
  }
  return count;
}

let lastReportedActiveCount = -1;
function notifyServiceWorkerActivity() {
  const activeCount = countRunningOrQueuedDownloads();
  if (activeCount === lastReportedActiveCount) return;
  lastReportedActiveCount = activeCount;
  void sendToServiceWorker('SW_OFFSCREEN_ACTIVITY', { activeCount }).catch(() => {});
}

function hasDownloadingTask() {
  for (const task of downloads.values()) {
    if (task.status === 'downloading') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Metadata cho Pause / Resume (OPFS -> localStorage, Native -> .meta.json)
// ---------------------------------------------------------------------------

function buildTaskMeta(task) {
  return {
    id: task.downloadId,
    url: task.url,
    filename: task.filename,
    destDir: task.destDir,
    totalSize: task.totalBytes,
    chunkSize: task.chunkSize,
    etag: task.etag,
    lastModified: task.lastModified,
    completedSegments: Array.from(task.completedSegments).sort((a, b) => a - b),
    mode: task.mode,
    tempName: task.tempName,
    updatedAt: Date.now(),
  };
}

function saveOpfsMeta(downloadId, meta) {
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.setItem(`${OPFS_META_PREFIX}${downloadId}`, JSON.stringify(meta));
    }
  } catch {
    // best-effort
  }
}

function deleteOpfsMeta(downloadId) {
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.removeItem(`${OPFS_META_PREFIX}${downloadId}`);
    }
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Giao tiếp với Service Worker (Blob export & Native cleanup)
// ---------------------------------------------------------------------------

function sendToServiceWorker(type, payload = {}) {
  return new Promise((resolve, reject) => {
    const runtime = globalThis.chrome && globalThis.chrome.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') {
      reject(new Error('Thiếu chrome.runtime.sendMessage trong offscreen.'));
      return;
    }
    try {
      runtime.sendMessage({ target: 'service-worker', type, payload }, (response) => {
        const lastError = runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message || 'Không gửi được lệnh tới service worker.'));
          return;
        }
        if (!response || typeof response !== 'object') {
          reject(new Error('Service worker trả về phản hồi không hợp lệ.'));
          return;
        }
        if (response.ok !== true) {
          reject(new Error(response.error || 'Service worker báo lỗi.'));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function exportBlobViaServiceWorker(file, filename, { signal, contentType = '' } = {}) {
  throwIfAborted(signal);
  let blobUrl = null;
  let downloadId = null;

  try {
    const safeName = sanitizeFilename(filename, DEFAULT_FILENAME);
    let mime = typeof contentType === 'string' ? contentType.trim() : '';
    if (!mime || !/^[\w.+-]+\/[\w.+-]+/i.test(mime)) {
      mime = 'application/octet-stream';
    }
    let exportBlob = new Blob([file], { type: mime });
    blobUrl = URL.createObjectURL(exportBlob);
    exportBlob = null;
    throwIfAborted(signal);

    const started = await sendToServiceWorker('SW_START_BLOB_DOWNLOAD', {
      url: blobUrl,
      filename: safeName,
    });
    downloadId = started.downloadId;
    throwIfAborted(signal);

    let cancelSent = false;
    const cancelOnce = () => {
      if (cancelSent || downloadId === null) return Promise.resolve();
      cancelSent = true;
      return sendToServiceWorker('SW_CANCEL_BROWSER_DOWNLOAD', { downloadId }).catch(() => {});
    };
    const onAbort = () => { void cancelOnce(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      for (;;) {
        throwIfAborted(signal);
        const { item } = await sendToServiceWorker('SW_CHECK_BROWSER_DOWNLOAD', { downloadId });
        throwIfAborted(signal);
        if (!item) {
          await cancelOnce();
          throw new Error('Không tìm thấy lượt tải xuất file trong trình duyệt.');
        }
        if (item.state === 'complete') return { downloadId };
        if (item.state === 'interrupted') {
          const detail = item.error ? ` (mã lỗi: ${item.error})` : '';
          throw new Error(`Không lưu được file vào thư mục Downloads: lượt tải bị gián đoạn${detail}.`);
        }
        await sleepAbortable(BROWSER_DOWNLOAD_POLL_MS, signal);
      }
    } catch (error) {
      if (isAbortError(error) || (signal && signal.aborted)) {
        await cancelOnce();
        throw makeAbortError('Đã hủy lưu file.');
      }
      throw error;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  } finally {
    if (blobUrl !== null) {
      try { URL.revokeObjectURL(blobUrl); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Snapshot & phát tiến độ sang UI
// ---------------------------------------------------------------------------

function updateTaskSpeed(task) {
  const now = performance.now();
  const tracker = task.speedTracker;
  const bytes = task.downloadedBytes;
  const elapsed = (now - tracker.lastTime) / 1000;

  if (elapsed >= 0.35) {
    const instant = Math.max(0, bytes - tracker.lastBytes) / elapsed;
    tracker.rate = tracker.rate > 0 ? tracker.rate * 0.7 + instant * 0.3 : instant;
    tracker.lastTime = now;
    tracker.lastBytes = bytes;
  }

  if (bytes <= 0 || !(tracker.rate > 0)) {
    task.speedBytesPerSec = 0;
    task.etaSeconds = null;
    return;
  }

  task.speedBytesPerSec = tracker.rate;
  if (!(task.totalBytes > 0)) {
    task.etaSeconds = null;
    return;
  }
  const remaining = Math.max(0, task.totalBytes - bytes);
  task.etaSeconds = remaining <= 0 ? 0 : remaining / tracker.rate;
}

function resetTaskSpeed(task) {
  task.speedTracker.lastTime = performance.now();
  task.speedTracker.lastBytes = task.downloadedBytes;
  task.speedTracker.rate = 0;
  task.speedBytesPerSec = 0;
  task.etaSeconds = null;
}

function serializeTask(task) {
  if (!task) return null;
  const canPause = task.status === 'downloading' && !task.pausing;
  const canResume = task.status === 'paused';
  const canCancel =
    task.status === 'queued' ||
    task.status === 'paused' ||
    ((task.status === 'probing' || task.status === 'downloading' || task.status === 'exporting') &&
      Boolean(task.controller && !task.controller.signal.aborted));

  return {
    downloadId: task.downloadId,
    url: task.url,
    filename: task.filename,
    destDir: task.destDir,
    mode: task.mode,
    threads: task.threads,
    chunkSize: task.chunkSize,
    useCookies: task.useCookies,
    status: task.status,
    statusText: task.statusText,
    error: task.error,
    savedPath: task.savedPath || '',
    motwApplied: task.motwApplied === true,
    isDangerous: isDangerousExtension(task.filename),
    scanStatus: task.scanStatus || '',
    scanMessage: task.scanMessage || '',
    downloadedBytes: task.downloadedBytes,
    totalBytes: task.totalBytes,
    completedChunks: task.completedChunks,
    totalChunks: task.totalChunks,
    percent: task.percent,
    speedBytesPerSec: task.status === 'downloading' ? task.speedBytesPerSec : 0,
    etaSeconds: task.status === 'downloading' ? task.etaSeconds : null,
    canPause,
    canResume,
    canCancel,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt || null,
  };
}

function getAllSnapshots() {
  const list = [];
  for (const task of downloads.values()) {
    list.push(serializeTask(task));
  }
  return list.reverse();
}

function broadcastTaskProgress(task, force = false) {
  const now = Date.now();
  if (task) {
    if (!force && now - task.lastBroadcastAt < PROGRESS_THROTTLE_MS) return;
    task.lastBroadcastAt = now;
    task.updatedAt = now;
  }

  try {
    const runtime = globalThis.chrome && globalThis.chrome.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') return;
    const maybePromise = runtime.sendMessage({
      target: 'ui',
      type: 'DOWNLOAD_PROGRESS',
      downloadId: task ? task.downloadId : null,
      task: task ? serializeTask(task) : null,
      downloads: getAllSnapshots(),
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Popup/manager đang đóng
  }
}

function ensureProgressHeartbeat() {
  if (!hasDownloadingTask()) {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    return;
  }
  if (heartbeatTimer !== null) return;

  heartbeatTimer = setInterval(() => {
    if (!hasDownloadingTask()) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      return;
    }
    let lastTask = null;
    for (const task of downloads.values()) {
      if (task.status === 'downloading') {
        updateTaskSpeed(task);
        lastTask = task;
      }
    }
    if (lastTask) broadcastTaskProgress(lastTask, true);
  }, PROGRESS_HEARTBEAT_MS);
}

// ---------------------------------------------------------------------------
// Hàng đợi & thực thi độc lập từng task (Native Direct writeAt / OPFS)
// ---------------------------------------------------------------------------

function pumpQueue() {
  while (countActiveDownloads() < MAX_CONCURRENT_FILES) {
    let nextTask = null;
    for (const task of downloads.values()) {
      if (task.status === 'queued') {
        nextTask = task;
        break;
      }
    }
    if (!nextTask) break;

    nextTask.status = 'probing';
    nextTask.pausing = false;
    nextTask.controller = new AbortController();
    nextTask.statusText = nextTask.resuming ? 'Đang kiểm tra để tiếp tục tải...' : 'Đang chuẩn bị tải...';
    broadcastTaskProgress(nextTask, true);
    void runTask(nextTask);
  }
  notifyServiceWorkerActivity();
}

async function runTask(task) {
  const controller = task.controller || new AbortController();
  task.controller = controller;
  const isResuming = task.resuming === true;
  task.resuming = false;

  let writer = null;
  let writerClosed = false;
  let nativeJob = null;
  let nativePausePromise = null;

  try {
    throwIfAborted(controller.signal);

    // 1) Probe: khi Resume luôn probe lại để xác minh ETag/Last-Modified/totalBytes.
    let probe = task.probe;
    if (isResuming || !probe || probe.supportsRanges !== true || !(Number(probe.totalBytes) > 0)) {
      task.status = 'probing';
      task.statusText = isResuming
        ? 'Đang xác minh file trên máy chủ để tiếp tục...'
        : 'Đang kiểm tra link...';
      broadcastTaskProgress(task, true);

      const freshProbe = await probeDownload(task.url, {
        credentials: task.useCookies ? 'include' : 'omit',
        fallbackName: task.nameHint || task.filename || DEFAULT_FILENAME,
        signal: controller.signal,
      });
      throwIfAborted(controller.signal);

      if (isResuming) {
        const check = verifyResumeProbe(
          {
            totalBytes: task.totalBytes,
            etag: task.etag,
            lastModified: task.lastModified,
          },
          freshProbe,
        );
        if (!check.ok) {
          task.controller = null;
          task.status = 'paused';
          task.error = check.reason;
          task.statusText = 'Không thể tiếp tục (file nguồn đã đổi).';
          broadcastTaskProgress(task, true);
          return;
        }
      }

      probe = freshProbe;
      task.probe = probe;
      task.etag = probe.etag || null;
      task.lastModified = probe.lastModified || null;
      task.contentType = probe.contentType || '';
      if (!isResuming) {
        task.filename = resolveFinalFilename(probe, task.nameHint, task.filename);
      }
    }

    const total = Number(probe.totalBytes);
    const rangesOk = probe.supportsRanges === true && Number.isFinite(total) && total > 0;
    if (!rangesOk) {
      throw new Error('Server không hỗ trợ chia đoạn (HTTP Range).');
    }

    let threads =
      task.autoThreads === true
        ? chooseAutoThreads(total, probe.supportsRanges === true)
        : normalizeThreads(task.threads);

    // Native Direct Engine (C# host tự mở nhiều socket TCP + ghi thẳng đĩa): host chịu tới
    // 16 kết nối độc lập và đo nội bộ cho thấy scale gần tuyến tính theo số luồng khi server
    // bóp băng thông mỗi kết nối. Dùng đường cong tích cực hơn (đạt 16 sớm hơn) so với engine
    // fetch/trình duyệt; chỉ khi bật direct engine và người dùng để auto. Đường OPFS/native-IPC
    // cũ và lựa chọn số luồng thủ công giữ nguyên `threads` ở trên.
    const hostDirectAuto =
      task.autoThreads === true &&
      task.mode === 'native' &&
      Boolean(task.destDir) &&
      task.useNativeDirectEngine === true;
    if (hostDirectAuto) {
      threads = chooseHostDirectThreads(total, probe.supportsRanges === true);
    }

    const effectiveChunkSize =
      isResuming && task.chunkSize > 0
        ? task.chunkSize
        : task.chunkSize && task.chunkSize > 0
          ? task.chunkSize
          : chooseChunkSize(total, threads);
    const totalChunks = Math.max(1, Math.ceil(total / effectiveChunkSize));

    task.threads = threads;
    task.chunkSize = effectiveChunkSize;
    task.totalBytes = total;
    task.totalChunks = totalChunks;
    if (!isResuming) {
      task.downloadedBytes = 0;
      task.committedBytes = 0;
      task.completedChunks = 0;
      task.completedSegments.clear();
      task.percent = 0;
    } else {
      task.committedBytes = task.downloadedBytes || 0;
    }

    // 2) Chọn engine tải:
    //    - Native Host + bật đa socket TCP trực tiếp -> Native Host tự mở tới 16 socket TCP ghi thẳng ra đĩa (NDM/IDM-style).
    //    - Native Host + tắt đa socket TCP -> trình duyệt fetch() + ghi thẳng ra đĩa qua saveWriteAt (không qua OPFS).
    //    - Không có Native Host -> trình duyệt fetch() + OPFS tạm rồi xuất ra Downloads.
    const useNative = task.mode === 'native' && Boolean(task.destDir);
    if (useNative && task.useNativeDirectEngine === true) {
      let cookieHeader = '';
      if (task.useCookies) {
        try {
          const cookieRes = await sendToServiceWorker('SW_GET_COOKIES', {
            url: probe.finalUrl || task.url,
          });
          if (cookieRes && typeof cookieRes.cookie === 'string') {
            cookieHeader = cookieRes.cookie;
          }
        } catch {
          cookieHeader = '';
        }
      }
      throwIfAborted(controller.signal);

      nativeJob = await startNativeDirectDownload({
        downloadId: task.downloadId,
        url: probe.finalUrl || task.url,
        destDir: task.destDir,
        filename: task.filename,
        totalBytes: total,
        threads,
        ifRange: probe.ifRange || '',
        cookie: cookieHeader,
        userAgent: (globalThis.navigator && globalThis.navigator.userAgent) || '',
        checkMagicBytes: task.securityOptions.checkMagicBytes,
        applyMotw: task.securityOptions.applyMotw,
        resumeTempName: isResuming ? task.tempName : '',
        ranges: isResuming && Array.isArray(task.nativeRanges) ? task.nativeRanges : null,
        portConnector: () => globalThis.chrome.runtime.connect({ name: 'native-bridge' }),
        onProgress: ({ downloadedBytes: dl }) => {
          if (controller.signal.aborted) return;
          const live = Math.min(total, Math.max(0, Number(dl) || 0));
          task.downloadedBytes = live;
          task.committedBytes = live;
          task.totalBytes = total;
          task.percent = total > 0 ? Math.min(100, (live / total) * 100) : 0;
          updateTaskSpeed(task);
          broadcastTaskProgress(task, false);
        },
      });
      task.nativeJob = nativeJob;
      task.tempName = nativeJob.tempName;
      task.destDir = nativeJob.destDir;
      task.filename = nativeJob.filename || task.filename;

      const onNativeAbort = () => {
        if (!nativeJob) return;
        if (task.pausing === true) {
          nativePausePromise = nativeJob
            .pause(buildTaskMeta(task))
            .then((paused) => {
              if (paused) {
                task.tempName = paused.tempName || task.tempName;
                task.nativeRanges = Array.isArray(paused.remainingRanges)
                  ? paused.remainingRanges
                  : null;
                if (Number.isFinite(paused.downloadedBytes) && paused.downloadedBytes >= 0) {
                  task.committedBytes = Math.min(total, paused.downloadedBytes);
                }
              }
            })
            .catch(() => {});
        } else {
          void nativeJob.cancel().catch(() => {});
        }
      };
      controller.signal.addEventListener('abort', onNativeAbort, { once: true });

      task.status = 'downloading';
      task.error = '';
      task.statusText = `Đang tải trực tiếp qua Native Host (${threads} socket TCP)...`;
      resetTaskSpeed(task);
      ensureProgressHeartbeat();
      broadcastTaskProgress(task, true);

      let saved;
      try {
        saved = await nativeJob.done;
      } finally {
        controller.signal.removeEventListener('abort', onNativeAbort);
      }

      task.nativeJob = null;
      nativeJob = null;
      task.nativeRanges = null;
      task.tempName = '';
      task.controller = null;
      task.downloadedBytes = total;
      task.committedBytes = total;
      task.completedChunks = totalChunks;
      task.percent = 100;
      task.speedBytesPerSec = 0;
      task.etaSeconds = 0;
      task.savedPath = saved && saved.path ? saved.path : task.destDir;
      task.filename = (saved && saved.filename) || task.filename;
      task.motwApplied = saved && saved.motwApplied === true;

      if (task.securityOptions.scanWithDefender && task.savedPath) {
        task.scanStatus = 'scanning';
        task.scanMessage = 'Đang quét bằng Windows Defender...';
        task.statusText = 'Đang quét bằng Windows Defender...';
        broadcastTaskProgress(task, true);
        try {
          const res = await sendToServiceWorker('SW_SCAN_FILE', { path: task.savedPath });
          const scan = res && res.scan ? res.scan : null;
          task.scanStatus = scan && scan.status ? scan.status : 'error';
          task.scanMessage = (scan && scan.message) || '';
          if (task.scanStatus === 'threat') {
            task.error =
              task.scanMessage || 'Windows Defender phát hiện mối đe dọa trong file này!';
          }
        } catch (scanErr) {
          task.scanStatus = 'error';
          task.scanMessage = `Không quét được bằng Windows Defender: ${safeDetail(scanErr, 'lỗi không rõ')}.`;
        }
      }

      task.completedAt = Date.now();
      task.status = 'completed';
      if (task.scanStatus !== 'threat') task.error = '';
      task.statusText = `Hoàn tất: ${task.savedPath}`;
      ensureProgressHeartbeat();
      broadcastTaskProgress(task, true);
      return;
    }

    if (useNative) {
      writer = await createNativeDirectWriter({
        destDir: task.destDir,
        filename: task.filename,
        totalBytes: total,
        resumeTempName: isResuming ? task.tempName : '',
        signal: controller.signal,
        portConnector: () => globalThis.chrome.runtime.connect({ name: 'native-bridge' }),
      });
      task.tempName = writer.tempName;
      task.destDir = writer.destDir;
      task.filename = writer.filename || task.filename;
      await writer.saveMeta(buildTaskMeta(task));
    } else {
      if (!isOpfsSupported()) {
        throw new Error('Trình duyệt không hỗ trợ OPFS để ghi file tạm.');
      }
      task.mode = 'opfs';
      writer = await createOpfsWriter({
        resumeTempName: isResuming ? task.tempName : '',
      });
      task.tempName = writer.tempName;
      saveOpfsMeta(task.downloadId, buildTaskMeta(task));
    }

    task.writer = writer;
    throwIfAborted(controller.signal);

    // 3) Tải song song (bỏ qua các segment đã tải xong nếu là Resume).
    task.status = 'downloading';
    task.error = '';
    task.statusText =
      task.mode === 'native'
        ? 'Đang tải và ghi trực tiếp vào thư mục đích...'
        : 'Đang tải (OPFS)...';
    resetTaskSpeed(task);
    ensureProgressHeartbeat();
    broadcastTaskProgress(task, true);

    await downloadSegments({
      url: task.url,
      totalBytes: total,
      filename: task.filename,
      checkMagicBytes: task.securityOptions.checkMagicBytes,
      threads,
      chunkSize: effectiveChunkSize,
      writer,
      credentials: task.useCookies ? 'include' : 'omit',
      ifRange: probe.ifRange ?? null,
      signal: controller.signal,
      completedSegments: task.completedSegments,
      onSegmentComplete: (segmentIndex) => {
        task.completedSegments.add(segmentIndex);
        if (task.mode === 'opfs') {
          saveOpfsMeta(task.downloadId, buildTaskMeta(task));
        }
      },
      onProgress: (payload) => {
        if (controller.signal.aborted) return;
        const downloaded = Math.min(total, Number(payload?.downloadedBytes) || 0);
        const completedChunks = Number(payload?.completedChunks) || 0;
        const reportedChunks =
          Number(payload?.totalChunks) > 0 ? Number(payload.totalChunks) : totalChunks;
        task.committedBytes = downloaded;
        task.downloadedBytes = Math.max(downloaded, Math.min(total, task.downloadedBytes || 0));
        task.totalBytes = total;
        task.completedChunks = completedChunks;
        task.totalChunks = reportedChunks;
        task.percent = total > 0 ? Math.min(100, (task.downloadedBytes / total) * 100) : 0;
        updateTaskSpeed(task);
        broadcastTaskProgress(task, false);
      },
      onStreamProgress: (payload) => {
        if (controller.signal.aborted) return;
        const live = Math.min(
          total,
          Math.max(task.committedBytes || 0, Number(payload?.downloadedBytes) || 0),
        );
        task.downloadedBytes = live;
        task.totalBytes = total;
        task.percent = total > 0 ? Math.min(100, (live / total) * 100) : 0;
        updateTaskSpeed(task);
        broadcastTaskProgress(task, false);
      },
    });

    // 4) Hoàn tất 100% các đoạn.
    task.downloadedBytes = total;
    task.completedChunks = totalChunks;
    task.percent = 100;
    task.speedBytesPerSec = 0;
    task.etaSeconds = 0;

    if (task.mode === 'native') {
      task.status = 'exporting';
      task.statusText = 'Đang hoàn tất file tại thư mục đích...';
      broadcastTaskProgress(task, true);

      const saved = await writer.close({ applyMotw: task.securityOptions.applyMotw });
      writerClosed = true;
      task.writer = null;
      task.tempName = '';
      task.controller = null;

      task.savedPath = saved && saved.path ? saved.path : task.destDir;
      task.filename = (saved && saved.filename) || task.filename;
      task.motwApplied = saved && saved.motwApplied === true;

      // Quét Windows Defender sau khi lưu xong chỉ khi người dùng bật tùy chọn.
      if (task.securityOptions.scanWithDefender && task.savedPath) {
        task.scanStatus = 'scanning';
        task.scanMessage = 'Đang quét bằng Windows Defender...';
        task.statusText = 'Đang quét bằng Windows Defender...';
        broadcastTaskProgress(task, true);
        try {
          const res = await sendToServiceWorker('SW_SCAN_FILE', { path: task.savedPath });
          const scan = res && res.scan ? res.scan : null;
          task.scanStatus = scan && scan.status ? scan.status : 'error';
          task.scanMessage = (scan && scan.message) || '';
          if (task.scanStatus === 'threat') {
            task.error = task.scanMessage || 'Windows Defender phát hiện mối đe dọa trong file này!';
          }
        } catch (scanErr) {
          task.scanStatus = 'error';
          task.scanMessage = `Không quét được bằng Windows Defender: ${safeDetail(scanErr, 'lỗi không rõ')}.`;
        }
      }

      task.completedAt = Date.now();
      task.status = 'completed';
      if (task.scanStatus !== 'threat') task.error = '';
      task.statusText = `Hoàn tất: ${task.savedPath}`;
    } else {
      await writer.close();
      writerClosed = true;
      task.status = 'exporting';
      task.statusText = 'Đang lưu file vào thư mục Downloads...';
      broadcastTaskProgress(task, true);
      throwIfAborted(controller.signal);

      const file = await writer.getFile();
      throwIfAborted(controller.signal);

      await exportBlobViaServiceWorker(file, task.filename, {
        signal: controller.signal,
        contentType: task.contentType || '',
      });
      throwIfAborted(controller.signal);

      try { await writer.dispose(); } catch {}
      deleteOpfsMeta(task.downloadId);
      task.writer = null;
      task.tempName = '';
      task.controller = null;

      task.completedAt = Date.now();
      task.status = 'completed';
      task.error = '';
      task.statusText = `Hoàn tất (Downloads): ${task.filename}`;
    }

    ensureProgressHeartbeat();
    broadcastTaskProgress(task, true);
  } catch (error) {
    const aborted = controller.signal.aborted || isAbortError(error);
    const isPauseFlow = aborted && task.pausing === true;

    if (isPauseFlow) {
      // Tạm dừng: giữ nguyên file tạm và lưu metadata tiến độ để Resume sau.
      if (nativePausePromise) {
        try { await nativePausePromise; } catch {}
        task.nativeJob = null;
        nativeJob = null;
      } else {
        const meta = buildTaskMeta(task);
        if (writer && !writerClosed) {
          try {
            if (task.mode === 'native') {
              await writer.pause(meta);
            } else {
              await writer.pause();
              saveOpfsMeta(task.downloadId, meta);
            }
          } catch {
            // best-effort
          }
        } else if (task.mode === 'opfs') {
          saveOpfsMeta(task.downloadId, meta);
        }
      }
      task.writer = null;
      task.nativeJob = null;
      task.controller = null;
      task.pausing = false;
      task.downloadedBytes = Math.min(task.totalBytes || 0, task.committedBytes || 0);
      task.percent =
        task.totalBytes > 0 ? Math.min(100, (task.downloadedBytes / task.totalBytes) * 100) : 0;
      task.status = 'paused';
      task.error = '';
      task.speedBytesPerSec = 0;
      task.etaSeconds = null;
      task.statusText = `Đã tạm dừng (${Math.floor(task.percent)}%). Bấm "Tiếp tục" để tải tiếp.`;
      ensureProgressHeartbeat();
      broadcastTaskProgress(task, true);
      return;
    }

    // Hủy tải hoặc lỗi thật: dọn sạch file tạm + .meta.json / metadata.
    if (nativeJob) {
      try { await nativeJob.cancel(); } catch {}
      task.nativeJob = null;
      nativeJob = null;
      task.nativeRanges = null;
    }
    if (writer) {
      try {
        if (task.mode === 'native') {
          await writer.abort();
        } else if (writerClosed) {
          await writer.dispose();
        } else {
          await writer.abort();
        }
      } catch {
        // best-effort
      }
    }
    if (task.mode === 'opfs') {
      deleteOpfsMeta(task.downloadId);
    }
    task.writer = null;
    task.tempName = '';
    task.controller = null;
    task.pausing = false;
    task.speedBytesPerSec = 0;
    task.etaSeconds = null;

    if (aborted) {
      task.status = 'cancelled';
      task.error = '';
      task.statusText = 'Đã hủy tải và dọn file tạm.';
    } else {
      const detail = safeDetail(error, 'Không rõ nguyên nhân');
      task.status = 'error';
      task.error = detail;
      task.statusText = 'Tải thất bại.';
    }
    ensureProgressHeartbeat();
    broadcastTaskProgress(task, true);
  } finally {
    pumpQueue();
  }
}

// ---------------------------------------------------------------------------
// Xử lý lệnh từ UI (qua service-worker.js)
// ---------------------------------------------------------------------------

function handleStartDownload(payload) {
  const options = payload && typeof payload === 'object' ? payload : {};
  const downloadId =
    typeof options.downloadId === 'string' && options.downloadId.trim()
      ? options.downloadId.trim()
      : createDownloadId();
  const rawUrl = typeof options.url === 'string' ? options.url : '';

  if (downloads.has(downloadId)) {
    return { ok: false, error: 'downloadId đã tồn tại.' };
  }

  let validatedUrl;
  try {
    validatedUrl = validateHttpUrl(rawUrl).href;
  } catch (error) {
    return { ok: false, error: safeDetail(error, '') || INVALID_URL_MESSAGE };
  }

  const autoThreads = options.threads === 'auto' || options.threads === undefined;
  const threads = autoThreads ? chooseAutoThreads(options.probe?.totalBytes, options.probe?.supportsRanges === true) : normalizeThreads(options.threads);
  const chunkSize =
    Number.isFinite(options.chunkSize) && options.chunkSize > 0
      ? Math.floor(options.chunkSize)
      : null;
  const useCookies = options.useCookies !== false;
  const destDir = typeof options.destDir === 'string' ? options.destDir.trim() : '';
  const nativeAvailable = options.nativeAvailable === true;
  const mode = nativeAvailable && destDir ? 'native' : 'opfs';
  const useNativeDirectEngine = mode === 'native' && options.useNativeDirectEngine === true;
  const nameHint = options.nameHint ? sanitizeFilename(options.nameHint) : null;
  const probe =
    options.probe &&
    typeof options.probe === 'object' &&
    options.probe.supportsRanges === true &&
    Number(options.probe.totalBytes) > 0
      ? options.probe
      : null;
  const filename = resolveFinalFilename(probe, nameHint, options.filename);

  const rawSec =
    options.securityOptions && typeof options.securityOptions === 'object'
      ? options.securityOptions
      : {};
  const securityOptions = {
    warnRiskyExtensions: rawSec.warnRiskyExtensions !== false,
    checkMagicBytes: rawSec.checkMagicBytes !== false,
    applyMotw: rawSec.applyMotw !== false,
    scanWithDefender: rawSec.scanWithDefender === true,
  };

  const now = Date.now();
  const task = {
    downloadId,
    url: validatedUrl,
    filename,
    nameHint,
    destDir,
    mode,
    useNativeDirectEngine,
    nativeJob: null,
    nativeRanges: null,
    tempName: '',
    savedPath: '',
    motwApplied: false,
    securityOptions,
    scanStatus: '',
    scanMessage: '',
    autoThreads,
    threads,
    chunkSize,
    useCookies,
    captured: options.captured === true,
    probe,
    etag: probe?.etag || null,
    lastModified: probe?.lastModified || null,
    contentType: probe?.contentType || '',
    completedSegments: new Set(),
    status: 'queued',
    statusText: 'Đang chờ trong hàng đợi...',
    error: '',
    downloadedBytes: 0,
    totalBytes: probe ? Number(probe.totalBytes) : 0,
    completedChunks: 0,
    totalChunks: 0,
    percent: 0,
    speedBytesPerSec: 0,
    etaSeconds: null,
    controller: null,
    writer: null,
    pausing: false,
    resuming: false,
    speedTracker: { lastTime: 0, lastBytes: 0, rate: 0 },
    lastBroadcastAt: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };

  downloads.set(downloadId, task);
  pumpQueue();
  broadcastTaskProgress(task, true);

  return {
    ok: true,
    downloadId,
    task: serializeTask(task),
    downloads: getAllSnapshots(),
  };
}

function handlePauseDownload(payload) {
  const downloadId =
    payload && typeof payload.downloadId === 'string' ? payload.downloadId.trim() : '';
  if (!downloadId) return { ok: false, error: 'Thiếu downloadId cần tạm dừng.' };
  const task = downloads.get(downloadId);
  if (!task) return { ok: false, error: 'Không tìm thấy lượt tải.' };

  if (task.status !== 'downloading') {
    return { ok: false, error: 'Chỉ có thể tạm dừng lượt tải đang chạy.', downloads: getAllSnapshots() };
  }

  task.pausing = true;
  task.statusText = 'Đang tạm dừng...';
  if (task.controller && !task.controller.signal.aborted) {
    task.controller.abort();
  }
  broadcastTaskProgress(task, true);
  return {
    ok: true,
    downloadId,
    task: serializeTask(task),
    downloads: getAllSnapshots(),
  };
}

function handleResumeDownload(payload) {
  const downloadId =
    payload && typeof payload.downloadId === 'string' ? payload.downloadId.trim() : '';
  if (!downloadId) return { ok: false, error: 'Thiếu downloadId cần tiếp tục.' };
  const task = downloads.get(downloadId);
  if (!task) return { ok: false, error: 'Không tìm thấy lượt tải.' };

  if (task.status !== 'paused') {
    return { ok: false, error: 'Lượt tải không ở trạng thái tạm dừng.', downloads: getAllSnapshots() };
  }

  task.resuming = true;
  task.pausing = false;
  task.error = '';
  task.status = 'queued';
  task.statusText = 'Đang xếp hàng để tiếp tục tải...';
  pumpQueue();
  broadcastTaskProgress(task, true);

  return {
    ok: true,
    downloadId,
    task: serializeTask(task),
    downloads: getAllSnapshots(),
  };
}

async function handleCancelDownload(payload) {
  const downloadId =
    payload && typeof payload.downloadId === 'string' ? payload.downloadId.trim() : '';
  if (!downloadId) return { ok: false, error: 'Thiếu downloadId cần hủy.' };
  const task = downloads.get(downloadId);
  if (!task) return { ok: false, error: 'Không tìm thấy lượt tải cần hủy.', downloads: getAllSnapshots() };

  if (task.status === 'queued') {
    task.status = 'cancelled';
    task.error = '';
    task.statusText = 'Đã hủy khỏi hàng đợi.';
    broadcastTaskProgress(task, true);
    notifyServiceWorkerActivity();
    return { ok: true, downloadId, task: serializeTask(task), downloads: getAllSnapshots() };
  }

  if (task.status === 'paused') {
    // Dọn file tạm + .meta.json / OPFS của lượt tải đang tạm dừng.
    if (task.mode === 'native' && task.destDir && task.tempName) {
      await sendToServiceWorker('SW_NATIVE_ABORT_PAUSED', {
        destDir: task.destDir,
        tempName: task.tempName,
      }).catch(() => {});
    } else if (task.mode === 'opfs') {
      if (task.tempName) await deleteOpfsTempFile(task.tempName);
      deleteOpfsMeta(task.downloadId);
    }
    task.tempName = '';
    task.status = 'cancelled';
    task.error = '';
    task.statusText = 'Đã hủy tải và dọn file tạm.';
    broadcastTaskProgress(task, true);
    return { ok: true, downloadId, task: serializeTask(task), downloads: getAllSnapshots() };
  }

  if (isTaskActive(task) && task.controller && !task.controller.signal.aborted) {
    task.pausing = false;
    task.statusText = 'Đang hủy...';
    task.controller.abort();
    broadcastTaskProgress(task, true);
  }

  return { ok: true, downloadId, task: serializeTask(task), downloads: getAllSnapshots() };
}

function handleRemoveDownload(payload) {
  const downloadId =
    payload && typeof payload.downloadId === 'string' ? payload.downloadId.trim() : '';
  if (!downloadId) return { ok: false, error: 'Thiếu downloadId.' };
  const task = downloads.get(downloadId);
  if (!task) return { ok: true, downloadId, downloads: getAllSnapshots() };
  if (isTaskActive(task) || task.status === 'queued' || task.status === 'paused') {
    return { ok: false, error: 'Hãy hủy lượt tải trước khi xóa khỏi danh sách.' };
  }
  downloads.delete(downloadId);
  broadcastTaskProgress(null, true);
  return { ok: true, downloadId, downloads: getAllSnapshots() };
}

async function handleProbeLink(payload) {
  const options = payload && typeof payload === 'object' ? payload : {};
  const rawUrl = typeof options.url === 'string' ? options.url : '';
  const useCookies = options.useCookies !== false;
  const nameHint = options.nameHint ? sanitizeFilename(options.nameHint) : null;

  let validatedUrl;
  try {
    validatedUrl = validateHttpUrl(rawUrl).href;
  } catch (error) {
    return { ok: false, error: safeDetail(error, '') || INVALID_URL_MESSAGE };
  }

  try {
    const probe = await probeDownload(validatedUrl, {
      credentials: useCookies ? 'include' : 'omit',
      fallbackName: nameHint || DEFAULT_FILENAME,
    });
    const filename = resolveFinalFilename(probe, nameHint, '');
    return { ok: true, url: validatedUrl, filename, probe };
  } catch (error) {
    return { ok: false, error: safeDetail(error, 'Không kiểm tra được link.') };
  }
}

function handleMessage(message, _sender, sendResponse) {
  if (!message || typeof message !== 'object' || message.target !== 'offscreen') {
    return;
  }

  const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};

  switch (message.type) {
    case 'GET_STATE': {
      const downloadId = typeof payload.downloadId === 'string' ? payload.downloadId.trim() : '';
      const task = downloadId ? serializeTask(downloads.get(downloadId)) : null;
      sendResponse({
        ok: true,
        downloadId: downloadId || null,
        task,
        downloads: getAllSnapshots(),
        maxConcurrentFiles: MAX_CONCURRENT_FILES,
      });
      return;
    }

    case 'PROBE_LINK': {
      handleProbeLink(payload)
        .then((res) => sendResponse(res))
        .catch((error) =>
          sendResponse({ ok: false, error: safeDetail(error, 'Không kiểm tra được link.') }),
        );
      return true;
    }

    case 'START_DOWNLOAD': {
      sendResponse(handleStartDownload(payload));
      return;
    }

    case 'PAUSE_DOWNLOAD': {
      sendResponse(handlePauseDownload(payload));
      return;
    }

    case 'RESUME_DOWNLOAD': {
      sendResponse(handleResumeDownload(payload));
      return;
    }

    case 'CANCEL_DOWNLOAD': {
      handleCancelDownload(payload)
        .then((res) => sendResponse(res))
        .catch((error) =>
          sendResponse({ ok: false, error: safeDetail(error, 'Không hủy được lượt tải.') }),
        );
      return true;
    }

    case 'REMOVE_DOWNLOAD': {
      sendResponse(handleRemoveDownload(payload));
      return;
    }

    default:
      return;
  }
}

if (globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.onMessage) {
  globalThis.chrome.runtime.onMessage.addListener(handleMessage);
}

// Dọn các file tạm OPFS cũ (> 7 ngày) khi offscreen khởi động.
void cleanupStaleTempFiles().catch(() => {});
