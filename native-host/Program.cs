// Segmented Downloader native messaging host.
//
// A deliberately small, offline helper: it receives JSON messages over
// stdin/stdout from the extension (Chrome native messaging protocol, 4-byte
// little-endian length prefix) and writes downloaded bytes to a directory the
// user chose. It performs no network access, launches no other programs and
// executes no shell commands. Only folder picker (`pickFolder`) opens a local
// Windows dialog.
//
// Build: native-host\build.ps1 (uses the .NET Framework csc.exe, no runtime
// download required). Install: native-host\install.ps1.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

namespace SegmentedDownloaderHost
{
    internal sealed class Transfer
    {
        public string Id;
        public string TempPath;
        public string TempName;
        public string MetaPath;
        public string DestDir;
        public string FileName;
        public long ExpectedBytes;
        public long ReceivedBytes;
        public bool RandomAccess;
        public FileStream Stream;
    }

    internal static class Program
    {
        private const string HostVersion = "0.4.0";
        private const int MaxMessageBytes = 64 * 1024 * 1024; // 64 MiB JSON per message
        private const int MaxChunkBytes = 16 * 1024 * 1024;   // 16 MiB decoded per chunk
        private const int MaxFinalPathLength = 240;           // conservative Windows MAX_PATH margin
        private const int DefenderScanTimeoutMs = 60000;      // 60 seconds

        private const uint GENERIC_WRITE = 0x40000000;
        private const uint FILE_SHARE_NONE = 0x00000000;
        private const uint CREATE_ALWAYS = 2;
        private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            IntPtr lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile
        );

