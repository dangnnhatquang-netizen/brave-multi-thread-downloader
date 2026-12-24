# Install the local native messaging host for Brave.
# Writes one per-user registry value (HKCU) pointing to a manifest for THIS
# extension ID only. No admin rights, no network, no service, no autostart.
param(
  [string]$ExtensionId = '',
  [switch]$NoBuild
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$project = Split-Path -Parent $root
$exe = Join-Path $root 'SegmentedDownloaderHost.exe'

if (-not $NoBuild -or -not (Test-Path -LiteralPath $exe)) {
  & (Join-Path $root 'build.ps1')
}

if (-not $ExtensionId) {
  $manifestPath = Join-Path $project 'extension\manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "Không tìm thấy $manifestPath. Hãy truyền -ExtensionId hoặc chạy từ cây dự án."
  }
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $manifest.key) {
    throw 'extension/manifest.json chưa có trường "key"; không thể suy ra extension ID. Hãy truyền -ExtensionId.'
  }
  $keyBytes = [Convert]::FromBase64String([string]$manifest.key)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($keyBytes) } finally { $sha.Dispose() }
  $hex = ($hash[0..15] | ForEach-Object { $_.ToString('x2') }) -join ''
  $ExtensionId = -join ($hex.ToCharArray() | ForEach-Object { [char](97 + [Convert]::ToInt32([string]$_, 16)) })
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw "Extension ID không hợp lệ: '$ExtensionId'. Phải là 32 ký tự a-p."
}

$manifestDir = Join-Path $env:LOCALAPPDATA 'SegmentedDownloader'
New-Item -ItemType Directory -Force -Path $manifestDir | Out-Null
$hostManifestPath = Join-Path $manifestDir 'com.segmenteddownloader.host.json'
$hostManifest = [ordered]@{
  name = 'com.segmenteddownloader.host'
  description = 'Segmented Downloader local file writer (no network)'
  path = $exe
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$json = $hostManifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($hostManifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))

# Brave on Windows reads the Chrome/Chromium registry location for native
# messaging hosts (BraveSoftware key is not sufficient on current builds).
# Write both per-user keys so Brave and Chromium-based browsers find the host.
$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.segmenteddownloader.host',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.segmenteddownloader.host'
)
foreach ($regPath in $regPaths) {
  New-Item -Path $regPath -Force | Out-Null
  Set-ItemProperty -Path $regPath -Name '(default)' -Value $hostManifestPath
}

Write-Host 'Native host đã cài cho Brave:'
Write-Host "  Extension ID : $ExtensionId"
Write-Host "  Host exe     : $exe"
Write-Host "  Host manifest: $hostManifestPath"
Write-Host "  Registry     : $($regPaths -join ' ; ')"
Write-Host 'Bước tiếp theo: reload extension trong brave://extensions rồi reload tab manager.'
Write-Host 'Gỡ cài đặt: native-host\uninstall.ps1'
