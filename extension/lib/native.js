/**
 * Adapter nói chuyện với native helper local (`SegmentedDownloaderHost.exe`).
 *
 * - Chỉ dùng chrome.runtime.sendNativeMessage / connectNative (quyền
 *   "nativeMessaging"). Không mạng, không storage.
 * - Helper có nhiệm vụ duy nhất: ghi bytes vào thư mục người dùng chọn (và mở
 *   hộp thoại chọn thư mục). Extension vẫn tải đa kết nối bằng engine hiện có.
 * - Nếu helper chưa cài / lỗi: các hàm reject Error tiếng Việt; controller sẽ
 *   fallback lưu vào thư mục Downloads để không mất file.
 *
 * Protocol: JSON message {id, type, ...}; helper trả {id, ok, ...}. File được
 * gửi thành các chunk base64 qua một port bền (connectNative), tuần tự để có
 * backpressure. Helper ghi file tạm trong thư mục đích rồi đổi tên khi xong.
 */

export const NATIVE_HOST_NAME = 'com.segmenteddownloader.host';
export const NATIVE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB raw -> ~2.67 MiB base64 per message (smooth pipe drain)
const MAX_INFLIGHT_NATIVE_WRITES = 3;
const REQUEST_TIMEOUT_MS = 120000;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

