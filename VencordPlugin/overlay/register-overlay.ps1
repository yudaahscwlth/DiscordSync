param(
  [string]$ExtensionId = ""
)

$ErrorActionPreference = "Stop"
$overlayDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$extDir = (Split-Path -Parent $overlayDir).ToLowerInvariant().TrimEnd('\')
$exePath = Join-Path $overlayDir "VireoOverlay.exe"
$hostName = "com.vireo.lyrics_overlay"
$manifestPath = Join-Path $overlayDir "$hostName.json"

if (-not (Test-Path $exePath)) {
  Write-Host "VireoOverlay.exe belum ada, meng-compile otomatis..." -ForegroundColor Yellow
  & (Join-Path $overlayDir "build.ps1")
}

# Auto-detect unpacked Vireo extension ID across Brave / Chrome / Edge profiles
$foundIds = New-Object System.Collections.Generic.HashSet[string]

if ($ExtensionId -and $ExtensionId.Trim().Length -eq 32) {
  [void]$foundIds.Add($ExtensionId.Trim().ToLowerInvariant())
} else {
  $browserRoots = @(
    (Join-Path $env:LOCALAPPDATA "BraveSoftware\Brave-Browser\User Data"),
    (Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\User Data")
  )

  foreach ($root in $browserRoots) {
    if (-not (Test-Path $root)) { continue }
    $prefFiles = Get-ChildItem -Path $root -Recurse -Depth 2 -Include "Preferences","Secure Preferences" -ErrorAction SilentlyContinue
    foreach ($pf in $prefFiles) {
      try {
        $json = Get-Content -Path $pf.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
        $settings = $json.extensions.settings
        if (-not $settings) { continue }
        foreach ($prop in $settings.PSObject.Properties) {
          $id = $prop.Name
          $val = $prop.Value
          $p = if ($val.path) { ($val.path.ToString()).ToLowerInvariant().TrimEnd('\') } else { "" }
          $name = if ($val.manifest -and $val.manifest.name) { $val.manifest.name.ToString() } else { "" }
          if ($p -eq $extDir -or ($name -eq "Vireo" -and $p -like "*vencordplugin*")) {
            [void]$foundIds.Add($id)
          }
        }
      } catch { }
    }
  }
}

if ($foundIds.Count -eq 0) {
  Write-Host ""
  Write-Host "ID ekstensi Vireo belum terdeteksi otomatis." -ForegroundColor Yellow
  Write-Host "Buka brave://extensions atau chrome://extensions -> aktifkan Developer Mode -> salin ID ekstensi Vireo (32 huruf)." -ForegroundColor Gray
  $manual = Read-Host "Tempel Extension ID di sini"
  if (-not $manual -or $manual.Trim().Length -lt 16) {
    Write-Host "Extension ID tidak valid. Dibatalkan." -ForegroundColor Red
    exit 1
  }
  [void]$foundIds.Add($manual.Trim().ToLowerInvariant())
}

$origins = @()
foreach ($id in $foundIds) {
  $origins += "chrome-extension://$id/"
}

$manifestObj = [ordered]@{
  name = $hostName
  description = "Vireo Native Windows 11 Acrylic Lyrics Overlay"
  path = $exePath
  type = "stdio"
  allowed_origins = $origins
}

$jsonOut = $manifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $jsonOut, (New-Object System.Text.UTF8Encoding($false)))

$regKeys = @(
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
)

foreach ($rk in $regKeys) {
  New-Item -Path $rk -Force | Out-Null
  Set-ItemProperty -Path $rk -Name "(Default)" -Value $manifestPath
}

Write-Host ""
Write-Host "Berhasil mendaftarkan Vireo Native Overlay!" -ForegroundColor Green
Write-Host "  Overlay EXE : $exePath"
Write-Host "  Manifest    : $manifestPath"
Write-Host "  Extension ID: $($foundIds -join ', ')"
Write-Host ""
Write-Host "Sekarang reload ekstensi Vireo di chrome://extensions (atau brave://extensions) lalu klik tombol Pin!" -ForegroundColor Cyan
