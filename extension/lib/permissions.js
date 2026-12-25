/**
 * Adapter: kiểm tra các quyền bắt buộc của extension (downloads + <all_urls>).
 *
 * Chỉ ĐỌC trạng thái quyền bằng chrome.permissions.contains; không xin thêm
 * quyền nào (manifest không có quyền optional).
 *
 * Giả định browser API (lead cần xác nhận trong Brave thật):
 * - chrome.permissions dùng được mà không cần khai báo thêm permission nào
 *   trong manifest (manifest chỉ có "permissions": ["downloads"]).
 * - contains({ origins: ['<all_urls>'] }) phản ánh đúng host permission bắt buộc
 *   đã được cấp (kể cả khi người dùng thu hẹp "Site access" trong brave://extensions).
 */

const DOWNLOADS_PERMISSION = 'downloads';
const ALL_URLS_ORIGIN = '<all_urls>';

const GUIDANCE =
  'Hãy mở brave://extensions → "Segmented Downloader (Local)" → "Chi tiết", bật quyền truy cập trang web "Trên tất cả các trang web" (và quyền quản lý tải xuống nếu có); nếu vẫn thiếu, hãy xoá extension rồi cài lại bằng "Load unpacked" (tải lại thư mục extension), sau đó tải lại tab này.';

/** Trả về API chrome.permissions nếu có, ngược lại null (không throw). */
function getPermissionsApi() {
  try {
    const chromeApi = globalThis.chrome;
    const api = chromeApi && chromeApi.permissions;
    return api && typeof api.contains === 'function' ? api : null;
  } catch {
    return null;
  }
}

/**
 * Xác nhận extension đã được cấp quyền `downloads` và `<all_urls>`.
 * Không xin thêm quyền; thiếu quyền hoặc thiếu API thì throw Error tiếng Việt
 * kèm hướng dẫn bật/cài lại.
 *
 * @returns {Promise<true>}
 */
export async function assertRequiredPermissions() {
  const api = getPermissionsApi();
  if (!api) {
    throw new Error(
      `Không kiểm tra được quyền của extension vì trình duyệt không cung cấp API chrome.permissions. ${GUIDANCE}`
    );
  }

  let hasDownloads = false;
  let hasAllUrls = false;
  try {
    hasDownloads = (await api.contains({ permissions: [DOWNLOADS_PERMISSION] })) === true;
    hasAllUrls = (await api.contains({ origins: [ALL_URLS_ORIGIN] })) === true;
  } catch (error) {
    throw new Error(
      `Không kiểm tra được quyền của extension. ${GUIDANCE}`,
      { cause: error }
    );
  }

  if (!hasDownloads || !hasAllUrls) {
    const missing = [];
    if (!hasDownloads) missing.push('quản lý tải xuống (downloads)');
    if (!hasAllUrls) missing.push('truy cập mọi trang web (<all_urls>)');
    throw new Error(
      `Extension chưa được cấp đủ quyền bắt buộc: thiếu ${missing.join(' và ')}. ${GUIDANCE}`
    );
  }

  return true;
}