function makeAbortError(message = 'Đã hủy lưu file.') {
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

/** Trả chrome.runtime nếu có, ngược lại null. */
function getRuntime() {
  try {
    return (globalThis.chrome && globalThis.chrome.runtime) || null;
  } catch {
    return null;
  }
}

/** Có API native messaging trong trình duyệt này không? */
export function isNativeMessagingSupported() {
  const runtime = getRuntime();
  return Boolean(
    runtime &&
      typeof runtime.sendNativeMessage === 'function' &&
      typeof runtime.connectNative === 'function'
  );
}

/** Chuẩn hoá thông điệp lỗi native messaging thành tiếng Việt có gợi ý. */
function explainNativeError(raw) {
  const text = raw && typeof raw.message === 'string' ? raw.message : String(raw || '');
  if (/not found/i.test(text) || /cannot find/i.test(text) || /specified native messaging host/i.test(text)) {
    return 'Không tìm thấy native helper. Hãy chạy native-host\\install.ps1 (một lần) rồi tải lại tab này.';
  }
  if (/forbidden/i.test(text) || /not allowed/i.test(text) || /access to the specified native/i.test(text)) {
    return 'Native helper từ chối extension này. Hãy chạy lại native-host\\install.ps1 để cập nhật đúng extension ID rồi tải lại tab.';
  }
  if (/exited|disconnect|terminated|crash|EOF/i.test(text)) {
    return 'Native helper đã ngắt kết nối giữa chừng. Hãy thử lại; nếu vẫn lỗi, kiểm tra thư mục đích còn ghi được không.';
  }
  return text ? `Lỗi native helper: ${text}` : 'Native helper báo lỗi không rõ nguyên nhân.';
}

/**
 * Gửi một message ngắn (không stream) tới helper và chờ response.
 * @param {Record<string, unknown>} message
 * @returns {Promise<any>}
 */
function sendNativeOnce(message) {
  return new Promise((resolve, reject) => {
    const runtime = getRuntime();
    if (!runtime || typeof runtime.sendNativeMessage !== 'function') {
      reject(new Error('Trình duyệt không hỗ trợ native messaging.'));
      return;
    }
    try {
      runtime.sendNativeMessage(NATIVE_HOST_NAME, message, (response) => {
        const lastError = runtime.lastError;
        if (lastError) {
          reject(new Error(explainNativeError(lastError.message || lastError)));
          return;
        }
        if (!response || typeof response !== 'object') {
          reject(new Error('Native helper trả về dữ liệu không hợp lệ.'));
          return;
        }
        if (response.ok !== true) {
          reject(new Error(typeof response.error === 'string' && response.error ? response.error : 'Native helper báo lỗi.'));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(new Error(explainNativeError(error)));
    }
  });
}

/**
 * Kiểm tra helper đã cài và đang chạy được không. Không throw; trả trạng thái
 * để UI quyết định bật/tắt trường thư mục.
 *
 * @returns {Promise<{available: boolean, hostVersion: string, error: string}>}
 */
export async function detectNativeHost() {
  if (!isNativeMessagingSupported()) {
    return {
      available: false,
      hostVersion: '',
      defaultDownloadsDir: '',
      error: 'Trình duyệt không hỗ trợ native messaging.',
    };
  }
  try {
    const response = await sendNativeOnce({ type: 'ping' });
    return {
      available: true,
      hostVersion: typeof response.hostVersion === 'string' ? response.hostVersion : '',
      defaultDownloadsDir:
        typeof response.defaultDownloadsDir === 'string' ? response.defaultDownloadsDir.trim() : '',
      error: '',
    };
  } catch (error) {
    return {
      available: false,
      hostVersion: '',
      defaultDownloadsDir: '',
      error: explainNativeError(error),
    };
  }
}

/**
 * Kiểm tra/chuẩn hoá thư mục đích: helper xác nhận đường dẫn tuyệt đối hợp lệ
 * và tạo/kiểm tra quyền ghi. Trả `{destDir}` đã chuẩn hoá.
 *
 * @param {string} destDir
 * @returns {Promise<{destDir: string}>}
 */
export async function validateNativeDir(destDir) {
  const response = await sendNativeOnce({ type: 'validateDir', destDir: typeof destDir === 'string' ? destDir : '' });
  return { destDir: typeof response.destDir === 'string' ? response.destDir : '' };
}

/**
 * Mở hộp thoại chọn thư mục của Windows (do helper hiển thị). Phải được gọi từ
 * một click của người dùng. Trả `{cancelled, destDir}`; `cancelled: true` nếu
 * người dùng hủy.
 *
 * @param {string} [initial]
 * @returns {Promise<{cancelled: boolean, destDir: string}>}
 */
export async function pickNativeFolder(initial = '') {
  const response = await sendNativeOnce({ type: 'pickFolder', initial });
  return {
    cancelled: response.cancelled === true,
    destDir: typeof response.destDir === 'string' ? response.destDir : '',
  };
}

/**
 * Mở một port native messaging bền và cung cấp request/response theo id.
 * Tự dọn port, pending request và timeout; tôn trọng AbortSignal.
 */
function openNativePort(signal) {
  const runtime = getRuntime();
  if (!runtime || typeof runtime.connectNative !== 'function') {
    throw new Error('Trình duyệt không hỗ trợ native messaging.');
  }
  if (signal && signal.aborted) throw makeAbortError();

  let port;
  try {
    port = runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    throw new Error(explainNativeError(error));
  }
  if (!port || typeof port.postMessage !== 'function') {
    throw new Error('Không mở được kết nối native helper.');
  }

  let nextId = 1;
  let closed = false;
  let disconnectError = null;
  const pending = new Map();

  const rejectAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const onAbort = () => {
    if (closed) return;
    closed = true;
    rejectAll(makeAbortError());
    try { port.disconnect(); } catch { /* ignore */ }
  };

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object' || typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === true) entry.resolve(message);
    else entry.reject(new Error(typeof message.error === 'string' && message.error ? message.error : 'Native helper báo lỗi.'));
  });

  port.onDisconnect.addListener(() => {
    const lastError = runtime.lastError;
    disconnectError = new Error(explainNativeError(lastError ? lastError.message || lastError : 'Native helper đã ngắt kết nối.'));
    if (closed) return;
    closed = true;
    rejectAll(disconnectError);
  });

  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const close = () => {
    if (closed) {
      if (signal) signal.removeEventListener('abort', onAbort);
      return;
    }
    closed = true;
    if (signal) signal.removeEventListener('abort', onAbort);
    rejectAll(disconnectError || new Error('Đã đóng kết nối native helper.'));
    try { port.disconnect(); } catch { /* ignore */ }
  };

  const request = (message, timeoutMs = REQUEST_TIMEOUT_MS) => {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(disconnectError || new Error('Kết nối native helper đã đóng.'));
        return;
      }
      if (signal && signal.aborted) {
        reject(makeAbortError());
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Native helper không phản hồi kịp. Hãy thử lại.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        port.postMessage({ ...message, id });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(explainNativeError(error)));
      }
    });
  };

  return { request, close };
}

