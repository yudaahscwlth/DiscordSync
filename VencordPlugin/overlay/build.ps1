$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$fw = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319"
$csc = Join-Path $fw "csc.exe"
$wpf = Join-Path $fw "WPF"
$outExe = Join-Path $dir "VireoOverlay.exe"
$srcCs = Join-Path $dir "VireoOverlay.cs"

# Close any running VireoOverlay.exe so the output file is unlocked
Get-Process -Name "VireoOverlay" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 150

Write-Host "Compiling VireoOverlay.exe..." -ForegroundColor Cyan
& $csc /nologo /target:winexe /optimize+ `
  "/out:$outExe" `
  "/r:$wpf\PresentationCore.dll" `
  "/r:$wpf\PresentationFramework.dll" `
  "/r:$wpf\WindowsBase.dll" `
  "/r:$fw\System.Xaml.dll" `
  "/r:$fw\System.Web.Extensions.dll" `
  $srcCs

if ($LASTEXITCODE -ne 0) {
  throw "Compilation failed with exit code $LASTEXITCODE"
}

$sizeKb = [Math]::Round((Get-Item $outExe).Length / 1024, 1)
Write-Host "Done! Built $outExe ($sizeKb KB)" -ForegroundColor Green
