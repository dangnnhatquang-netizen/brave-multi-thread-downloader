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
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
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
        public long UnflushedBytes;
        public bool RandomAccess;
        public FileStream Stream;
    }

    internal sealed class WriteJob
    {
        public object Id;
        public string TransferId;
        public long Offset;
        public byte[] Bytes;
    }

    internal sealed class DownloadRange
    {
        public long Start;
        public long End;
        public long Current;
    }

    // Trạng thái giám sát anti-straggler cho một download worker/socket.
    internal sealed class WorkerWatch
    {
        public HttpWebRequest ActiveRequest;
        public long RangeStart;
        public long RangeEnd;
        public long LastReadTicks;
        public long BytesSinceTick;
        public double EmaBytesPerSec;
        public int SlowTicks;
        public int RefreshCount;
        public bool Stopped;
        public readonly object Gate = new object();
    }

    internal sealed class NativeDownloadJob
    {
        public string DownloadId;
        public string Url;
        public string DestDir;
        public string FileName;
        public string TempPath;
        public string TempName;
        public string MetaPath;
        public long TotalBytes;
        public int Threads;
        public string IfRange;
        public string Cookie;
        public string UserAgent;
        public bool CheckMagicBytes;
        public bool ApplyMotw;
        public readonly object StateLock = new object();
        public List<DownloadRange> Ranges = new List<DownloadRange>();
        public readonly List<HttpWebRequest> ActiveRequests = new List<HttpWebRequest>();
        public readonly List<WorkerWatch> ActiveWatches = new List<WorkerWatch>();
        public long DownloadedBytes;
        public volatile bool Cancelled;
        public volatile bool Pausing;
        public volatile string FirstError;
        public readonly ManualResetEventSlim DoneEvent = new ManualResetEventSlim(false);
        public Thread CoordinatorThread;
    }

    internal static class Program
    {
        private const string HostVersion = "0.4.0";
        private const int MaxMessageBytes = 64 * 1024 * 1024; // 64 MiB JSON per message
        private const int MaxChunkBytes = 16 * 1024 * 1024;   // 16 MiB decoded per chunk
        private const int MaxFinalPathLength = 240;           // conservative Windows MAX_PATH margin
        private const int DefenderScanTimeoutMs = 60000;      // 60 seconds
        private const long PeriodicFlushBytes = 64L * 1024 * 1024; // 64 MiB non-blocking OS cache flush
        private const int MaxWriteQueueItems = 6;             // bounded producer-consumer queue (~12 MiB cap)
        private const int DownloadWorkerBufferSize = 2 * 1024 * 1024; // 2 MiB bộ đệm ghi lớn của mỗi HTTP download worker

        // Anti-straggler / slow-socket refresh.
        private const int SlowRefreshStallMs = 4500;                 // không byte mới >4.5s => coi là đứng im
        private const double SlowRefreshEmaBytesPerSec = 50.0 * 1024.0; // EMA <50 KiB/s => kết nối bị bóp
        private const int SlowRefreshSustainTicks = 4;               // EMA thấp/kéo dài ~4s trước khi abort
        private const long SlowRefreshMinGroupBytesPerSec = 1024L * 1024L; // tổng nhóm >=1 MiB/s mới coi "các worker khác đang nhanh"
        private const int SlowRefreshMaxPerWorker = 3;               // giới hạn số lần mở lại Range/worker
        private const long StealThresholdSmallBytes = 4L * 1024 * 1024;
        private const long StealThresholdMidBytes = 8L * 1024 * 1024;
        private const long StealThresholdLargeBytes = 32L * 1024 * 1024;
        private const long StealTotalSmallBytes = 64L * 1024 * 1024;  // tổng còn lại <=64 MiB -> ngưỡng steal 4 MiB
        private const long StealTotalMidBytes = 256L * 1024 * 1024;   // <=256 MiB -> 8 MiB; lớn hơn giữ 32 MiB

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

        private static readonly Guid FolderIdDownloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHGetKnownFolderPath(
            [MarshalAs(UnmanagedType.LPStruct)] Guid rfid,
            uint dwFlags,
            IntPtr hToken,
            out IntPtr ppszPath
        );

        private static string GetDefaultDownloadsDirectory()
        {
            IntPtr ptr = IntPtr.Zero;
            try
            {
                if (SHGetKnownFolderPath(FolderIdDownloads, 0, IntPtr.Zero, out ptr) == 0 && ptr != IntPtr.Zero)
                {
                    string known = Marshal.PtrToStringUni(ptr);
                    if (!string.IsNullOrEmpty(known)) return NormalizeDirectory(known);
                }
            }
            catch { }
            finally
            {
                if (ptr != IntPtr.Zero) Marshal.FreeCoTaskMem(ptr);
            }

            try
            {
                string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (!string.IsNullOrEmpty(profile))
                {
                    return NormalizeDirectory(Path.Combine(profile, "Downloads"));
                }
            }
            catch { }
            return "";
        }

        private static readonly object Sync = new object();
        private static readonly object OutputLock = new object();
        private static readonly object WriteQueueLock = new object();
        private static readonly Queue<WriteJob> WriteQueue = new Queue<WriteJob>();
        private static int WriteQueueActive = 0;
        private static bool WriterStop = false;
        private static Stream CurrentOutput = null;
        private static readonly Dictionary<string, Transfer> Transfers = new Dictionary<string, Transfer>(StringComparer.Ordinal);
        private static readonly Dictionary<string, NativeDownloadJob> ActiveDownloads = new Dictionary<string, NativeDownloadJob>(StringComparer.Ordinal);
        private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = MaxMessageBytes };

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length > 0 && (args[0] == "--version" || args[0] == "-v"))
            {
                Console.WriteLine(HostVersion);
                return 0;
            }

            // Mở rộng giới hạn kết nối TCP đồng thời cho chế độ tải trực tiếp trong Native Host
            // (mặc định của .NET Framework chỉ là 2 kết nối/host!).
            ServicePointManager.DefaultConnectionLimit = 64;
            ServicePointManager.Expect100Continue = false;
            ServicePointManager.UseNagleAlgorithm = false;
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)12288 | SecurityProtocolType.Tls12;
            }
            catch
            {
                try { ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12; } catch { }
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
            // Dùng BufferedStream lớn (256 KiB đọc stdin / 64 KiB ghi stdout) và tách
            // luồng ghi đĩa riêng (producer-consumer) để việc đọc pipe + giải mã Base64
            // chạy song song với Disk I/O.
            Stream input = new BufferedStream(Console.OpenStandardInput(), 256 * 1024);
            Stream output = new BufferedStream(Console.OpenStandardOutput(), 64 * 1024);
            CurrentOutput = output;

            lock (WriteQueueLock)
            {
                WriteQueue.Clear();
                WriteQueueActive = 0;
                WriterStop = false;
            }

            Thread writerThread = new Thread(() => WriterLoop(output));
            writerThread.IsBackground = true;
            writerThread.Start();

            try
            {
                while (true)
                {
                    byte[] header = ReadExact(input, 4);
                    if (header == null) break;
                    int length = BitConverter.ToInt32(header, 0);
                    if (length < 0 || length > MaxMessageBytes)
                    {
                        DrainWriteQueue();
                        WriteMessage(output, ErrorResponse(null, "Kích thước message không hợp lệ."));
                        break;
                    }
                    byte[] payload = ReadExact(input, length);
                    if (payload == null) break;
                    string json = Encoding.UTF8.GetString(payload);

                    WriteJob fastJob;
                    string fastError;
                    if (TryParseFastSaveWriteAt(json, out fastJob, out fastError))
                    {
                        if (fastError != null)
                        {
                            DrainWriteQueue();
                            WriteMessage(output, ErrorResponse(fastJob != null ? fastJob.Id : null, fastError));
                        }
                        else
                        {
                            EnqueueWriteJob(fastJob);
                        }
                        continue;
                    }

                    // Các lệnh điều khiển (saveEnd, savePause, saveAbort, saveMeta, ...) luôn đợi
                    // hàng đợi ghi xả hết trước khi chạy để đảm bảo thứ tự tuyệt đối.
                    DrainWriteQueue();
                    object response = HandleJson(json);
                    if (response != null) WriteMessage(output, response);
                }
            }
            finally
            {
                lock (WriteQueueLock)
                {
                    WriterStop = true;
                    Monitor.PulseAll(WriteQueueLock);
                }
                try { writerThread.Join(); } catch { }
            }
        }

        private static void EnqueueWriteJob(WriteJob job)
        {
            lock (WriteQueueLock)
            {
                while (WriteQueue.Count >= MaxWriteQueueItems && !WriterStop)
                {
                    Monitor.Wait(WriteQueueLock);
                }
                if (WriterStop) return;
                WriteQueue.Enqueue(job);
                WriteQueueActive++;
                Monitor.PulseAll(WriteQueueLock);
            }
        }

        private static void DrainWriteQueue()
        {
            lock (WriteQueueLock)
            {
                while (WriteQueueActive > 0)
                {
                    Monitor.Wait(WriteQueueLock);
                }
            }
        }

        private static void WriterLoop(Stream output)
        {
            while (true)
            {
                WriteJob job = null;
                lock (WriteQueueLock)
                {
                    while (WriteQueue.Count == 0 && !WriterStop)
                    {
                        Monitor.Wait(WriteQueueLock);
                    }
                    if (WriteQueue.Count == 0 && WriterStop) return;
                    job = WriteQueue.Dequeue();
                    Monitor.PulseAll(WriteQueueLock);
                }

                try
                {
                    object response = ExecuteWriteJob(job);
                    if (response != null) WriteMessage(output, response);
                }
                catch (Exception ex)
                {
                    try { WriteMessage(output, ErrorResponse(job != null ? job.Id : null, ex.Message)); } catch { }
                }
                finally
                {
                    lock (WriteQueueLock)
                    {
                        WriteQueueActive--;
                        Monitor.PulseAll(WriteQueueLock);
                    }
                }
            }
        }

        private static object ExecuteWriteJob(WriteJob job)
        {
            Transfer transfer;
            lock (Sync)
            {
                if (string.IsNullOrEmpty(job.TransferId) || !Transfers.TryGetValue(job.TransferId, out transfer))
                {
                    return ErrorResponse(job.Id, "Không tìm thấy phiên lưu file (transfer).");
                }
                if (transfer.Stream == null) return ErrorResponse(job.Id, "Phiên lưu file đã kết thúc.");
                if (transfer.ExpectedBytes > 0 && (job.Offset > transfer.ExpectedBytes || job.Bytes.Length > transfer.ExpectedBytes - job.Offset))
                {
                    return ErrorResponse(job.Id, "Vị trí ghi vượt quá tổng dung lượng file đã khai báo.");
                }
                try
                {
                    transfer.RandomAccess = true;
                    transfer.Stream.Seek(job.Offset, SeekOrigin.Begin);
                    transfer.Stream.Write(job.Bytes, 0, job.Bytes.Length);
                    transfer.ReceivedBytes += job.Bytes.Length;
                    transfer.UnflushedBytes += job.Bytes.Length;
                    if (transfer.UnflushedBytes >= PeriodicFlushBytes)
                    {
                        transfer.Stream.Flush(false);
                        transfer.UnflushedBytes = 0;
                    }
                    long fileLength = transfer.Stream.Length;
                    return Ok(job.Id, new Dictionary<string, object> {
                        { "offset", job.Offset },
                        { "writtenBytes", job.Bytes.Length },
                        { "fileLength", fileLength }
                    });
                }
                catch (Exception ex)
                {
                    return ErrorResponse(job.Id, "Không ghi được file tại vị trí " + job.Offset + ": " + ex.Message);
                }
            }
        }

        private static int SkipJsonWhitespace(string s, int i)
        {
            while (i < s.Length)
            {
                char c = s[i];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') i++;
                else break;
            }
            return i;
        }

        /// <summary>
        /// Fast-path parser cho gói `saveWriteAt` không có `meta` và không có ký tự escape:
        /// bỏ qua JavaScriptSerializer (vốn rất chậm trên .NET Framework với chuỗi Base64 nhiều MB).
        /// Nếu gặp bất kỳ cấu trúc bất thường nào thì trả false để fallback sang JavaScriptSerializer.
        /// </summary>
        private static bool TryParseFastSaveWriteAt(string json, out WriteJob job, out string fastError)
        {
            job = null;
            fastError = null;
            if (string.IsNullOrEmpty(json)) return false;
            if (json.IndexOf("\"saveWriteAt\"", StringComparison.Ordinal) < 0) return false;
            if (json.IndexOf("\"meta\"", StringComparison.Ordinal) >= 0) return false;

            int len = json.Length;
            int i = SkipJsonWhitespace(json, 0);
            if (i >= len || json[i] != '{') return false;
            i++;

            bool hasType = false;
            bool hasTransferId = false;
            bool hasOffset = false;
            bool hasData = false;
            object idObj = null;
            string transferId = "";
            long offset = -1;
            int dataStart = 0;
            int dataLen = 0;

            while (true)
            {
                i = SkipJsonWhitespace(json, i);
                if (i >= len) return false;
                if (json[i] == '}') { i++; break; }
                if (json[i] != '"') return false;
                int keyStart = ++i;
                while (i < len && json[i] != '"')
                {
                    if (json[i] == '\\') return false;
                    i++;
                }
                if (i >= len) return false;
                int keyLen = i - keyStart;
                i++; // skip closing '"'

                i = SkipJsonWhitespace(json, i);
                if (i >= len || json[i] != ':') return false;
                i = SkipJsonWhitespace(json, i + 1);
                if (i >= len) return false;

                string key = json.Substring(keyStart, keyLen);
                char vc = json[i];
                if (vc == '"')
                {
                    int valStart = ++i;
                    while (i < len && json[i] != '"')
                    {
                        if (json[i] == '\\') return false;
                        i++;
                    }
                    if (i >= len) return false;
                    int valLen = i - valStart;
                    i++; // skip closing '"'

                    if (key == "type")
                    {
                        if (valLen != 11 || string.CompareOrdinal(json, valStart, "saveWriteAt", 0, 11) != 0) return false;
                        hasType = true;
                    }
                    else if (key == "transferId")
                    {
                        transferId = json.Substring(valStart, valLen);
                        hasTransferId = true;
                    }
                    else if (key == "data")
                    {
                        dataStart = valStart;
                        dataLen = valLen;
                        hasData = true;
                    }
                    else if (key == "id")
                    {
                        idObj = json.Substring(valStart, valLen);
                    }
                    else
                    {
                        return false;
                    }
                }
                else if (vc == '-' || (vc >= '0' && vc <= '9'))
                {
                    int numStart = i;
                    if (vc == '-') i++;
                    int digitsStart = i;
                    while (i < len && json[i] >= '0' && json[i] <= '9') i++;
                    if (i == digitsStart) return false;
                    if (i < len && (json[i] == '.' || json[i] == 'e' || json[i] == 'E')) return false;
                    long parsedNum;
                    if (!long.TryParse(json.Substring(numStart, i - numStart), System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out parsedNum))
                    {
                        return false;
                    }
                    if (key == "id")
                    {
                        idObj = (parsedNum >= int.MinValue && parsedNum <= int.MaxValue) ? (object)(int)parsedNum : (object)parsedNum;
                    }
                    else if (key == "offset")
                    {
                        offset = parsedNum;
                        hasOffset = true;
                    }
                    else
                    {
                        return false;
                    }
                }
                else
                {
                    return false;
                }

                i = SkipJsonWhitespace(json, i);
                if (i >= len) return false;
                if (json[i] == ',') { i++; continue; }
                if (json[i] == '}') { i++; break; }
                return false;
            }

            i = SkipJsonWhitespace(json, i);
            if (i != len) return false;
            if (!hasType || !hasTransferId || !hasOffset || !hasData) return false;

            if (offset < 0)
            {
                job = new WriteJob { Id = idObj };
                fastError = "Vị trí ghi (offset) không hợp lệ.";
                return true;
            }

            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(json.Substring(dataStart, dataLen));
            }
            catch
            {
                job = new WriteJob { Id = idObj };
                fastError = "Dữ liệu chunk không hợp lệ (base64).";
                return true;
            }
            if (bytes.Length > MaxChunkBytes)
            {
                job = new WriteJob { Id = idObj };
                fastError = "Chunk quá lớn.";
                return true;
            }

            job = new WriteJob
            {
                Id = idObj,
                TransferId = transferId,
                Offset = offset,
                Bytes = bytes
            };
            return true;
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
            lock (OutputLock)
            {
                string json = Serializer.Serialize(message);
                byte[] body = Encoding.UTF8.GetBytes(json);
                byte[] header = BitConverter.GetBytes(body.Length);
                output.Write(header, 0, header.Length);
                output.Write(body, 0, body.Length);
                output.Flush();
            }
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
                            { "platform", "win32" },
                            { "supportsNativeDownload", true },
                            { "defaultDownloadsDir", GetDefaultDownloadsDirectory() }
                        });
                    case "downloadStart":
                        return HandleDownloadStart(id, dict);
                    case "downloadPause":
                        return HandleDownloadPause(id, dict);
                    case "downloadCancel":
                        return HandleDownloadCancel(id, dict);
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

        private static string FormatAccessDeniedMessage(string dir, Exception ex)
        {
            string user = "";
            try { user = WindowsIdentity.GetCurrent().Name; } catch { }
            string detail = ex != null ? ex.Message : "";
            string hr = ex != null ? ("0x" + ex.HResult.ToString("X8")) : "";
            return "Windows chặn quyền ghi vào \"" + dir + "\" (Access Denied" +
                (hr.Length > 0 ? ", " + hr : "") +
                (user.Length > 0 ? ", user=" + user : "") +
                (detail.Length > 0 ? ": " + detail : "") +
                "). Hãy tắt Controlled folder access hoặc kiểm tra quyền ghi của thư mục / ứng dụng bảo mật.";
        }

        private static void EnsureDirectoryWritable(string dir)
        {
            string probe = Path.Combine(dir, ".sd-write-test-" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                Directory.CreateDirectory(dir);
                // Dùng FileOptions.DeleteOnClose + FileShare.ReadWrite|Delete để kernel Windows
                // tự xóa file test nguyên tử khi đóng stream, tránh lỗi Access Denied do trình
                // diệt virus (Windows Defender) tạm khóa file ngay lúc vừa đóng.
                using (FileStream stream = new FileStream(
                    probe,
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.ReadWrite | FileShare.Delete,
                    4096,
                    FileOptions.DeleteOnClose))
                {
                    stream.WriteByte(0);
                    stream.Flush();
                }
            }
            catch (UnauthorizedAccessException ex)
            {
                throw new Exception(FormatAccessDeniedMessage(dir, ex));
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
                    stream = new FileStream(tempPath, FileMode.Open, FileAccess.ReadWrite, FileShare.Read, 1024 * 1024, FileOptions.RandomAccess);
                }
                else
                {
                    FileOptions opts = randomAccess ? FileOptions.RandomAccess : FileOptions.SequentialScan;
                    FileAccess access = randomAccess ? FileAccess.ReadWrite : FileAccess.Write;
                    stream = new FileStream(tempPath, FileMode.CreateNew, access, FileShare.Read, 1024 * 1024, opts);
                }
            }
            catch (UnauthorizedAccessException ex)
            {
                if (stream != null) stream.Dispose();
                if (!isResume) DeleteFileBestEffort(tempPath);
                return ErrorResponse(id, FormatAccessDeniedMessage(dir, ex));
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
                    transfer.UnflushedBytes += bytes.Length;
                    if (transfer.UnflushedBytes >= PeriodicFlushBytes)
                    {
                        // Flush(false): đẩy buffer .NET sang Windows page cache mỗi 64 MiB (không fsync đĩa).
                        transfer.Stream.Flush(false);
                        transfer.UnflushedBytes = 0;
                    }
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
            List<NativeDownloadJob> activeJobs;
            lock (Sync)
            {
                activeJobs = new List<NativeDownloadJob>(ActiveDownloads.Values);
            }
            foreach (NativeDownloadJob job in activeJobs)
            {
                try
                {
                    job.Cancelled = true;
                    AbortJobRequests(job);
                    job.DoneEvent.Wait(5000);
                }
                catch { }
            }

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

        // -------------------------------------------------------------------
        // Native Direct Multi-Threaded HTTP Range Downloader (NDM/IDM-style)
        // -------------------------------------------------------------------

        private static readonly HashSet<string> DisguisedCheckExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            ".pdf", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg",
            ".mp4", ".mkv", ".avi", ".mov", ".webm", ".mp3", ".wav", ".flac",
            ".zip", ".rar", ".7z", ".tar", ".gz",
            ".txt", ".csv", ".json", ".xml", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"
        };

        private static bool IsDisguisedExecutableExtension(string filename)
        {
            if (string.IsNullOrEmpty(filename)) return false;
            string ext = Path.GetExtension(filename);
            return !string.IsNullOrEmpty(ext) && DisguisedCheckExtensions.Contains(ext);
        }

        private static void RegisterJobRequest(NativeDownloadJob job, HttpWebRequest req)
        {
            lock (job.StateLock)
            {
                if (job.Cancelled || job.Pausing)
                {
                    try { req.Abort(); } catch { }
                    return;
                }
                job.ActiveRequests.Add(req);
            }
        }

        private static void UnregisterJobRequest(NativeDownloadJob job, HttpWebRequest req)
        {
            lock (job.StateLock)
            {
                job.ActiveRequests.Remove(req);
            }
        }

        private static void AbortJobRequests(NativeDownloadJob job)
        {
            List<HttpWebRequest> snapshot;
            lock (job.StateLock)
            {
                snapshot = new List<HttpWebRequest>(job.ActiveRequests);
            }
            foreach (HttpWebRequest req in snapshot)
            {
                try { req.Abort(); } catch { }
            }
        }

        private static void FailNativeJob(NativeDownloadJob job, string error)
        {
            if (string.IsNullOrEmpty(job.FirstError))
            {
                job.FirstError = error;
            }
            AbortJobRequests(job);
        }

        private static Dictionary<string, object> HandleDownloadStart(object id, Dictionary<string, object> dict)
        {
            string url = GetString(dict, "url").Trim();
            Uri parsedUri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out parsedUri) ||
                (parsedUri.Scheme != Uri.UriSchemeHttp && parsedUri.Scheme != Uri.UriSchemeHttps))
            {
                return ErrorResponse(id, "URL không hợp lệ. Chỉ hỗ trợ http:// hoặc https://.");
            }

            string rawDir = GetString(dict, "destDir");
            if (rawDir.Trim().Length == 0)
            {
                return ErrorResponse(id, "Chưa chọn thư mục lưu.");
            }
            string dir = NormalizeDirectory(rawDir);
            EnsureDirectoryWritable(dir);

            string fileName = SanitizeFileName(GetString(dict, "filename"));
            long totalBytes = GetLong(dict, "totalBytes");
            if (totalBytes <= 0)
            {
                return ErrorResponse(id, "Tổng dung lượng file không hợp lệ.");
            }

            long rawThreads = GetLong(dict, "threads");
            int threads = (rawThreads >= 1 && rawThreads <= 16) ? (int)rawThreads : 8;

            string downloadId = GetString(dict, "downloadId").Trim();
            if (downloadId.Length == 0) downloadId = Guid.NewGuid().ToString("N");

            string resumeTempName = GetString(dict, "resumeTempName").Trim();
            bool isResume = resumeTempName.Length > 0;
            if (isResume && !IsValidTempName(resumeTempName))
            {
                return ErrorResponse(id, "Tên file tạm để tiếp tục tải không hợp lệ.");
            }

            string tempName = isResume ? resumeTempName : (".sd-part-" + Guid.NewGuid().ToString("N") + ".tmp");
            string tempPath = Path.Combine(dir, tempName);
            string metaPath = tempPath + ".meta.json";
            if (metaPath.Length >= MaxFinalPathLength)
            {
                return ErrorResponse(id, "Đường dẫn file tạm quá dài. Hãy chọn thư mục nông hơn.");
            }

            List<DownloadRange> ranges = new List<DownloadRange>();
            long initialDownloaded = 0;

            if (isResume && dict.ContainsKey("ranges") && dict["ranges"] is object[])
            {
                object[] rawRanges = (object[])dict["ranges"];
                long remainingBytes = 0;
                foreach (object item in rawRanges)
                {
                    Dictionary<string, object> rDict = item as Dictionary<string, object>;
                    if (rDict == null) continue;
                    long s = GetLong(rDict, "start");
                    long e = GetLong(rDict, "end");
                    if (s >= 0 && e >= s && e < totalBytes)
                    {
                        ranges.Add(new DownloadRange { Start = s, End = e, Current = s });
                        remainingBytes += (e - s + 1);
                    }
                }
                initialDownloaded = Math.Max(0, totalBytes - remainingBytes);
            }

            if (ranges.Count == 0)
            {
                // Chia file thành N đoạn liên tục lớn (kiểu NDM/IDM) để giữ TCP window tối đa.
                int partCount = (int)Math.Min(threads, Math.Max(1, totalBytes / (256 * 1024)));
                if (partCount < 1) partCount = 1;
                long baseSize = totalBytes / partCount;
                long cursor = 0;
                for (int i = 0; i < partCount; i++)
                {
                    long end = (i == partCount - 1) ? (totalBytes - 1) : (cursor + baseSize - 1);
                    ranges.Add(new DownloadRange { Start = cursor, End = end, Current = cursor });
                    cursor = end + 1;
                }
            }

            // Tạo mới (hoặc mở lại khi resume) file tạm và đặt sẵn kích thước để các worker mở
            // FileStream độc lập (FileShare.ReadWrite) không cần lock khi ghi song song.
            try
            {
                if (isResume)
                {
                    if (!File.Exists(tempPath))
                    {
                        return ErrorResponse(id, "Không tìm thấy file tạm để tiếp tục tải.");
                    }
                    using (FileStream initStream = new FileStream(tempPath, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite))
                    {
                        if (initStream.Length < totalBytes) initStream.SetLength(totalBytes);
                    }
                }
                else
                {
                    using (FileStream initStream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.ReadWrite))
                    {
                        initStream.SetLength(totalBytes);
                    }
                }
            }
            catch (UnauthorizedAccessException ex)
            {
                if (!isResume) DeleteFileBestEffort(tempPath);
                return ErrorResponse(id, FormatAccessDeniedMessage(dir, ex));
            }
            catch (Exception ex)
            {
                if (!isResume) DeleteFileBestEffort(tempPath);
                return ErrorResponse(id, "Không tạo được file tạm trong thư mục đã chọn: " + ex.Message);
            }

            NativeDownloadJob job = new NativeDownloadJob();
            job.DownloadId = downloadId;
            job.Url = url;
            job.DestDir = dir;
            job.FileName = fileName;
            job.TempPath = tempPath;
            job.TempName = tempName;
            job.MetaPath = metaPath;
            job.TotalBytes = totalBytes;
            job.Threads = threads;
            job.IfRange = GetString(dict, "ifRange").Trim();
            job.Cookie = GetString(dict, "cookie");
            job.UserAgent = GetString(dict, "userAgent");
            job.CheckMagicBytes = !dict.ContainsKey("checkMagicBytes") || GetBool(dict, "checkMagicBytes");
            job.ApplyMotw = !dict.ContainsKey("applyMotw") || GetBool(dict, "applyMotw");
            job.Ranges = ranges;
            job.DownloadedBytes = initialDownloaded;

            lock (Sync)
            {
                ActiveDownloads[downloadId] = job;
            }

            Thread coord = new Thread(() => RunNativeDownloadJob(job));
            coord.IsBackground = true;
            job.CoordinatorThread = coord;
            coord.Start();

            return Ok(id, new Dictionary<string, object> {
                { "downloadId", downloadId },
                { "destDir", dir },
                { "filename", fileName },
                { "tempName", tempName },
                { "threads", ranges.Count }
            });
        }

        private static Dictionary<string, object> HandleDownloadPause(object id, Dictionary<string, object> dict)
        {
            string downloadId = GetString(dict, "downloadId").Trim();
            NativeDownloadJob job;
            lock (Sync)
            {
                if (!ActiveDownloads.TryGetValue(downloadId, out job))
                {
                    return ErrorResponse(id, "Không tìm thấy lượt tải đang chạy để tạm dừng.");
                }
            }

            job.Pausing = true;
            AbortJobRequests(job);
            job.DoneEvent.Wait(10000);

            List<Dictionary<string, object>> remaining = new List<Dictionary<string, object>>();
            lock (job.StateLock)
            {
                foreach (DownloadRange r in job.Ranges)
                {
                    if (r.Current <= r.End)
                    {
                        remaining.Add(new Dictionary<string, object> {
                            { "start", r.Current },
                            { "end", r.End }
                        });
                    }
                }
            }

            if (dict.ContainsKey("meta") && dict["meta"] != null)
            {
                try { WriteMetaFile(job.MetaPath, dict["meta"]); } catch { }
            }

            return Ok(id, new Dictionary<string, object> {
                { "paused", true },
                { "tempName", job.TempName },
                { "downloadedBytes", Interlocked.Read(ref job.DownloadedBytes) },
                { "remainingRanges", remaining }
            });
        }

        private static Dictionary<string, object> HandleDownloadCancel(object id, Dictionary<string, object> dict)
        {
            string downloadId = GetString(dict, "downloadId").Trim();
            NativeDownloadJob job;
            lock (Sync)
            {
                ActiveDownloads.TryGetValue(downloadId, out job);
            }
            if (job != null)
            {
                job.Cancelled = true;
                AbortJobRequests(job);
                job.DoneEvent.Wait(10000);
            }
            return Ok(id, new Dictionary<string, object> { { "cancelled", true } });
        }

        private static DownloadRange TryStealRange(NativeDownloadJob job)
        {
            lock (job.StateLock)
            {
                long totalRemaining = 0;
                DownloadRange largest = null;
                long largestRemaining = 0;
                foreach (DownloadRange r in job.Ranges)
                {
                    long rem = r.End - r.Current + 1;
                    if (rem > 0) totalRemaining += rem;
                    if (rem > largestRemaining)
                    {
                        largestRemaining = rem;
                        largest = r;
                    }
                }

                // Hạ ngưỡng khi gần về đích để một socket chậm không kéo cả đuôi:
                // file lớn giữ 32 MiB chống cắt vụn; tổng còn <=256 MiB dùng 8 MiB; <=64 MiB dùng 4 MiB.
                long minStealBytes = StealThresholdLargeBytes;
                if (totalRemaining <= StealTotalSmallBytes) minStealBytes = StealThresholdSmallBytes;
                else if (totalRemaining <= StealTotalMidBytes) minStealBytes = StealThresholdMidBytes;

                if (largest == null || largestRemaining < minStealBytes) return null;

                long mid = largest.Current + (largestRemaining / 2);
                long oldEnd = largest.End;
                largest.End = mid;
                DownloadRange stolen = new DownloadRange { Start = mid + 1, End = oldEnd, Current = mid + 1 };
                job.Ranges.Add(stolen);
                try
                {
                    Console.Error.WriteLine("[SD] steal straggler/largest range " + largest.Current + "-" + oldEnd
                        + " rem=" + (largestRemaining / 1048576) + "MiB totalRem=" + (totalRemaining / 1048576)
                        + "MiB threshold=" + (minStealBytes / 1048576) + "MiB splitAt=" + mid);
                }
                catch { }
                return stolen;
            }
        }

        private static void DownloadWorker(NativeDownloadJob job, DownloadRange initialRange)
        {
            const int MaxRetries = 6;
            DownloadRange range = initialRange;

            // Bộ đệm ghi lớn riêng của worker (2 MiB), tái sử dụng qua mọi vòng đọc/lần đổi range.
            // Mỗi worker có FileStream riêng và ghi tuần tự trong range của nó: giữ nhiều I/O
            // outstanding để HDD/NCQ tối ưu, đồng thời khối lớn giảm số lệnh ghi so với 256 KiB.
            byte[] accum = new byte[DownloadWorkerBufferSize];
            int accumLen = 0;
            bool magicChecked = (initialRange.Start != 0) || !job.CheckMagicBytes || !IsDisguisedExecutableExtension(job.FileName);

            WorkerWatch watch = new WorkerWatch();
            watch.LastReadTicks = DateTime.UtcNow.Ticks;
            lock (job.ActiveWatches) { job.ActiveWatches.Add(watch); }

            FileStream fs = null;
            try
            {
                fs = new FileStream(job.TempPath, FileMode.Open, FileAccess.Write, FileShare.ReadWrite,
                    1024 * 1024, FileOptions.RandomAccess);

                while (range != null && !job.Cancelled && !job.Pausing && string.IsNullOrEmpty(job.FirstError))
                {
                    int attempt = 0;
                        while (!job.Cancelled && !job.Pausing && string.IsNullOrEmpty(job.FirstError))
                        {
                            long startPos;
                            long endPos;
                            lock (job.StateLock)
                            {
                                startPos = range.Current;
                                endPos = range.End;
                            }
                            if (startPos > endPos) break;

                            HttpWebRequest req = null;
                            try
                            {
                                req = (HttpWebRequest)WebRequest.Create(job.Url);
                                req.Method = "GET";
                                req.AddRange(startPos, endPos);
                                req.AutomaticDecompression = DecompressionMethods.None;
                                req.AllowAutoRedirect = true;
                                req.ReadWriteTimeout = 20000;
                                req.Timeout = 20000;
                                req.KeepAlive = true;
                                req.ServicePoint.ConnectionLimit = 64;
                                if (!string.IsNullOrEmpty(job.IfRange)) req.Headers["If-Range"] = job.IfRange;
                                if (!string.IsNullOrEmpty(job.Cookie)) req.Headers["Cookie"] = job.Cookie;
                                if (!string.IsNullOrEmpty(job.UserAgent)) req.UserAgent = job.UserAgent;

                                RegisterJobRequest(job, req);
                                lock (watch.Gate)
                                {
                                    watch.ActiveRequest = req;
                                    watch.RangeStart = startPos;
                                    watch.RangeEnd = endPos;
                                    watch.LastReadTicks = DateTime.UtcNow.Ticks;
                                    watch.BytesSinceTick = 0;
                                }
                                if (job.Cancelled || job.Pausing) break;

                                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                                {
                                    if (resp.StatusCode != HttpStatusCode.PartialContent)
                                    {
                                        if (resp.StatusCode == HttpStatusCode.OK)
                                        {
                                            FailNativeJob(job, "Server không còn hỗ trợ Range/file đã thay đổi (HTTP 200).");
                                            return;
                                        }
                                        throw new WebException("HTTP " + (int)resp.StatusCode);
                                    }

                                    string encoding = (resp.ContentEncoding ?? "").Trim();
                                    if (encoding.Length > 0 && !string.Equals(encoding, "identity", StringComparison.OrdinalIgnoreCase))
                                    {
                                        FailNativeJob(job, "Máy chủ trả về nội dung đã nén (Content-Encoding: " + encoding + ").");
                                        return;
                                    }

                                    // Đẩy nốt bộ đệm của response trước rồi đưa con trỏ về đúng đầu response/range này.
                                    FlushAccumToFile(fs, accum, ref accumLen);
                                    fs.Seek(startPos, SeekOrigin.Begin);

                                    using (Stream netStream = resp.GetResponseStream())
                                    {
                                        while (!job.Cancelled && !job.Pausing && string.IsNullOrEmpty(job.FirstError))
                                        {
                                            long curEnd;
                                            long curPos;
                                            lock (job.StateLock)
                                            {
                                                curPos = range.Current;
                                                curEnd = range.End;
                                            }
                                            long remaining = curEnd - curPos + 1;
                                            if (remaining <= 0) break;

                                            int freeSpace = accum.Length - accumLen;
                                            if (freeSpace <= 0)
                                            {
                                                FlushAccumToFile(fs, accum, ref accumLen);
                                                freeSpace = accum.Length;
                                            }
                                            int toRead = (int)Math.Min(freeSpace, remaining);
                                            int read = netStream.Read(accum, accumLen, toRead);
                                            if (read <= 0) break;

                                            lock (watch.Gate)
                                            {
                                                watch.LastReadTicks = DateTime.UtcNow.Ticks;
                                                watch.BytesSinceTick += read;
                                            }

                                            // Re-check endPos sau khi đọc phòng trường hợp worker khác vừa cắt đôi đoạn này.
                                            long allowed;
                                            lock (job.StateLock)
                                            {
                                                long latestRemaining = range.End - range.Current + 1;
                                                if (latestRemaining <= 0) break;
                                                allowed = Math.Min(read, latestRemaining);
                                                range.Current += allowed;
                                            }

                                            // Chỉ giữ lại phần thuộc về range này (đuôi đọc thừa có thể đã bị worker khác ăn cắp).
                                            accumLen = accumLen + (int)allowed;
                                            Interlocked.Add(ref job.DownloadedBytes, allowed);

                                            // Kiểm tra giả mạo đuôi file thực thi (MZ header ở byte 0-1 của file; chỉ worker range 0).
                                            if (!magicChecked)
                                            {
                                                if (accumLen >= 2)
                                                {
                                                    if (accum[0] == 0x4D && accum[1] == 0x5A)
                                                    {
                                                        FailNativeJob(job, "Phát hiện tệp giả mạo định dạng: tệp có đuôi tài liệu/media nhưng thực chất là tệp thực thi Windows (MZ).");
                                                        accumLen = 0; // không đẩy khối MZ xuống đĩa
                                                        return;
                                                    }
                                                    magicChecked = true;
                                                }
                                            }

                                            // Đủ một khối lớn: đẩy cho luồng ghi đĩa chuyên biệt (hàng đợi có backpressure).
                                            if (accumLen >= accum.Length)
                                            {
                                                FlushAccumToFile(fs, accum, ref accumLen);
                                            }
                                            attempt = 0; // reset retry counter khi đang chảy dữ liệu
                                        }
                                    }
                                    FlushAccumToFile(fs, accum, ref accumLen);
                                }
                            }
                            catch (WebException wex)
                            {
                                try { FlushAccumToFile(fs, accum, ref accumLen); } catch { }
                                if (job.Cancelled || job.Pausing || !string.IsNullOrEmpty(job.FirstError)) break;
                                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                                if (errResp != null)
                                {
                                    int code = (int)errResp.StatusCode;
                                    try { errResp.Close(); } catch { }
                                    bool retryable = code == 408 || code == 425 || code == 429 || code == 500 || code == 502 || code == 503 || code == 504;
                                    if (!retryable)
                                    {
                                        FailNativeJob(job, "Máy chủ trả về HTTP " + code + ". Không thể tải tiếp.");
                                        return;
                                    }
                                }
                                attempt++;
                                if (attempt > MaxRetries)
                                {
                                    FailNativeJob(job, "Lỗi kết nối mạng khi tải file: " + wex.Message);
                                    return;
                                }
                                Thread.Sleep(Math.Min(4000, 400 * (1 << Math.Min(attempt - 1, 4))));
                            }
                            catch (Exception ex)
                            {
                                try { FlushAccumToFile(fs, accum, ref accumLen); } catch { }
                                if (job.Cancelled || job.Pausing || !string.IsNullOrEmpty(job.FirstError)) break;
                                attempt++;
                                if (attempt > MaxRetries)
                                {
                                    FailNativeJob(job, "Lỗi trong lúc tải dữ liệu: " + ex.Message);
                                    return;
                                }
                                Thread.Sleep(Math.Min(4000, 400 * (1 << Math.Min(attempt - 1, 4))));
                            }
                            finally
                            {
                                if (req != null)
                                {
                                    try { lock (watch.Gate) { watch.ActiveRequest = null; } } catch { }
                                    UnregisterJobRequest(job, req);
                                }
                            }
                        }

                        if (job.Cancelled || job.Pausing || !string.IsNullOrEmpty(job.FirstError)) break;

                        // Xong đoạn hiện tại: ghi nốt phần tích lũy rồi cắt đôi đoạn dài nhất (NDM/IDM).
                        FlushAccumToFile(fs, accum, ref accumLen);
                        if (job.Cancelled || job.Pausing || !string.IsNullOrEmpty(job.FirstError)) break;
                        range = TryStealRange(job);
                        // accum được tái sử dụng cho range mới; fs sẽ Seek tới offset mới ở response kế tiếp.
                    }

                    // Thoát outer (hoàn tất/pause/cancel): ghi nốt phần tích lũy còn lại và đẩy OS buffer.
                    FlushAccumToFile(fs, accum, ref accumLen);
                    try { fs.Flush(false); } catch { }
            }
            catch (Exception ex)
            {
                if (!job.Cancelled && !job.Pausing)
                {
                    FailNativeJob(job, "Không ghi được vào file tạm: " + ex.Message);
                }
            }
            finally
            {
                if (fs != null) { try { fs.Dispose(); } catch { } }
                try { lock (watch.Gate) { watch.ActiveRequest = null; watch.Stopped = true; } } catch { }
                try { lock (job.ActiveWatches) { job.ActiveWatches.Remove(watch); } } catch { }
            }
        }

        // Ghi toàn bộ byte tích lũy trong accum xuống FileStream của worker rồi reset độ dài.
        // Ghi tuần tự tại vị trí hiện tại; gọi khi đủ khối 2 MiB, cuối response/range hoặc pause/cancel.
        private static void FlushAccumToFile(FileStream fs, byte[] accum, ref int accumLen)
        {
            if (fs != null && accum != null && accumLen > 0)
            {
                fs.Write(accum, 0, accumLen);
            }
            accumLen = 0;
        }

        // Watchdog anti-straggler cho cả job: mỗi giây tính tốc độ từng worker; nếu một socket
        // đứng im/quá chậm kéo dài trong khi nhóm còn khỏe thì abort đúng request đó để worker
        // mở lại HTTP Range từ offset hiện tại (giới hạn số lần/worker). Pause/cancel không bị can thiệp.
        private static void WatchdogLoop(object state)
        {
            NativeDownloadJob job = (NativeDownloadJob)state;
            long lastGlobalBytes = 0;
            bool hasGlobal = false;
            while (!job.DoneEvent.Wait(1000))
            {
                try
                {
                    if (job.Cancelled || job.Pausing || !string.IsNullOrEmpty(job.FirstError))
                    {
                        hasGlobal = false;
                        continue;
                    }

                    long globalNow = Interlocked.Read(ref job.DownloadedBytes);
                    long globalRate = hasGlobal ? globalNow - lastGlobalBytes : 0;
                    lastGlobalBytes = globalNow;
                    hasGlobal = true;

                    WorkerWatch[] snaps;
                    lock (job.ActiveWatches) { snaps = job.ActiveWatches.ToArray(); }

                    int activeCount = 0;
                    foreach (WorkerWatch w in snaps)
                    {
                        if (w == null || w.Stopped) continue;
                        HttpWebRequest ar;
                        lock (w.Gate) { ar = w.ActiveRequest; }
                        if (ar != null) activeCount++;
                    }

                    long groupAvg = activeCount > 0 ? globalRate / activeCount : 0;
                    bool othersHealthy = activeCount >= 2 && globalRate >= SlowRefreshMinGroupBytesPerSec;

                    foreach (WorkerWatch w in snaps)
                    {
                        HttpWebRequest reqToAbort = null;
                        long ema = 0, idleMs = 0, rStart = 0, rEnd = 0;
                        int refresh = 0;
                        bool doAbort = false;

                        lock (w.Gate)
                        {
                            if (w.Stopped) continue;
                            HttpWebRequest ar = w.ActiveRequest;
                            if (ar == null) { w.SlowTicks = 0; continue; }

                            long now = DateTime.UtcNow.Ticks;
                            long bytes = w.BytesSinceTick;
                            w.BytesSinceTick = 0;
                            double inst = bytes; // timer period ~1000 ms => bytes/s
                            w.EmaBytesPerSec = w.EmaBytesPerSec <= 0 ? inst : w.EmaBytesPerSec * 0.6 + inst * 0.4;
                            ema = (long)w.EmaBytesPerSec;
                            idleMs = (now - w.LastReadTicks) / TimeSpan.TicksPerMillisecond;

                            bool stalled = idleMs >= SlowRefreshStallMs;
                            bool slowAbsolute = w.EmaBytesPerSec < SlowRefreshEmaBytesPerSec;
                            bool slowRelative = groupAvg > 0 && w.EmaBytesPerSec < 0.18 * groupAvg;
                            bool slow = stalled || slowAbsolute || slowRelative;

                            if (slow && othersHealthy)
                            {
                                w.SlowTicks++;
                                bool sustained = stalled || w.SlowTicks >= SlowRefreshSustainTicks;
                                if (sustained && w.RefreshCount < SlowRefreshMaxPerWorker)
                                {
                                    w.SlowTicks = 0;
                                    w.RefreshCount++;
                                    reqToAbort = ar;
                                    doAbort = true;
                                    refresh = w.RefreshCount;
                                    rStart = w.RangeStart;
                                    rEnd = w.RangeEnd;
                                }
                            }
                            else
                            {
                                w.SlowTicks = 0;
                            }
                        }

                        if (doAbort && reqToAbort != null)
                        {
                            try
                            {
                                Console.Error.WriteLine("[SD] slow-refresh range " + rStart + "-" + rEnd
                                    + ": ema=" + (ema / 1024) + " KiB/s idle=" + idleMs + "ms group="
                                    + (globalRate / 1024) + " KiB/s active=" + activeCount
                                    + " refresh#" + refresh + "; reopen Range from current offset");
                            }
                            catch { }
                            try { reqToAbort.Abort(); } catch { }
                        }
                    }
                }
                catch
                {
                    // Watchdog best-effort; lỗi giám sát không được hủy lượt tải.
                }
            }
        }

        private static void RunNativeDownloadJob(NativeDownloadJob job)
        {
            List<Thread> workers = new List<Thread>();
            try
            {
                List<DownloadRange> initialSnapshot;
                lock (job.StateLock)
                {
                    initialSnapshot = new List<DownloadRange>(job.Ranges);
                }

                for (int i = 0; i < initialSnapshot.Count; i++)
                {
                    DownloadRange r = initialSnapshot[i];
                    Thread t = new Thread(() => DownloadWorker(job, r));
                    t.IsBackground = true;
                    workers.Add(t);
                    t.Start();
                }

                Thread watchdogThread = new Thread(() => WatchdogLoop(job));
                watchdogThread.IsBackground = true;
                watchdogThread.Start();

                // Đẩy tiến độ về extension mỗi 250 ms (gói JSON ~100 byte, không tốn CPU/IPC).
                while (true)
                {
                    bool anyAlive = false;
                    for (int i = 0; i < workers.Count; i++)
                    {
                        if (workers[i].IsAlive) { anyAlive = true; break; }
                    }
                    if (!anyAlive) break;

                    if (!job.Cancelled && !job.Pausing && CurrentOutput != null)
                    {
                        long cur = Interlocked.Read(ref job.DownloadedBytes);
                        if (cur > job.TotalBytes) cur = job.TotalBytes;
                        try
                        {
                            WriteMessage(CurrentOutput, new Dictionary<string, object> {
                                { "event", "downloadProgress" },
                                { "downloadId", job.DownloadId },
                                { "downloadedBytes", cur },
                                { "totalBytes", job.TotalBytes }
                            });
                        }
                        catch { }
                    }
                    Thread.Sleep(250);
                }

                for (int i = 0; i < workers.Count; i++)
                {
                    try { workers[i].Join(); } catch { }
                }

                if (job.Pausing)
                {
                    lock (Sync) ActiveDownloads.Remove(job.DownloadId);
                    job.DoneEvent.Set();
                    return;
                }

                if (job.Cancelled || !string.IsNullOrEmpty(job.FirstError))
                {
                    DeleteFileBestEffort(job.TempPath);
                    DeleteFileBestEffort(job.MetaPath);
                    lock (Sync) ActiveDownloads.Remove(job.DownloadId);
                    job.DoneEvent.Set();
                    if (!job.Cancelled && CurrentOutput != null)
                    {
                        try
                        {
                            WriteMessage(CurrentOutput, new Dictionary<string, object> {
                                { "event", "downloadError" },
                                { "downloadId", job.DownloadId },
                                { "error", job.FirstError ?? "Tải thất bại." }
                            });
                        }
                        catch { }
                    }
                    return;
                }

                // Kiểm tra tất cả các đoạn đã tải đủ 100% và dung lượng file khớp.
                bool allRangesDone = true;
                lock (job.StateLock)
                {
                    foreach (DownloadRange r in job.Ranges)
                    {
                        if (r.Current <= r.End) { allRangesDone = false; break; }
                    }
                }
                long finalLength = new FileInfo(job.TempPath).Length;
                if (!allRangesDone || finalLength != job.TotalBytes)
                {
                    DeleteFileBestEffort(job.TempPath);
                    DeleteFileBestEffort(job.MetaPath);
                    lock (Sync) ActiveDownloads.Remove(job.DownloadId);
                    job.DoneEvent.Set();
                    if (CurrentOutput != null)
                    {
                        try
                        {
                            WriteMessage(CurrentOutput, new Dictionary<string, object> {
                                { "event", "downloadError" },
                                { "downloadId", job.DownloadId },
                                { "error", "Tệp tải về chưa đầy đủ dữ liệu (" + Interlocked.Read(ref job.DownloadedBytes) + "/" + job.TotalBytes + " byte)." }
                            });
                        }
                        catch { }
                    }
                    return;
                }

                string finalPath = MakeUniquePath(job.DestDir, job.FileName);
                string finalName = Path.GetFileName(finalPath);
                File.Move(job.TempPath, finalPath);
                DeleteFileBestEffort(job.MetaPath);
                bool motwApplied = job.ApplyMotw && ApplyMarkOfTheWeb(finalPath);

                lock (Sync) ActiveDownloads.Remove(job.DownloadId);
                job.DoneEvent.Set();

                if (CurrentOutput != null)
                {
                    try
                    {
                        WriteMessage(CurrentOutput, new Dictionary<string, object> {
                            { "event", "downloadComplete" },
                            { "downloadId", job.DownloadId },
                            { "path", finalPath },
                            { "filename", finalName },
                            { "bytes", finalLength },
                            { "motwApplied", motwApplied }
                        });
                    }
                    catch { }
                }
            }
            catch (Exception ex)
            {
                if (!job.Pausing)
                {
                    DeleteFileBestEffort(job.TempPath);
                    DeleteFileBestEffort(job.MetaPath);
                }
                lock (Sync) ActiveDownloads.Remove(job.DownloadId);
                job.DoneEvent.Set();
                if (!job.Cancelled && !job.Pausing && CurrentOutput != null)
                {
                    try
                    {
                        WriteMessage(CurrentOutput, new Dictionary<string, object> {
                            { "event", "downloadError" },
                            { "downloadId", job.DownloadId },
                            { "error", ex.Message }
                        });
                    }
                    catch { }
                }
            }
        }
    }
}
