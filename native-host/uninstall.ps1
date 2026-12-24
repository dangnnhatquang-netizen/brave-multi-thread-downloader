# Remove the native messaging host registration for Brave (per-user only).
# Leaves the project files intact; the extension then falls back to Downloads.
$ErrorActionPreference = 'Stop'
$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.segmenteddownloader.host',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.segmenteddownloader.host'
)
foreach ($regPath in $regPaths) {
  if (Test-Path -LiteralPath $regPath) {
    Remove-Item -Path $regPath -Recurse -Force
    Write-Host "Đã xóa registry: $regPath"
  } else {
    Write-Host "Không có registry để xóa: $regPath"
  }
}
$manifestPath = Join-Path $env:LOCALAPPDATA 'SegmentedDownloader\com.segmenteddownloader.host.json'
if (Test-Path -LiteralPath $manifestPath) {
  Remove-Item -LiteralPath $manifestPath -Force
  Write-Host "Đã xóa manifest: $manifestPath"
}
Write-Host 'Đã gỡ native host. Extension vẫn tải được nhưng chỉ lưu vào thư mục Downloads.'
