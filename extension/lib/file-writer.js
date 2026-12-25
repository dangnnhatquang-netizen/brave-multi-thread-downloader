/**
 * Adapter OPFS fallback (dùng khi người dùng chưa chọn thư mục đích hoặc chưa
 * cài native helper) — hỗ trợ ghi positional, Pause/Resume (`keepExistingData: true`)
 * và dọn file tạm cũ.
 */

const TEMP_DIR_NAME = 'segmented-downloader-tmp';
const TEMP_FILE_PREFIX = 'part-';
const TEMP_FILE_SUFFIX = '.tmp';
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Có OPFS để ghi file tạm không?
 * @returns {boolean}
 */
export function isOpfsSupported() {
  try {
    const nav = globalThis.navigator;
    return Boolean(nav && nav.storage && typeof nav.storage.getDirectory === 'function');
  } catch {
    return false;
  }
}

/**
 * Tạo ID duy nhất cho mỗi lượt tải.
 * @returns {string}
 */
export function createDownloadId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `dl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeTempName() {
  return `${TEMP_FILE_PREFIX}${Date.now()}-${createDownloadId()}${TEMP_FILE_SUFFIX}`;
}

/**
 * Tạo (hoặc mở lại để Resume) writer ghi file tạm trong OPFS.
 *
 * - `pause()`: flush & đóng stream nhưng GIỮ NGUYÊN file tạm trong OPFS.
 * - `close()`: flush & đóng stream sẵn sàng cho `getFile()`.
 * - `abort()` / `dispose()`: đóng/hủy stream và XÓA file tạm.
 *
 * @param {{resumeTempName?: string}} [options]
 */
export async function createOpfsWriter({ resumeTempName = '' } = {}) {
  if (!isOpfsSupported()) {
    throw new Error(
      'Trình duyệt không hỗ trợ OPFS (Origin Private File System) nên không thể ghi file tạm. Hãy dùng Brave/Chromium bản mới hơn rồi thử lại.',
    );
  }

  const nav = globalThis.navigator;
  let tempDir;
  try {
    const root = await nav.storage.getDirectory();
    tempDir = await root.getDirectoryHandle(TEMP_DIR_NAME, { create: true });
  } catch (error) {
    throw new Error(
      'Không mở được thư mục tạm OPFS của extension. Hãy kiểm tra dung lượng trống rồi thử lại.',
      { cause: error },
    );
  }

  const isResume = typeof resumeTempName === 'string' && resumeTempName.trim() !== '';
  const tempName = isResume ? resumeTempName.trim() : makeTempName();

  let fileHandle;
  let stream;
  try {
    fileHandle = await tempDir.getFileHandle(tempName, { create: !isResume });
    stream = await fileHandle.createWritable({ keepExistingData: isResume });
  } catch (error) {
    if (!isResume) {
      try {
        await tempDir.removeEntry(tempName);
      } catch {
        // best-effort
      }
    }
    throw new Error(
      isResume
        ? 'Không tìm thấy hoặc không mở lại được file tạm OPFS để tiếp tục tải.'
        : 'Không tạo được file tạm OPFS để tải. Hãy kiểm tra dung lượng trống rồi thử lại.',
      { cause: error },
    );
  }

  let closed = false;
  let paused = false;
  let aborted = false;
  let disposed = false;
  let writeChain = Promise.resolve();
  let closePromise = null;
  let pausePromise = null;
  let abortPromise = null;
  let disposePromise = null;

  async function removeTempFile() {
    try {
      await tempDir.removeEntry(tempName);
      return true;
    } catch {
      return false;
    }
  }

  function writeAt(position, bytes) {
    if (aborted || disposed || paused) {
      return Promise.reject(new Error('Không thể ghi file tạm: lượt tải đã tạm dừng hoặc hủy.'));
    }
    if (closed) {
      return Promise.reject(new Error('Không thể ghi file tạm: file đã đóng.'));
    }
    if (!Number.isInteger(position) || position < 0) {
      return Promise.reject(new Error('Vị trí ghi phải là số nguyên không âm.'));
    }
    if (!ArrayBuffer.isView(bytes)) {
      return Promise.reject(new Error('Dữ liệu ghi phải là ArrayBufferView.'));
    }

    const run = writeChain.then(() => {
      if (aborted || disposed || paused) {
        throw new Error('Không thể ghi file tạm: lượt tải đã tạm dừng hoặc hủy.');
      }
      return stream.write({ type: 'write', position, data: bytes });
    });
    writeChain = run.then(() => {}, () => {});
    return run;
  }

  function close() {
    if (closePromise) return closePromise;
    if (aborted || disposed) {
      return Promise.reject(new Error('Không thể đóng file tạm: file đã bị hủy.'));
    }
    closePromise = (async () => {
      await writeChain;
      await stream.close();
      closed = true;
    })();
    return closePromise;
  }

  function pause() {
    if (pausePromise) return pausePromise;
    paused = true;
    pausePromise = (async () => {
      await writeChain.catch(() => {});
      if (!closed && !aborted) {
        try {
          await stream.close();
          closed = true;
        } catch {
          // best-effort
        }
      }
      return { tempName };
    })();
    return pausePromise;
  }

  function abort() {
    if (abortPromise) return abortPromise;
    aborted = true;
    abortPromise = (async () => {
      await writeChain.catch(() => {});
      try {
        await stream.abort();
      } catch {
        // ignore
      }
      await removeTempFile();
    })();
    return abortPromise;
  }

  async function getFile() {
    if (aborted || disposed) {
      throw new Error('Không thể lấy file tạm: file đã bị hủy hoặc dọn.');
    }
    if (!closed) {
      throw new Error('Không thể lấy file tạm: file chưa được đóng xong.');
    }
    return fileHandle.getFile();
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      if (!closed && !aborted) {
        await abort();
        return;
      }
      await removeTempFile();
    })();
    return disposePromise;
  }

  return { tempName, writeAt, close, pause, abort, getFile, dispose };
}

/**
 * Xóa một file tạm OPFS theo `tempName` (dùng khi hủy một lượt tải đang ở trạng thái Paused).
 * @param {string} tempName
 * @returns {Promise<boolean>}
 */
export async function deleteOpfsTempFile(tempName) {
  if (!isOpfsSupported() || typeof tempName !== 'string' || tempName.trim() === '') return false;
  try {
    const root = await globalThis.navigator.storage.getDirectory();
    const tempDir = await root.getDirectoryHandle(TEMP_DIR_NAME, { create: false });
    await tempDir.removeEntry(tempName.trim());
    return true;
  } catch {
    return false;
  }
}

/**
 * Dọn các file tạm cũ trong thư mục OPFS của extension (mặc định > 7 ngày).
 * @param {{maxAgeMs?: number}} [options]
 * @returns {Promise<number>}
 */
export async function cleanupStaleTempFiles({ maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (!isOpfsSupported()) return 0;
  const maxAge = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : DEFAULT_MAX_AGE_MS;
  let deleted = 0;

  try {
    const root = await globalThis.navigator.storage.getDirectory();
    let tempDir;
    try {
      tempDir = await root.getDirectoryHandle(TEMP_DIR_NAME, { create: false });
    } catch {
      return 0;
    }

    const cutoff = Date.now() - maxAge;
    for await (const [name, handle] of tempDir.entries()) {
      if (!handle || handle.kind !== 'file') continue;
      try {
        const file = await handle.getFile();
        if (Number.isFinite(file.lastModified) && file.lastModified < cutoff) {
          await tempDir.removeEntry(name);
          deleted += 1;
        }
      } catch {
        // ignore
      }
    }
    return deleted;
  } catch {
    return deleted;
  }
}