        private static readonly object Sync = new object();
        private static readonly Dictionary<string, Transfer> Transfers = new Dictionary<string, Transfer>(StringComparer.Ordinal);
        private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = MaxMessageBytes };

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length > 0 && (args[0] == "--version" || args[0] == "-v"))
            {
                Console.WriteLine(HostVersion);
                return 0;
            }

            try
            {
                Run();
                return 0;
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("SegmentedDownloaderHost: " + ex.Message); } catch { }
                return 1;
            }
            finally
            {
                CleanupAllTransfers();
            }
        }

        private static void Run()
        {
            Stream input = Console.OpenStandardInput();
            Stream output = Console.OpenStandardOutput();
            while (true)
            {
                byte[] header = ReadExact(input, 4);
                if (header == null) break;
                int length = BitConverter.ToInt32(header, 0);
                if (length < 0 || length > MaxMessageBytes)
                {
                    WriteMessage(output, ErrorResponse(null, "Kích thước message không hợp lệ."));
                    break;
                }
                byte[] payload = ReadExact(input, length);
                if (payload == null) break;
                string json = Encoding.UTF8.GetString(payload);
                object response = HandleJson(json);
                if (response != null) WriteMessage(output, response);
            }
        }

        private static byte[] ReadExact(Stream stream, int count)
        {
            byte[] buffer = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0)
                {
                    return null;
                }
                offset += read;
            }
            return buffer;
        }

        private static void WriteMessage(Stream output, object message)
        {
            string json = Serializer.Serialize(message);
            byte[] body = Encoding.UTF8.GetBytes(json);
            byte[] header = BitConverter.GetBytes(body.Length);
            output.Write(header, 0, header.Length);
            output.Write(body, 0, body.Length);
            output.Flush();
        }

        private static Dictionary<string, object> Ok(object id, Dictionary<string, object> fields)
        {
            Dictionary<string, object> response = new Dictionary<string, object>();
            if (id != null) response["id"] = id;
            response["ok"] = true;
            if (fields != null)
            {
                foreach (KeyValuePair<string, object> pair in fields)
                {
                    response[pair.Key] = pair.Value;
                }
            }
            return response;
        }

        private static Dictionary<string, object> ErrorResponse(object id, string message)
        {
            Dictionary<string, object> response = new Dictionary<string, object>();
            if (id != null) response["id"] = id;
            response["ok"] = false;
            response["error"] = message ?? "Lỗi không xác định.";
            return response;
        }

        private static object HandleJson(string json)
        {
            object id = null;
            try
            {
                object parsed = Serializer.DeserializeObject(json);
                Dictionary<string, object> dict = parsed as Dictionary<string, object>;
                if (dict == null) return ErrorResponse(null, "Message không hợp lệ.");
                if (dict.ContainsKey("id")) id = dict["id"];
                string type = GetString(dict, "type");
                switch (type)
                {
                    case "ping":
                        return Ok(id, new Dictionary<string, object> {
                            { "hostVersion", HostVersion },
                            { "platform", "win32" }
                        });
                    case "validateDir":
                        return HandleValidateDir(id, GetString(dict, "destDir"));
                    case "pickFolder":
                        return HandlePickFolder(id, GetString(dict, "initial"));
                    case "saveBegin":
                        return HandleSaveBegin(id, dict);
                    case "saveChunk":
                        return HandleSaveChunk(id, dict);
                    case "saveWriteAt":
                        return HandleSaveWriteAt(id, dict);
                    case "saveMeta":
                        return HandleSaveMeta(id, dict);
                    case "savePause":
                        return HandleSavePause(id, dict);
                    case "saveEnd":
                        return HandleSaveEnd(id, dict);
                    case "saveAbort":
                        return HandleSaveAbort(id, dict);
                    case "moveFile":
                        return HandleMoveFile(id, dict);
                    case "scanFile":
                        return HandleScanFile(id, dict);
                    case "hashFile":
                        return HandleHashFile(id, dict);
                    default:
                        return ErrorResponse(id, "Loại yêu cầu không hỗ trợ.");
                }
            }
            catch (Exception ex)
            {
                return ErrorResponse(id, ex.Message);
            }
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return "";
            return Convert.ToString(dict[key], System.Globalization.CultureInfo.InvariantCulture) ?? "";
        }

        private static long GetLong(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return -1;
            object value = dict[key];
            try
            {
                if (value is string) return long.Parse((string)value, System.Globalization.CultureInfo.InvariantCulture);
                return Convert.ToInt64(value, System.Globalization.CultureInfo.InvariantCulture);
            }
            catch
            {
                return -1;
            }
        }

        // -------------------------------------------------------------------
        // Folder picker / validation
        // -------------------------------------------------------------------

        private static Dictionary<string, object> HandleValidateDir(object id, string rawDestDir)
        {
            string dir = NormalizeDirectory(rawDestDir);
            if (dir.Length > 0) EnsureDirectoryWritable(dir);
            return Ok(id, new Dictionary<string, object> {
                { "destDir", dir },
                { "destDirExists", dir.Length == 0 || Directory.Exists(dir) }
            });
        }

        private static Dictionary<string, object> HandlePickFolder(object id, string initial)
        {
            string current = "";
            try { current = NormalizeDirectory(initial); } catch { current = ""; }
            string start = current;
            if (start.Length == 0 || !Directory.Exists(start))
            {
                start = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            }
            using (FolderBrowserDialog dialog = new FolderBrowserDialog())
            {
                dialog.Description = "Chọn thư mục lưu file tải xuống (Segmented Downloader)";
                dialog.ShowNewFolderButton = true;
                dialog.SelectedPath = start;
                DialogResult result = dialog.ShowDialog();
                if (result != DialogResult.OK) return Ok(id, new Dictionary<string, object> { { "cancelled", true } });
                string chosen;
                try { chosen = NormalizeDirectory(dialog.SelectedPath); }
                catch (Exception ex) { return ErrorResponse(id, ex.Message); }
                if (chosen.Length == 0) return Ok(id, new Dictionary<string, object> { { "cancelled", true } });
                return Ok(id, new Dictionary<string, object> { { "cancelled", false }, { "destDir", chosen } });
            }
        }

        // -------------------------------------------------------------------
        // Path + name validation
        // -------------------------------------------------------------------

        /// <summary>
        /// Validate and normalize an absolute local destination directory.
        /// Empty input means "use the browser's Downloads folder" and returns "".
        /// UNC paths and device paths are rejected so the host never touches the
        /// network and never writes to special device namespaces.
        /// </summary>
        private static string NormalizeDirectory(string raw)
        {
            string value = (raw ?? "").Trim();
            if (value.Length == 0) return "";
            if (value.Length > 180) throw new Exception("Đường dẫn quá dài (tối đa 180 ký tự thư mục).");
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                if (c < 32 || c == 127) throw new Exception("Đường dẫn chứa ký tự điều khiển không hợp lệ.");
            }
            char[] invalid = Path.GetInvalidPathChars();
            foreach (char bad in invalid)
            {
                if (value.IndexOf(bad) >= 0) throw new Exception("Đường dẫn chứa ký tự không hợp lệ.");
            }
            if (value.IndexOf('"') >= 0 || value.IndexOf('<') >= 0 || value.IndexOf('>') >= 0 ||
                value.IndexOf('|') >= 0 || value.IndexOf('?') >= 0 || value.IndexOf('*') >= 0)
            {
                throw new Exception("Đường dẫn chứa ký tự không hợp lệ.");
            }
            if (value.StartsWith("\\\\", StringComparison.Ordinal))
            {
                throw new Exception("Không hỗ trợ đường dẫn mạng (UNC) hoặc device path. Hãy chọn thư mục trên ổ đĩa cục bộ.");
            }
            if (!Path.IsPathRooted(value))
            {
                throw new Exception("Thư mục lưu phải là đường dẫn tuyệt đối (ví dụ D:\\Downloads\\Phim).");
            }
            string full;
            try { full = Path.GetFullPath(value); }
            catch (Exception ex) { throw new Exception("Đường dẫn thư mục không hợp lệ: " + ex.Message); }
            string root = Path.GetPathRoot(full);
            if (string.IsNullOrEmpty(root) || root.Length < 3)
            {
                throw new Exception("Thư mục lưu phải nằm trên một ổ đĩa cục bộ (ví dụ D:\\Downloads).");
            }
            string drive = root.Substring(0, 2);
            if (!Directory.Exists(drive))
            {
                throw new Exception("Ổ đĩa " + drive + " không tồn tại.");
            }
            // Drop a trailing separator unless it is the drive root itself.
            if (full.Length > root.Length && (full.EndsWith("\\", StringComparison.Ordinal) || full.EndsWith("/", StringComparison.Ordinal)))
            {
                full = full.TrimEnd('\\', '/');
            }
            if (full.Length > 180) throw new Exception("Đường dẫn quá dài (tối đa 180 ký tự thư mục).");
            return full;
        }

        private static void EnsureDirectoryWritable(string dir)
        {
            try
            {
                Directory.CreateDirectory(dir);
                string probe = Path.Combine(dir, ".sd-write-test-" + Guid.NewGuid().ToString("N") + ".tmp");
                using (FileStream stream = new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.WriteByte(0);
                }
                File.Delete(probe);
            }
            catch (Exception ex)
            {
                throw new Exception("Không ghi được vào thư mục \"" + dir + "\": " + ex.Message);
            }
        }

        private static bool GetBool(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return false;
            object value = dict[key];
            if (value is bool) return (bool)value;
            string s = Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) ?? "";
            return string.Equals(s, "true", StringComparison.OrdinalIgnoreCase) || s == "1";
        }

        private static bool IsValidTempName(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            if (!name.StartsWith(".sd-part-", StringComparison.Ordinal) || !name.EndsWith(".tmp", StringComparison.Ordinal)) return false;
            if (name.IndexOf('\\') >= 0 || name.IndexOf('/') >= 0 || name.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
            string middle = name.Substring(".sd-part-".Length, name.Length - ".sd-part-".Length - ".tmp".Length);
            if (middle.Length < 8 || middle.Length > 64) return false;
            for (int i = 0; i < middle.Length; i++)
            {
                char c = middle[i];
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        private static void WriteMetaFile(string metaPath, object metaObj)
        {
            if (string.IsNullOrEmpty(metaPath) || metaObj == null) return;
            string json = Serializer.Serialize(metaObj);
            File.WriteAllText(metaPath, json, new UTF8Encoding(false));
        }

        private static void DeleteFileBestEffort(string path)
        {
            try
            {
                if (!string.IsNullOrEmpty(path) && File.Exists(path)) File.Delete(path);
            }
            catch { }
        }

        private static bool IsReservedDeviceName(string stem)
        {
            string upper = (stem ?? "").Trim().ToUpperInvariant();
            if (upper.Length == 0) return false;
            string[] fixedNames = { "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$" };
            foreach (string name in fixedNames) if (upper == name) return true;
            if (upper.Length == 4 && (upper.StartsWith("COM") || upper.StartsWith("LPT")))
            {
                char digit = upper[3];
                return digit >= '1' && digit <= '9';
            }
            return false;
        }

        private static bool IsInvisibleOrBidiChar(char c)
        {
            return (c >= '\u200B' && c <= '\u200F') ||
                   (c >= '\u202A' && c <= '\u202E') ||
                   (c >= '\u2066' && c <= '\u2069');
        }

        /// <summary>
        /// Make an incoming filename safe and local to the destination folder.
        /// Mirrors extension/lib/http.js sanitizeFilename (basename, forbidden
        /// characters, reserved device names, 180-char cap with short extension).
        /// </summary>
        private static string SanitizeFileName(string raw)
        {
            string value = raw ?? "";
            string[] parts = value.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
            string name = "";
            for (int i = parts.Length - 1; i >= 0; i--)
            {
                string part = parts[i].Trim();
                if (part.Length > 0 && part != "." && part != "..")
                {
                    name = part;
                    break;
                }
            }
            if (name.Length == 0) throw new Exception("Tên file không hợp lệ.");

            StringBuilder builder = new StringBuilder(name.Length);
            foreach (char c in name)
            {
                if (c < 32 || c == 127 || (c >= 0x80 && c <= 0x9f) || IsInvisibleOrBidiChar(c)) continue;
                if (c == '<' || c == '>' || c == ':' || c == '"' || c == '/' || c == '\\' || c == '|' || c == '?' || c == '*')
                {
                    builder.Append('_');
                }
                else
                {
                    builder.Append(c);
                }
            }
            name = builder.ToString().Trim(' ', '.');
            if (name.Length == 0 || name == "." || name == "..") throw new Exception("Tên file không hợp lệ.");

            int dot = name.IndexOf('.');
            string stem = (dot < 0 ? name : name.Substring(0, dot)).Trim().ToUpperInvariant();
            if (IsReservedDeviceName(stem)) name = "_" + name;

            if (name.Length > 180)
            {
                int lastDot = name.LastIndexOf('.');
                string baseName = name;
                string extension = "";
                if (lastDot > 0 && name.Length - lastDot <= 32)
                {
                    baseName = name.Substring(0, lastDot).TrimEnd(' ', '.');
                    extension = name.Substring(lastDot);
                }
                int budget = Math.Max(1, 180 - extension.Length);
                if (baseName.Length > budget) baseName = baseName.Substring(0, budget).TrimEnd(' ', '.');
                name = baseName + extension;
                if (name.Length > 180) name = name.Substring(0, 180).TrimEnd(' ', '.');
            }
            if (name.Length == 0) throw new Exception("Tên file không hợp lệ.");
            if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new Exception("Tên file chứa ký tự không hợp lệ.");
            if (name.EndsWith(".", StringComparison.Ordinal) || name.EndsWith(" ", StringComparison.Ordinal)) throw new Exception("Tên file không hợp lệ.");
            return name;
        }

        private static string MakeUniquePath(string destDir, string fileName)
        {
            string full = Path.Combine(destDir, fileName);
            if (full.Length >= MaxFinalPathLength) throw new Exception("Đường dẫn file quá dài (> " + MaxFinalPathLength + " ký tự). Hãy chọn thư mục nông hơn.");
            if (!File.Exists(full) && !Directory.Exists(full)) return full;

            string baseName = Path.GetFileNameWithoutExtension(fileName);
            string extension = Path.GetExtension(fileName);
            if (baseName.Length == 0)
            {
                baseName = fileName;
                extension = "";
            }
            for (int i = 1; i < 10000; i++)
            {
                string suffix = " (" + i + ")";
                int maxBase = 180 - suffix.Length - extension.Length;
                string trimmed = baseName.Length > maxBase ? baseName.Substring(0, Math.Max(1, maxBase)) : baseName;
                string candidate = Path.Combine(destDir, trimmed + suffix + extension);
                if (candidate.Length >= MaxFinalPathLength) throw new Exception("Tên file quá dài trong thư mục đã chọn.");
                if (!File.Exists(candidate) && !Directory.Exists(candidate)) return candidate;
            }
            throw new Exception("Không tìm được tên file không trùng.");
        }

        // -------------------------------------------------------------------
        // Streaming save
        // -------------------------------------------------------------------

        private static Dictionary<string, object> HandleSaveBegin(object id, Dictionary<string, object> dict)
        {
            string rawDir = GetString(dict, "destDir");
            if (rawDir.Trim().Length == 0)
            {
                return ErrorResponse(id, "Chưa chọn thư mục lưu. Hãy chọn thư mục trong trình quản lý rồi thử lại.");
            }
            string dir = NormalizeDirectory(rawDir);
            EnsureDirectoryWritable(dir);
            string fileName = SanitizeFileName(GetString(dict, "filename"));
            long totalBytes = GetLong(dict, "totalBytes");
            if (totalBytes < 0) totalBytes = 0;

            bool randomAccess = GetBool(dict, "randomAccess");
            string resumeTempName = GetString(dict, "resumeTempName").Trim();
            bool isResume = resumeTempName.Length > 0;
            if (isResume)
            {
                if (!IsValidTempName(resumeTempName))
                {
                    return ErrorResponse(id, "Tên file tạm để tiếp tục tải không hợp lệ.");
                }
                randomAccess = true;
            }

            string transferId = Guid.NewGuid().ToString("N");
            string tempName = isResume ? resumeTempName : (".sd-part-" + Guid.NewGuid().ToString("N") + ".tmp");
            string tempPath = Path.Combine(dir, tempName);
            string metaPath = tempPath + ".meta.json";
            if (metaPath.Length >= MaxFinalPathLength)
            {
                return ErrorResponse(id, "Đường dẫn file tạm quá dài. Hãy chọn thư mục nông hơn.");
            }

            FileStream stream = null;
            try
            {
                if (isResume)
                {
                    if (!File.Exists(tempPath))
                    {
                        return ErrorResponse(id, "Không tìm thấy file tạm để tiếp tục tải.");
                    }
                    stream = new FileStream(tempPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None, 128 * 1024, FileOptions.RandomAccess);
                }
                else
                {
                    FileOptions opts = randomAccess ? FileOptions.RandomAccess : FileOptions.SequentialScan;
                    FileAccess access = randomAccess ? FileAccess.ReadWrite : FileAccess.Write;
                    stream = new FileStream(tempPath, FileMode.CreateNew, access, FileShare.None, 128 * 1024, opts);
                }
            }
            catch (Exception ex)
            {
                if (stream != null) stream.Dispose();
                if (!isResume) DeleteFileBestEffort(tempPath);
                return ErrorResponse(id, "Không mở được file tạm trong thư mục đã chọn: " + ex.Message);
            }

            Transfer transfer = new Transfer();
            transfer.Id = transferId;
            transfer.TempPath = tempPath;
            transfer.TempName = tempName;
            transfer.MetaPath = metaPath;
            transfer.DestDir = dir;
            transfer.FileName = fileName;
            transfer.ExpectedBytes = totalBytes;
            transfer.ReceivedBytes = 0;
            transfer.RandomAccess = randomAccess;
            transfer.Stream = stream;
            lock (Sync) Transfers[transferId] = transfer;

            return Ok(id, new Dictionary<string, object> {
                { "transferId", transferId },
                { "destDir", dir },
                { "filename", fileName },
                { "tempName", tempName }
            });
        }

        private static Dictionary<string, object> HandleSaveWriteAt(object id, Dictionary<string, object> dict)
        {
            Transfer transfer = FindTransfer(dict);
            long offset = GetLong(dict, "offset");
            if (offset < 0)
            {
                return ErrorResponse(id, "Vị trí ghi (offset) không hợp lệ.");
            }
            string data = GetString(dict, "data");
            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(data);
            }
            catch
            {
                return ErrorResponse(id, "Dữ liệu chunk không hợp lệ (base64).");
            }
            if (bytes.Length > MaxChunkBytes)
            {
                return ErrorResponse(id, "Chunk quá lớn.");
            }

            long fileLength;
            lock (Sync)
            {
                if (transfer.Stream == null) return ErrorResponse(id, "Phiên lưu file đã kết thúc.");
                if (transfer.ExpectedBytes > 0 && (offset > transfer.ExpectedBytes || bytes.Length > transfer.ExpectedBytes - offset))
                {
                    return ErrorResponse(id, "Vị trí ghi vượt quá tổng dung lượng file đã khai báo.");
                }
                try
                {
                    transfer.RandomAccess = true;
                    transfer.Stream.Seek(offset, SeekOrigin.Begin);
                    transfer.Stream.Write(bytes, 0, bytes.Length);
                    transfer.ReceivedBytes += bytes.Length;
                    fileLength = transfer.Stream.Length;
                    if (dict.ContainsKey("meta") && dict["meta"] != null)
                    {
                        WriteMetaFile(transfer.MetaPath, dict["meta"]);
                    }
                }
                catch (Exception ex)
                {
                    return ErrorResponse(id, "Không ghi được file tại vị trí " + offset + ": " + ex.Message);
                }
            }
            return Ok(id, new Dictionary<string, object> {
                { "offset", offset },
                { "writtenBytes", bytes.Length },
                { "fileLength", fileLength }
            });
        }

        private static Dictionary<string, object> HandleSaveMeta(object id, Dictionary<string, object> dict)
        {
            if (!dict.ContainsKey("meta") || dict["meta"] == null)
            {
                return ErrorResponse(id, "Thiếu dữ liệu metadata.");
            }
            string transferId = GetString(dict, "transferId");
            if (transferId.Length > 0)
            {
                Transfer transfer = FindTransfer(dict);
                lock (Sync)
                {
                    WriteMetaFile(transfer.MetaPath, dict["meta"]);
                }
                return Ok(id, new Dictionary<string, object> { { "metaPath", transfer.MetaPath } });
            }

            string rawDir = GetString(dict, "destDir");
            string tempName = GetString(dict, "tempName").Trim();
            if (rawDir.Trim().Length == 0 || !IsValidTempName(tempName))
            {
                return ErrorResponse(id, "Thiếu destDir hoặc tempName hợp lệ để ghi metadata.");
            }
            string dir = NormalizeDirectory(rawDir);
            string metaPath = Path.Combine(dir, tempName + ".meta.json");
            WriteMetaFile(metaPath, dict["meta"]);
            return Ok(id, new Dictionary<string, object> { { "metaPath", metaPath } });
        }

        private static Dictionary<string, object> HandleSavePause(object id, Dictionary<string, object> dict)
        {
            Transfer transfer = FindTransfer(dict);
            string tempName;
            string metaPath;
            lock (Sync)
            {
                tempName = transfer.TempName;
                metaPath = transfer.MetaPath;
                if (transfer.Stream != null)
                {
                    try { transfer.Stream.Flush(true); } catch { }
                    try { transfer.Stream.Dispose(); } catch { }
                    transfer.Stream = null;
                }
                if (dict.ContainsKey("meta") && dict["meta"] != null)
                {
                    WriteMetaFile(metaPath, dict["meta"]);
                }
                Transfers.Remove(transfer.Id);
            }
            return Ok(id, new Dictionary<string, object> {
                { "paused", true },
                { "tempName", tempName },
                { "metaPath", metaPath }
            });
        }

        private static Transfer FindTransfer(Dictionary<string, object> dict)
        {
            string transferId = GetString(dict, "transferId");
            lock (Sync)
            {
                Transfer transfer;
                if (transferId.Length == 0 || !Transfers.TryGetValue(transferId, out transfer))
                {
                    throw new Exception("Không tìm thấy phiên lưu file (transfer).");
                }
                return transfer;
            }
        }

        private static Dictionary<string, object> HandleSaveChunk(object id, Dictionary<string, object> dict)
        {
            Transfer transfer = FindTransfer(dict);
            string data = GetString(dict, "data");
            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(data);
            }
            catch
            {
                AbortTransfer(transfer, false);
                return ErrorResponse(id, "Dữ liệu chunk không hợp lệ (base64).");
            }
            if (bytes.Length > MaxChunkBytes)
            {
                AbortTransfer(transfer, false);
                return ErrorResponse(id, "Chunk quá lớn.");
            }
            lock (Sync)
            {
                if (transfer.Stream == null) return ErrorResponse(id, "Phiên lưu file đã kết thúc.");
                if (transfer.ExpectedBytes > 0 && transfer.ReceivedBytes + bytes.Length > transfer.ExpectedBytes)
                {
                    AbortTransfer(transfer, false);
                    return ErrorResponse(id, "Dữ liệu nhận vượt quá tổng dung lượng đã khai báo.");
                }
                try
                {
                    transfer.Stream.Write(bytes, 0, bytes.Length);
                    transfer.ReceivedBytes += bytes.Length;
                }
                catch (Exception ex)
                {
                    AbortTransfer(transfer, false);
                    return ErrorResponse(id, "Không ghi được file: " + ex.Message);
                }
            }
            return Ok(id, new Dictionary<string, object> { { "receivedBytes", transfer.ReceivedBytes } });
        }

        private static Dictionary<string, object> HandleSaveEnd(object id, Dictionary<string, object> dict)
        {
            Transfer transfer = FindTransfer(dict);
            string finalPath;
            string finalName;
            long finalBytes;
            lock (Sync)
            {
                if (transfer.Stream == null) return ErrorResponse(id, "Phiên lưu file đã kết thúc.");
                long actualLength = transfer.RandomAccess ? transfer.Stream.Length : transfer.ReceivedBytes;
                if (transfer.ExpectedBytes > 0 && actualLength != transfer.ExpectedBytes)
                {
                    long got = actualLength;
                    long expected = transfer.ExpectedBytes;
                    AbortTransfer(transfer, false);
                    return ErrorResponse(id, "File nhận chưa đủ dung lượng (" + got + "/" + expected + " byte).");
                }
                try
                {
                    transfer.Stream.Flush(true);
                    transfer.Stream.Dispose();
                    transfer.Stream = null;
                }
                catch (Exception ex)
                {
                    AbortTransfer(transfer, false);
                    return ErrorResponse(id, "Không hoàn tất được file tạm: " + ex.Message);
                }
                try
                {
                    finalPath = MakeUniquePath(transfer.DestDir, transfer.FileName);
                    finalName = Path.GetFileName(finalPath);
                    File.Move(transfer.TempPath, finalPath);
                }
                catch (Exception ex)
                {
                    AbortTransfer(transfer, true);
                    return ErrorResponse(id, "Không lưu được file vào thư mục đã chọn: " + ex.Message);
                }
                DeleteFileBestEffort(transfer.MetaPath);
                finalBytes = actualLength;
                Transfers.Remove(transfer.Id);
            }
            bool shouldApplyMotw = !dict.ContainsKey("applyMotw") || GetBool(dict, "applyMotw");
            bool motwApplied = shouldApplyMotw && ApplyMarkOfTheWeb(finalPath);
            return Ok(id, new Dictionary<string, object> {
                { "path", finalPath },
                { "filename", finalName },
                { "bytes", finalBytes },
                { "motwApplied", motwApplied }
            });
        }

        private static Dictionary<string, object> HandleSaveAbort(object id, Dictionary<string, object> dict)
        {
            string transferId = GetString(dict, "transferId");
            if (transferId.Length == 0)
            {
                // Cho phép dọn file tạm đang tạm dừng (paused) bằng { destDir, tempName }.
                string rawDir = GetString(dict, "destDir");
                string tempName = GetString(dict, "tempName").Trim();
                if (rawDir.Trim().Length > 0 && IsValidTempName(tempName))
                {
                    string dir = NormalizeDirectory(rawDir);
                    string tempPath = Path.Combine(dir, tempName);
                    DeleteFileBestEffort(tempPath);
                    DeleteFileBestEffort(tempPath + ".meta.json");
                    return Ok(id, new Dictionary<string, object>());
                }
                return ErrorResponse(id, "Không tìm thấy phiên lưu file (transfer).");
            }
            Transfer transfer;
            try { transfer = FindTransfer(dict); }
            catch (Exception ex) { return ErrorResponse(id, ex.Message); }
            AbortTransfer(transfer, true);
            return Ok(id, new Dictionary<string, object>());
        }

        private static void AbortTransfer(Transfer transfer, bool removeFromMap)
        {
            lock (Sync)
            {
                if (transfer == null) return;
                try { if (transfer.Stream != null) transfer.Stream.Dispose(); } catch { }
                transfer.Stream = null;
                DeleteFileBestEffort(transfer.TempPath);
                DeleteFileBestEffort(transfer.MetaPath);
                if (removeFromMap) Transfers.Remove(transfer.Id);
            }
        }

        private static void CleanupAllTransfers()
        {
            List<Transfer> copy;
            lock (Sync)
            {
                copy = new List<Transfer>(Transfers.Values);
                Transfers.Clear();
            }
            foreach (Transfer transfer in copy)
            {
                try { if (transfer.Stream != null) transfer.Stream.Dispose(); } catch { }
                DeleteFileBestEffort(transfer.TempPath);
                DeleteFileBestEffort(transfer.MetaPath);
            }
        }

        // -------------------------------------------------------------------
        // Move a browser-finished download (fallback path)
        // -------------------------------------------------------------------

        private static Dictionary<string, object> HandleMoveFile(object id, Dictionary<string, object> dict)
        {
            string rawSource = GetString(dict, "sourcePath");
            if (rawSource.Trim().Length == 0) return ErrorResponse(id, "Thiếu đường dẫn file nguồn.");
            if (rawSource.Trim().Length > 220) return ErrorResponse(id, "Đường dẫn file nguồn quá dài.");
            if (rawSource.Trim().StartsWith("\\\\", StringComparison.Ordinal)) return ErrorResponse(id, "Không hỗ trợ file nguồn trên mạng (UNC).");
            if (!Path.IsPathRooted(rawSource)) return ErrorResponse(id, "Đường dẫn file nguồn phải tuyệt đối.");
            string source;
            try { source = Path.GetFullPath(rawSource.Trim()); }
            catch (Exception ex) { return ErrorResponse(id, "Đường dẫn file nguồn không hợp lệ: " + ex.Message); }
            if (!File.Exists(source)) return ErrorResponse(id, "Không tìm thấy file nguồn để chuyển.");
            string rawDir = GetString(dict, "destDir");
            if (rawDir.Trim().Length == 0) return ErrorResponse(id, "Chưa chọn thư mục lưu.");
            string dir = NormalizeDirectory(rawDir);
            EnsureDirectoryWritable(dir);

            long bytes = 0;
            try { bytes = new FileInfo(source).Length; } catch { }

            // Already in the chosen folder (e.g. user picked Brave's Downloads
            // folder): keep the browser's completed file and name as-is instead
            // of renaming it to "(1)".
            string sourceDir = Path.GetDirectoryName(source) ?? "";
            if (string.Equals(Path.GetFullPath(sourceDir), Path.GetFullPath(dir), StringComparison.OrdinalIgnoreCase))
            {
                return Ok(id, new Dictionary<string, object> {
                    { "path", source }, { "filename", Path.GetFileName(source) }, { "bytes", bytes }
                });
            }

            string requestedName = GetString(dict, "filename");
            if (requestedName.Trim().Length == 0) requestedName = Path.GetFileName(source);
            string fileName = SanitizeFileName(requestedName);

            string destPath;
            try { destPath = MakeUniquePath(dir, fileName); }
            catch (Exception ex) { return ErrorResponse(id, ex.Message); }

            try
            {
                try
                {
                    File.Move(source, destPath);
                }
                catch (IOException)
                {
                    // Likely a different volume: copy to a temp file in the
                    // destination folder, publish it, then remove the source.
                    string temp = Path.Combine(dir, ".sd-move-" + Guid.NewGuid().ToString("N") + ".tmp");
                    try
                    {
                        File.Copy(source, temp, false);
                        File.Move(temp, destPath);
                    }
                    catch
                    {
                        try { if (File.Exists(temp)) File.Delete(temp); } catch { }
                        throw;
                    }
                    try { File.Delete(source); } catch { }
                }
            }
            catch (Exception ex)
            {
                return ErrorResponse(id, "Không chuyển được file vào thư mục đã chọn: " + ex.Message);
            }
            return Ok(id, new Dictionary<string, object> {
                { "path", destPath },
                { "filename", Path.GetFileName(destPath) },
                { "bytes", bytes }
            });
        }

        // -------------------------------------------------------------------
        // Security pipeline: Mark of the Web, Windows Defender scan, SHA-256
        // -------------------------------------------------------------------

        /// <summary>
        /// Ghi Alternate Data Stream `<path>:Zone.Identifier` (ZoneId=3: Internet)
        /// bằng Win32 CreateFileW (vì .NET Framework 4.x không cho phép dấu ':' trong Path).
        /// Best-effort: trả false nếu filesystem không hỗ trợ ADS (vd FAT32/exFAT).
        /// </summary>
        private static bool ApplyMarkOfTheWeb(string filePath)
        {
            if (string.IsNullOrEmpty(filePath)) return false;
            try
            {
                string adsPath = filePath + ":Zone.Identifier";
                using (SafeFileHandle handle = CreateFileW(
                    adsPath,
                    GENERIC_WRITE,
                    FILE_SHARE_NONE,
                    IntPtr.Zero,
                    CREATE_ALWAYS,
                    FILE_ATTRIBUTE_NORMAL,
                    IntPtr.Zero))
                {
                    if (handle == null || handle.IsInvalid) return false;
                    using (FileStream fs = new FileStream(handle, FileAccess.Write))
                    {
                        byte[] content = Encoding.ASCII.GetBytes("[ZoneTransfer]\r\nZoneId=3\r\n");
                        fs.Write(content, 0, content.Length);
                        fs.Flush();
                    }
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static string ValidateExistingLocalFile(string rawPath)
        {
            string trimmed = (rawPath ?? "").Trim();
            if (trimmed.Length == 0) throw new Exception("Thiếu đường dẫn file.");
            if (trimmed.Length > 248) throw new Exception("Đường dẫn file quá dài.");
            for (int i = 0; i < trimmed.Length; i++)
            {
                char c = trimmed[i];
                if (c < 32 || c == 127) throw new Exception("Đường dẫn chứa ký tự điều khiển không hợp lệ.");
            }
            if (trimmed.StartsWith("\\\\", StringComparison.Ordinal))
            {
                throw new Exception("Không hỗ trợ đường dẫn mạng (UNC).");
            }
            if (!Path.IsPathRooted(trimmed))
            {
                throw new Exception("Đường dẫn file phải là đường dẫn tuyệt đối.");
            }
            string full = Path.GetFullPath(trimmed);
            if (!File.Exists(full))
            {
                throw new Exception("Không tìm thấy file tại đường dẫn đã chỉ định.");
            }
            return full;
        }

        private static string FindMpCmdRunPath()
        {
            try
            {
                string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
                if (!string.IsNullOrEmpty(programData))
                {
                    string platformDir = Path.Combine(programData, "Microsoft", "Windows Defender", "Platform");
                    if (Directory.Exists(platformDir))
                    {
                        string[] subdirs = Directory.GetDirectories(platformDir);
                        Array.Sort(subdirs, StringComparer.OrdinalIgnoreCase);
                        for (int i = subdirs.Length - 1; i >= 0; i--)
                        {
                            string candidate = Path.Combine(subdirs[i], "MpCmdRun.exe");
                            if (File.Exists(candidate)) return candidate;
                        }
                    }
                }
            }
            catch { }

            try
            {
                string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                if (!string.IsNullOrEmpty(programFiles))
                {
                    string fallback = Path.Combine(programFiles, "Windows Defender", "MpCmdRun.exe");
                    if (File.Exists(fallback)) return fallback;
                }
            }
            catch { }

            return null;
        }

        private static string QuoteProcessArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            // Escape quotes and trailing backslashes per Windows CommandLineToArgvW rules.
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static Dictionary<string, object> HandleScanFile(object id, Dictionary<string, object> dict)
        {
            string filePath = ValidateExistingLocalFile(GetString(dict, "path"));
            string mpCmdRun = FindMpCmdRunPath();
            if (string.IsNullOrEmpty(mpCmdRun))
            {
                return Ok(id, new Dictionary<string, object> {
                    { "status", "unavailable" },
                    { "exitCode", -1 },
                    { "message", "Không tìm thấy Windows Defender (MpCmdRun.exe) trên máy." }
                });
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = mpCmdRun;
                psi.Arguments = "-Scan -ScanType 3 -File " + QuoteProcessArg(filePath);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                using (Process proc = new Process())
                {
                    proc.StartInfo = psi;
                    StringBuilder stdout = new StringBuilder();
                    StringBuilder stderr = new StringBuilder();
                    proc.OutputDataReceived += (s, e) => { if (e.Data != null && stdout.Length < 4096) stdout.AppendLine(e.Data); };
                    proc.ErrorDataReceived += (s, e) => { if (e.Data != null && stderr.Length < 4096) stderr.AppendLine(e.Data); };

                    if (!proc.Start())
                    {
                        return Ok(id, new Dictionary<string, object> {
                            { "status", "error" },
                            { "exitCode", -1 },
                            { "message", "Không khởi chạy được Windows Defender (MpCmdRun.exe)." }
                        });
                    }
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();

                    bool exited = proc.WaitForExit(DefenderScanTimeoutMs);
                    if (!exited)
                    {
                        try { proc.Kill(); } catch { }
                        return Ok(id, new Dictionary<string, object> {
                            { "status", "error" },
                            { "exitCode", -1 },
                            { "message", "Quét Windows Defender quá thời gian (60 giây)." }
                        });
                    }
                    // Ensure async output handlers finish flushing.
                    proc.WaitForExit();

                    int code = proc.ExitCode;
                    if (code == 0)
                    {
                        return Ok(id, new Dictionary<string, object> {
                            { "status", "clean" },
                            { "exitCode", 0 },
                            { "message", "Windows Defender: Không phát hiện mối đe dọa." }
                        });
                    }
                    if (code == 2)
                    {
                        return Ok(id, new Dictionary<string, object> {
                            { "status", "threat" },
                            { "exitCode", 2 },
                            { "message", "Cảnh báo: Windows Defender phát hiện mối đe dọa trong file này!" }
                        });
                    }
                    string detail = (stderr.ToString() + " " + stdout.ToString()).Trim();
                    if (detail.Length > 180) detail = detail.Substring(0, 180) + "…";
                    return Ok(id, new Dictionary<string, object> {
                        { "status", "error" },
                        { "exitCode", code },
                        { "message", detail.Length > 0 ? ("Windows Defender lỗi (mã " + code + "): " + detail) : ("Windows Defender trả về mã lỗi " + code + ".") }
                    });
                }
            }
            catch (Exception ex)
            {
                return Ok(id, new Dictionary<string, object> {
                    { "status", "error" },
                    { "exitCode", -1 },
                    { "message", "Không thể quét bằng Windows Defender: " + ex.Message }
                });
            }
        }

        private static Dictionary<string, object> HandleHashFile(object id, Dictionary<string, object> dict)
        {
            string filePath = ValidateExistingLocalFile(GetString(dict, "path"));
            long length;
            byte[] hashBytes;
            using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, FileOptions.SequentialScan))
            {
                length = fs.Length;
                using (SHA256 sha = SHA256.Create())
                {
                    hashBytes = sha.ComputeHash(fs);
                }
            }
            StringBuilder hex = new StringBuilder(hashBytes.Length * 2);
            for (int i = 0; i < hashBytes.Length; i++)
            {
                hex.Append(hashBytes[i].ToString("x2"));
            }
            return Ok(id, new Dictionary<string, object> {
                { "sha256", hex.ToString() },
                { "bytes", length }
            });
        }
    }
}