/** Chuyển Uint8Array thành base64 (an toàn với mảng lớn). */
export function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes phải là Uint8Array');
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + step));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

/** Đọc một Blob thành Uint8Array (dùng Blob.arrayBuffer; fallback FileReader). */
async function readBlobBytes(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error || new Error('Không đọc được file tạm.'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Gửi file đã tải xong tới native helper để ghi vào thư mục `destDir`.
 * Ghi file tạm trong thư mục đích rồi đổi tên khi đủ byte; hủy/lỗi thì helper
 * tự dọn file tạm.
 *
 * @param {Blob} file
 * @param {string} filename
 * @param {string} destDir
 * @param {{signal?: AbortSignal, chunkBytes?: number}} [options]
 * @returns {Promise<{path: string, filename: string, bytes: number}>}
 */
export async function saveFileToNative(file, filename, destDir, { signal, chunkBytes = NATIVE_CHUNK_BYTES } = {}) {
  if (!(file instanceof Blob)) throw new Error('Không có file để lưu vào thư mục đã chọn.');
  if (typeof destDir !== 'string' || destDir.trim() === '') {
    throw new Error('Chưa chọn thư mục lưu.');
  }
  if (signal && signal.aborted) throw makeAbortError();

  const chunkSize = Number.isFinite(chunkBytes) && chunkBytes > 0 ? Math.min(Math.floor(chunkBytes), MAX_CHUNK_BYTES) : NATIVE_CHUNK_BYTES;
  const totalBytes = file.size;
  let port = null;
  let transferId = '';
  let completed = false;
  try {
    port = openNativePort(signal);
    const begin = await port.request({
      type: 'saveBegin',
      destDir: destDir.trim(),
      filename: typeof filename === 'string' ? filename : '',
      totalBytes,
    });
    transferId = typeof begin.transferId === 'string' ? begin.transferId : '';
    if (!transferId) throw new Error('Native helper không trả về mã phiên lưu file.');

    for (let offset = 0; offset < totalBytes; offset += chunkSize) {
      if (signal && signal.aborted) throw makeAbortError();
      let slice = file.slice(offset, Math.min(totalBytes, offset + chunkSize));
      let bytes = await readBlobBytes(slice);
      slice = null;
      if (signal && signal.aborted) {
        bytes = null;
        throw makeAbortError();
      }
      let encoded = bytesToBase64(bytes);
      bytes = null;
      const response = await port.request({
        type: 'saveChunk',
        transferId,
        data: encoded,
      });
      encoded = null;
      if (response.ok !== true) throw new Error(typeof response.error === 'string' ? response.error : 'Không ghi được chunk vào thư mục đích.');
    }

    if (signal && signal.aborted) throw makeAbortError();
    const end = await port.request({ type: 'saveEnd', transferId }, REQUEST_TIMEOUT_MS);
    completed = true;
    return {
      path: typeof end.path === 'string' ? end.path : '',
      filename: typeof end.filename === 'string' ? end.filename : '',
      bytes: typeof end.bytes === 'number' ? end.bytes : totalBytes,
    };
  } catch (error) {
    if (port && transferId && !completed) {
      // Best-effort abort so the helper deletes the partial file; close() also
      // makes the helper clean up on disconnect if the message is not delivered.
      try { await port.request({ type: 'saveAbort', transferId }, 3000); } catch { /* ignore */ }
    }
    if (error && (error.name === 'AbortError' || (signal && signal.aborted))) {
      throw error && error.name === 'AbortError' ? error : makeAbortError();
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    if (port) port.close();
  }
}

/**
 * Chuyển một file trình duyệt vừa tải xong (fallback tải thường) từ Downloads
 * vào thư mục `destDir` bằng native helper.
 *
 * @param {string} sourcePath đường dẫn tuyệt đối của file nguồn
 * @param {string} destDir
 * @param {{filename?: string, signal?: AbortSignal}} [options]
 * @returns {Promise<{path: string, filename: string, bytes: number}>}
 */
export async function moveFileToNative(sourcePath, destDir, { filename = '', signal } = {}) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') throw new Error('Thiếu đường dẫn file cần chuyển.');
  if (typeof destDir !== 'string' || destDir.trim() === '') throw new Error('Chưa chọn thư mục lưu.');
  if (signal && signal.aborted) throw makeAbortError();
  const port = openNativePort(signal);
  try {
    const response = await port.request({ type: 'moveFile', sourcePath: sourcePath.trim(), destDir: destDir.trim(), filename });
    return {
      path: typeof response.path === 'string' ? response.path : '',
      filename: typeof response.filename === 'string' ? response.filename : '',
      bytes: typeof response.bytes === 'number' ? response.bytes : 0,
    };
  } catch (error) {
    if (error && (error.name === 'AbortError' || (signal && signal.aborted))) {
      throw error && error.name === 'AbortError' ? error : makeAbortError();
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    port.close();
  }
}

/**
 * Xóa file tạm `.sd-part-*.tmp` và `.meta.json` của lượt tải đang tạm dừng
 * (khi người dùng bấm Hủy tải trong trạng thái Paused).
 *
 * @param {string} destDir
 * @param {string} tempName
 * @returns {Promise<void>}
 */
export async function abortPausedNativeTemp(destDir, tempName) {
  if (typeof destDir !== 'string' || destDir.trim() === '') return;
  if (typeof tempName !== 'string' || tempName.trim() === '') return;
  await sendNativeOnce({
    type: 'saveAbort',
    destDir: destDir.trim(),
    tempName: tempName.trim(),
  });
}

/**
 * Quét cục bộ một file đã tải bằng Windows Defender (`MpCmdRun.exe`).
 * @param {string} filePath Đường dẫn tuyệt đối cục bộ
 * @returns {Promise<{status: 'clean' | 'threat' | 'unavailable' | 'error', exitCode: number, message: string}>}
 */
export async function scanNativeFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Thiếu đường dẫn file để quét.');
  }
  const response = await sendNativeOnce({ type: 'scanFile', path: filePath.trim() });
  return {
    status: typeof response.status === 'string' ? response.status : 'error',
    exitCode: typeof response.exitCode === 'number' ? response.exitCode : -1,
    message: typeof response.message === 'string' ? response.message : '',
  };
}

/**
 * Tính mã băm SHA-256 cục bộ (hex chữ thường) cho file trên ổ đĩa.
 * @param {string} filePath Đường dẫn tuyệt đối cục bộ
 * @returns {Promise<{sha256: string, bytes: number}>}
 */
export async function hashNativeFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Thiếu đường dẫn file để tính SHA-256.');
  }
  const response = await sendNativeOnce({ type: 'hashFile', path: filePath.trim() });
  return {
    sha256: typeof response.sha256 === 'string' ? response.sha256 : '',
    bytes: typeof response.bytes === 'number' ? response.bytes : 0,
  };
}

