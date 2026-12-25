# Build SegmentedDownloaderHost.exe using Windows' built-in .NET Framework compiler.
# No download, no package restore, no runtime install needed (Windows 10/11 has .NET Framework 4.8).
param(
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  throw "Không tìm thấy csc.exe của .NET Framework tại $csc. Hãy cài .NET Framework 4.8 hoặc dùng máy Windows 10/11."
}
$src = Join-Path $root 'Program.cs'
$out = Join-Path $root 'SegmentedDownloaderHost.exe'
& $csc /nologo /target:exe /platform:anycpu /optimize+ /out:$out /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll $src
if ($LASTEXITCODE -ne 0) { throw "Biên dịch native host thất bại (csc exit $LASTEXITCODE)." }
# Đảm bảo file .exe có Medium Integrity Level (tránh bị Windows hạ xuống Low Integrity nếu build trong thư mục sandbox).
try { & icacls $out /setintegritylevel Medium 2>$null | Out-Null } catch {}
$info = Get-Item -LiteralPath $out
Write-Host "Đã build: $($info.FullName) ($($info.Length) byte)"
