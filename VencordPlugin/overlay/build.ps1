$ErrorActionPreference = "Stop"

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rustDir = Join-Path $dir "native-rust"
$manifestPath = Join-Path $rustDir "Cargo.toml"
$builtExe = Join-Path $rustDir "target\release\VireoOverlay.exe"
$outExe = Join-Path $dir "VireoOverlay.exe"
$backupExe = Join-Path $dir "VireoOverlay-wpf-backup.exe"

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "Rust toolchain ('cargo') was not found in PATH. Install Rust from https://rustup.rs and try again."
}

if (-not (Test-Path $manifestPath)) {
  throw "Cargo manifest not found at $manifestPath"
}

# Close any running VireoOverlay.exe so the output binary is unlocked
Get-Process -Name "VireoOverlay" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 150

Write-Host "Building VireoOverlay.exe (Rust release)..." -ForegroundColor Cyan
& cargo build --release --manifest-path $manifestPath
if ($LASTEXITCODE -ne 0) {
  throw "Cargo build failed with exit code $LASTEXITCODE"
}

if (-not (Test-Path $builtExe)) {
  throw "Expected release binary not found at $builtExe"
}

# Preserve a one-time backup of the original WPF binary before overwriting
if ((Test-Path $outExe) -and (-not (Test-Path $backupExe))) {
  Write-Host "Backing up existing VireoOverlay.exe -> VireoOverlay-wpf-backup.exe..." -ForegroundColor Yellow
  Copy-Item -Path $outExe -Destination $backupExe -Force
}

Copy-Item -Path $builtExe -Destination $outExe -Force

$sizeKb = [Math]::Round((Get-Item $outExe).Length / 1024, 1)
Write-Host "Done! Built $outExe ($sizeKb KB)" -ForegroundColor Green
exit 0