/**
 * Tạo Direct Native Writer: ghi thẳng từng chunk tải xong xuống file tạm
 * `.sd-part-*.tmp` trong `destDir` bằng lệnh `saveWriteAt(offset, base64)`,
 * bỏ qua hoàn toàn bước trung gian OPFS.
 *
 * Hỗ trợ truyền `portConnector` tùy chọn (mặc định `chrome.runtime.connectNative`;
 * trong `offscreen.js` truyền `() => chrome.runtime.connect({ name: 'native-bridge' })`).
 *
 * @param {object} options
 * @param {string} options.destDir
 * @param {string} options.filename
 * @param {number} options.totalBytes
 * @param {string} [options.resumeTempName='']
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.chunkBytes]
 * @param {() => chrome.runtime.Port} [options.portConnector]
 */
export async function createNativeDirectWriter({
  destDir,
  filename,
  totalBytes,
  resumeTempName = '',
  signal,
  chunkBytes = NATIVE_CHUNK_BYTES,
  portConnector = null,
} = {}) {
  if (typeof destDir !== 'string' || destDir.trim() === '') {
    throw new Error('Chưa chọn thư mục lưu.');
  }
  if (signal && signal.aborted) throw makeAbortError();

  const runtime = getRuntime();
  let rawPort;
  try {
    rawPort = typeof portConnector === 'function'
      ? portConnector()
      : runtime && typeof runtime.connectNative === 'function'
        ? runtime.connectNative(NATIVE_HOST_NAME)
        : null;
  } catch (error) {
    throw new Error(explainNativeError(error));
  }
  if (!rawPort || typeof rawPort.postMessage !== 'function') {
    throw new Error('Không mở được kết nối tới native helper.');
  }

  const maxSlice =
    Number.isFinite(chunkBytes) && chunkBytes > 0
      ? Math.min(Math.floor(chunkBytes), MAX_CHUNK_BYTES)
      : NATIVE_CHUNK_BYTES;

  let nextId = 1;
  let portClosed = false;
  let disconnectError = null;
  const pending = new Map();

  const rejectAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  rawPort.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    if (message.__bridgeError) {
      disconnectError = new Error(explainNativeError(message.__bridgeError));
      if (!portClosed) {
        portClosed = true;
        rejectAll(disconnectError);
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === true) entry.resolve(message);
    else {
      entry.reject(
        new Error(
          typeof message.error === 'string' && message.error
            ? message.error
            : 'Native helper báo lỗi.',
        ),
      );
    }
  });

  rawPort.onDisconnect.addListener(() => {
    const lastError = runtime && runtime.lastError;
    if (!disconnectError) {
      disconnectError = new Error(
        explainNativeError(lastError ? lastError.message || lastError : 'Native helper đã ngắt kết nối.'),
      );
    }
    if (portClosed) return;
    portClosed = true;
    rejectAll(disconnectError);
  });

  const closePort = () => {
    if (portClosed) return;
    portClosed = true;
    rejectAll(disconnectError || new Error('Đã đóng kết nối native helper.'));
    try { rawPort.disconnect(); } catch { /* ignore */ }
  };

  const request = (message, timeoutMs = REQUEST_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      if (portClosed) {
        reject(disconnectError || new Error('Kết nối native helper đã đóng.'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Native helper không phản hồi kịp. Hãy thử lại.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        rawPort.postMessage({ ...message, id });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(explainNativeError(error)));
      }
    });

  let transferId = '';
  let tempName = '';
  let resolvedDestDir = destDir.trim();
  let resolvedFilename = typeof filename === 'string' ? filename : '';

  try {
    const begin = await request({
      type: 'saveBegin',
      destDir: resolvedDestDir,
      filename: resolvedFilename,
      totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 0,
      randomAccess: true,
      resumeTempName: typeof resumeTempName === 'string' ? resumeTempName.trim() : '',
    });
    transferId = typeof begin.transferId === 'string' ? begin.transferId : '';
    tempName = typeof begin.tempName === 'string' ? begin.tempName : '';
    if (typeof begin.destDir === 'string' && begin.destDir) resolvedDestDir = begin.destDir;
    if (typeof begin.filename === 'string' && begin.filename) resolvedFilename = begin.filename;
    if (!transferId) throw new Error('Native helper không trả về mã phiên lưu file.');
  } catch (error) {
    closePort();
    throw error;
  }

  let finished = false;
  let inFlightCount = 0;
  /** @type {Set<Promise<void>>} */
  const inFlightPromises = new Set();
  /** @type {Array<() => void>} */
  const slotWaiters = [];

  const waitForWriteSlot = () => {
    if (inFlightCount < MAX_INFLIGHT_NATIVE_WRITES) return Promise.resolve();
    return new Promise((resolve) => slotWaiters.push(resolve));
  };

  const releaseWriteSlot = () => {
    inFlightCount = Math.max(0, inFlightCount - 1);
    while (inFlightCount < MAX_INFLIGHT_NATIVE_WRITES && slotWaiters.length > 0) {
      const wake = slotWaiters.shift();
      if (wake) wake();
    }
  };

  const waitAllInFlight = async () => {
    while (inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(inFlightPromises));
    }
  };

  function writeAt(position, bytes) {
    if (finished || portClosed) {
      return Promise.reject(new Error('Phiên ghi native đã đóng.'));
    }
    if (!Number.isInteger(position) || position < 0) {
      return Promise.reject(new Error('Vị trí ghi không hợp lệ.'));
    }
    let view =
      bytes instanceof Uint8Array
        ? bytes
        : ArrayBuffer.isView(bytes)
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : null;
    if (!view) {
      return Promise.reject(new Error('Dữ liệu ghi phải là ArrayBufferView.'));
    }

    // Pipeline tối đa MAX_INFLIGHT_NATIVE_WRITES (3) lệnh saveWriteAt đồng thời qua pipe
    // để không chặn worker mạng chờ round-trip tuần tự từng lát.
    const run = (async () => {
      let currentView = view;
      view = null;
      try {
        for (let sub = 0; sub < currentView.byteLength; sub += maxSlice) {
          await waitForWriteSlot();
          if (finished || portClosed) throw new Error('Phiên ghi native đã đóng.');
          inFlightCount += 1;
          let slice = currentView.subarray(sub, Math.min(currentView.byteLength, sub + maxSlice));
          let encoded = bytesToBase64(slice);
          slice = null;
          const sendPromise = request({
            type: 'saveWriteAt',
            transferId,
            offset: position + sub,
            data: encoded,
          });
          encoded = null;
          try {
            await sendPromise;
          } finally {
            releaseWriteSlot();
          }
        }
      } finally {
        currentView = null;
      }
    })();

    inFlightPromises.add(run);
    run.then(
      () => inFlightPromises.delete(run),
      () => inFlightPromises.delete(run),
    );
    return run;
  }

  async function saveMeta(meta) {
    if (finished || portClosed || !meta) return;
    try {
      await request({ type: 'saveMeta', transferId, meta }, 5000);
    } catch {
      // best-effort metadata flush
    }
  }

  async function close({ applyMotw = true } = {}) {
    if (finished) return null;
    finished = true;
    try {
      await waitAllInFlight();
      const end = await request(
        { type: 'saveEnd', transferId, applyMotw: applyMotw !== false },
        REQUEST_TIMEOUT_MS,
      );
      return {
        path: typeof end.path === 'string' ? end.path : resolvedDestDir,
        filename: typeof end.filename === 'string' ? end.filename : resolvedFilename,
        bytes: typeof end.bytes === 'number' ? end.bytes : totalBytes,
        motwApplied: end.motwApplied === true,
      };
    } finally {
      closePort();
    }
  }

  async function pause(meta = null) {
    if (finished) return { tempName };
    finished = true;
    try {
      await waitAllInFlight();
      if (!portClosed) {
        await request({ type: 'savePause', transferId, meta }, 10000);
      }
      return { tempName };
    } finally {
      closePort();
    }
  }

  async function abort() {
    if (finished) return;
    finished = true;
    try {
      await waitAllInFlight();
      if (!portClosed) {
        try {
          await request({ type: 'saveAbort', transferId }, 3000);
        } catch {
          // disconnect() cũng khiến helper tự xóa file tạm
        }
      }
    } finally {
      closePort();
    }
  }

  return {
    transferId,
    tempName,
    destDir: resolvedDestDir,
    filename: resolvedFilename,
    writeAt,
    saveMeta,
    close,
    pause,
    abort,
  };
}

/**
 * Khởi chạy lượt tải HTTP Range đa kết nối trực tiếp trong Native Host
 * (`SegmentedDownloaderHost.exe` tự mở tối đa 16 socket TCP độc lập + ghi thẳng xuống đĩa,
 * bỏ qua hoàn toàn Base64/IPC và giới hạn 6 kết nối/HTTP2 của trình duyệt).
 *
 * @param {object} options
 * @param {string} options.downloadId
 * @param {string} options.url
 * @param {string} options.destDir
 * @param {string} options.filename
 * @param {number} options.totalBytes
 * @param {number} [options.threads=8]
 * @param {string} [options.ifRange='']
 * @param {string} [options.cookie='']
 * @param {string} [options.userAgent='']
 * @param {boolean} [options.checkMagicBytes=true]
 * @param {boolean} [options.applyMotw=true]
 * @param {string} [options.resumeTempName='']
 * @param {Array<{start: number, end: number}> | null} [options.ranges=null]
 * @param {((progress: {downloadedBytes: number, totalBytes: number}) => void) | null} [options.onProgress=null]
 * @param {() => chrome.runtime.Port} [options.portConnector]
 */
export async function startNativeDirectDownload({
  downloadId,
  url,
  destDir,
  filename,
  totalBytes,
  threads = 8,
  ifRange = '',
  cookie = '',
  userAgent = '',
  checkMagicBytes = true,
  applyMotw = true,
  resumeTempName = '',
  ranges = null,
  onProgress = null,
  portConnector = null,
} = {}) {
  if (typeof destDir !== 'string' || destDir.trim() === '') {
    throw new Error('Chưa chọn thư mục lưu.');
  }
  const runtime = getRuntime();
  let rawPort;
  try {
    rawPort = typeof portConnector === 'function'
      ? portConnector()
      : runtime && typeof runtime.connectNative === 'function'
        ? runtime.connectNative(NATIVE_HOST_NAME)
        : null;
  } catch (error) {
    throw new Error(explainNativeError(error));
  }
  if (!rawPort || typeof rawPort.postMessage !== 'function') {
    throw new Error('Không mở được kết nối tới native helper.');
  }

  let nextId = 1;
  let portClosed = false;
  let disconnectError = null;
  let settled = false;
  const pending = new Map();

  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const settleSuccess = (result) => {
    if (settled) return;
    settled = true;
    resolveDone(result);
    closePort();
  };

  const settleError = (error) => {
    if (settled) return;
    settled = true;
    rejectDone(error);
    closePort();
  };

  const rejectAllPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const closePort = () => {
    if (portClosed) return;
    portClosed = true;
    rejectAllPending(disconnectError || new Error('Đã đóng kết nối native helper.'));
    try { rawPort.disconnect(); } catch { /* ignore */ }
  };

  rawPort.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    if (message.__bridgeError) {
      disconnectError = new Error(explainNativeError(message.__bridgeError));
      if (!portClosed) {
        portClosed = true;
        rejectAllPending(disconnectError);
      }
      settleError(disconnectError);
      return;
    }

    if (typeof message.event === 'string') {
      if (message.event === 'downloadProgress') {
        if (typeof onProgress === 'function') {
          try {
            onProgress({
              downloadedBytes: Number(message.downloadedBytes) || 0,
              totalBytes: Number(message.totalBytes) || totalBytes,
            });
          } catch {
            // ignore UI callback errors
          }
        }
        return;
      }
      if (message.event === 'downloadComplete') {
        settleSuccess({
          path: typeof message.path === 'string' ? message.path : destDir.trim(),
          filename: typeof message.filename === 'string' ? message.filename : filename,
          bytes: Number(message.bytes) || totalBytes,
          motwApplied: message.motwApplied === true,
        });
        return;
      }
      if (message.event === 'downloadError') {
        settleError(
          new Error(
            typeof message.error === 'string' && message.error
              ? message.error
              : 'Native helper tải file thất bại.',
          ),
        );
        return;
      }
    }

    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === true) entry.resolve(message);
    else {
      entry.reject(
        new Error(
          typeof message.error === 'string' && message.error
            ? message.error
            : 'Native helper báo lỗi.',
        ),
      );
    }
  });

  rawPort.onDisconnect.addListener(() => {
    const lastError = runtime && runtime.lastError;
    if (!disconnectError) {
      disconnectError = new Error(
        explainNativeError(lastError ? lastError.message || lastError : 'Native helper đã ngắt kết nối.'),
      );
    }
    if (!portClosed) {
      portClosed = true;
      rejectAllPending(disconnectError);
    }
    settleError(disconnectError);
  });

  const request = (message, timeoutMs = REQUEST_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      if (portClosed) {
        reject(disconnectError || new Error('Kết nối native helper đã đóng.'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Native helper không phản hồi kịp. Hãy thử lại.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        rawPort.postMessage({ ...message, id });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(explainNativeError(error)));
      }
    });

  let startResp;
  try {
    const startPayload = {
      type: 'downloadStart',
      downloadId: String(downloadId || ''),
      url,
      destDir: destDir.trim(),
      filename: typeof filename === 'string' ? filename : '',
      totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 0,
      threads: Number.isFinite(threads) ? Math.max(1, Math.min(16, Math.floor(threads))) : 8,
      ifRange: typeof ifRange === 'string' ? ifRange : '',
      cookie: typeof cookie === 'string' ? cookie : '',
      userAgent: typeof userAgent === 'string' ? userAgent : '',
      checkMagicBytes: checkMagicBytes !== false,
      applyMotw: applyMotw !== false,
      resumeTempName: typeof resumeTempName === 'string' ? resumeTempName.trim() : '',
    };
    if (Array.isArray(ranges) && ranges.length > 0) {
      startPayload.ranges = ranges;
    }
    startResp = await request(startPayload);
  } catch (error) {
    settleError(error);
    // Avoid unhandled rejection on `done` when start itself throws.
    done.catch(() => {});
    throw error;
  }

  const tempName = typeof startResp.tempName === 'string' ? startResp.tempName : '';
  const resolvedDestDir =
    typeof startResp.destDir === 'string' && startResp.destDir ? startResp.destDir : destDir.trim();
  const resolvedFilename =
    typeof startResp.filename === 'string' && startResp.filename ? startResp.filename : filename;

  async function pause(meta = null) {
    let resp = null;
    try {
      if (!portClosed) {
        resp = await request(
          { type: 'downloadPause', downloadId: String(downloadId || ''), meta },
          15000,
        );
      }
    } finally {
      settleError(makeAbortError('Đã tạm dừng.'));
    }
    return {
      tempName: (resp && typeof resp.tempName === 'string' && resp.tempName) || tempName,
      downloadedBytes: resp && Number.isFinite(Number(resp.downloadedBytes)) ? Number(resp.downloadedBytes) : 0,
      remainingRanges: resp && Array.isArray(resp.remainingRanges) ? resp.remainingRanges : [],
    };
  }

  async function cancel() {
    try {
      if (!portClosed) {
        try {
          await request({ type: 'downloadCancel', downloadId: String(downloadId || '') }, 10000);
        } catch {
          // disconnect() cũng khiến helper tự hủy và xóa file tạm
        }
      }
    } finally {
      settleError(makeAbortError('Đã hủy tải.'));
    }
  }

  return {
    downloadId: String(downloadId || ''),
    tempName,
    destDir: resolvedDestDir,
    filename: resolvedFilename,
    done,
    pause,
    cancel,
  };
}
