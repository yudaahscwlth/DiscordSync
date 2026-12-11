# Automated Chrome Native Messaging protocol verification test for VireoOverlay.exe (Spec §6.3)
# Usage (Windows PowerShell 5.1+ / PowerShell 7+):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\test-protocol.ps1

$ErrorActionPreference = "Stop"

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exePath = Join-Path $dir "VireoOverlay.exe"
$chromeOrigin = "chrome-extension://belddichcmkhhghkoigahpplggeceibh/"
$readyLimitMs = 100

if (-not (Test-Path $exePath)) {
  Write-Error "VireoOverlay.exe not found at $exePath. Run build.ps1 first."
  exit 1
}

function Send-NativeMessage {
  param(
    [Parameter(Mandatory = $true)][System.IO.Stream]$Stream,
    [Parameter(Mandatory = $true)][string]$Json
  )
  $payload = [System.Text.Encoding]::UTF8.GetBytes($Json)
  $lenBytes = [System.BitConverter]::GetBytes([int]$payload.Length)
  if (-not [System.BitConverter]::IsLittleEndian) {
    [Array]::Reverse($lenBytes)
  }
  $Stream.Write($lenBytes, 0, 4)
  $Stream.Write($payload, 0, $payload.Length)
  $Stream.Flush()
}

function Read-ExactBytes {
  param(
    [Parameter(Mandatory = $true)][System.IO.Stream]$Stream,
    [Parameter(Mandatory = $true)][int]$Count,
    [Parameter(Mandatory = $true)][int]$TimeoutMs
  )
  $buffer = New-Object byte[] $Count
  $offset = 0
  $sw = [System.Diagnostics.Stopwatch]::StartNew()

  while ($offset -lt $Count) {
    $remaining = $TimeoutMs - [int]$sw.ElapsedMilliseconds
    if ($remaining -le 0) {
      throw "Timed out after ${TimeoutMs} ms while reading $Count bytes (got $offset)."
    }
    $task = $Stream.ReadAsync($buffer, $offset, $Count - $offset)
    if (-not $task.Wait($remaining)) {
      throw "Timed out after ${TimeoutMs} ms while reading $Count bytes (got $offset)."
    }
    $n = $task.Result
    if ($n -le 0) {
      throw "Unexpected EOF on stdout after reading $offset of $Count bytes."
    }
    $offset += $n
  }

  return $buffer
}

function Read-NativeMessage {
  param(
    [Parameter(Mandatory = $true)][System.IO.Stream]$Stream,
    [int]$TimeoutMs = 2000
  )
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $lenBuf = Read-ExactBytes -Stream $Stream -Count 4 -TimeoutMs $TimeoutMs
  if (-not [System.BitConverter]::IsLittleEndian) {
    [Array]::Reverse($lenBuf)
  }
  $len = [System.BitConverter]::ToInt32($lenBuf, 0)
  if ($len -le 0 -or $len -gt 1048576) {
    throw "Invalid native messaging frame length received: $len"
  }
  $remaining = [Math]::Max(50, $TimeoutMs - [int]$sw.ElapsedMilliseconds)
  $payloadBuf = Read-ExactBytes -Stream $Stream -Count $len -TimeoutMs $remaining
  $raw = [System.Text.Encoding]::UTF8.GetString($payloadBuf)
  $parsed = $raw | ConvertFrom-Json
  return [PSCustomObject]@{
    Raw       = $raw
    Json      = $parsed
    ElapsedMs = $sw.ElapsedMilliseconds
  }
}

function Start-OverlayHost {
  param([string]$Exe, [string]$Origin)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = $Origin
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if (-not $proc.Start()) {
    throw "Failed to start $Exe"
  }
  return [PSCustomObject]@{
    Process   = $proc
    Stopwatch = $sw
  }
}

function Assert-Condition {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) {
    throw "ASSERTION FAILED: $Message"
  }
}

$passed = $true

# ---------------------------------------------------------------------------
# Test 1: Ready handshake (< 100 ms), lyric frames, graceful close & exit 0
# ---------------------------------------------------------------------------
Write-Host "[Test 1] Launching VireoOverlay.exe in Native Messaging mode..." -ForegroundColor Cyan
$host1 = $null
try {
  $host1 = Start-OverlayHost -Exe $exePath -Origin $chromeOrigin
  $proc1 = $host1.Process
  $sw1 = $host1.Stopwatch

  $readyMsg = Read-NativeMessage -Stream $proc1.StandardOutput.BaseStream -TimeoutMs 2000
  $readyMs = $sw1.ElapsedMilliseconds
  Write-Host "  Received: $($readyMsg.Raw) in ${readyMs} ms"
  Assert-Condition ($readyMsg.Json.type -eq "ready") "Expected type='ready', got '$($readyMsg.Raw)'"
  Assert-Condition ($readyMs -le $readyLimitMs) "Ready latency ${readyMs} ms exceeded ${readyLimitMs} ms limit"

  $frames = @(
    @{
      Name = "normal"
      Json = '{"type":"lyric","prev":"But her boyfriend''s like her dad, just like a dad","active":"And all those flames that burned before him","trans":"","next":"Now he''s gotta firefight, got cool the bad","paused":false,"muted":false}'
    },
    @{
      Name = "bilingual with trans"
      Json = '{"type":"lyric","prev":"\u3088\u308b\u306b\u304b\u3051\u308b","active":"\u3055\u308f\u304c\u3057\u3044\u3072\u3073\u306b \u266a","trans":"Into the noisy days, racing through the night","next":"\u307e\u3076\u3057\u3044\u3042\u3057\u305f\u3078","paused":false,"muted":false}'
    },
    @{
      Name = "paused:true"
      Json = '{"type":"lyric","prev":"Previous line","active":"Paused active lyric line","trans":"Paused translation line","next":"Next line","paused":true,"muted":false}'
    },
    @{
      Name = "muted:true"
      Json = '{"type":"lyric","prev":"","active":"Preparing lyrics...","trans":"","next":"","paused":false,"muted":true}'
    }
  )

  foreach ($f in $frames) {
    Write-Host "  Sending lyric frame ($($f.Name))..."
    Send-NativeMessage -Stream $proc1.StandardInput.BaseStream -Json $f.Json
    Start-Sleep -Milliseconds 120
    Assert-Condition (-not $proc1.HasExited) "Process exited unexpectedly after '$($f.Name)' frame (exit code: $($proc1.ExitCode))"
  }

  Write-Host "  Sending close frame..."
  Send-NativeMessage -Stream $proc1.StandardInput.BaseStream -Json '{"type":"close"}'

  $closedMsg = Read-NativeMessage -Stream $proc1.StandardOutput.BaseStream -TimeoutMs 2000
  Write-Host "  Received: $($closedMsg.Raw)"
  Assert-Condition ($closedMsg.Json.type -eq "closed") "Expected type='closed', got '$($closedMsg.Raw)'"

  $exited = $proc1.WaitForExit(3000)
  Assert-Condition $exited "Process did not exit within 3000 ms after close command"
  Assert-Condition ($proc1.ExitCode -eq 0) "Expected exit code 0, got $($proc1.ExitCode)"

  Write-Host "[Test 1] PASSED" -ForegroundColor Green
} catch {
  $passed = $false
  Write-Host "[Test 1] FAILED: $($_.Exception.Message)" -ForegroundColor Red
} finally {
  if ($null -ne $host1 -and $null -ne $host1.Process) {
    if (-not $host1.Process.HasExited) {
      try { $host1.Process.Kill() } catch {}
    }
    $host1.Process.Dispose()
  }
}

# ---------------------------------------------------------------------------
# Test 2: Abrupt stdin close -> clean exit, zero zombie process
# ---------------------------------------------------------------------------
Write-Host "[Test 2] Testing abrupt stdin EOF (no zombie process)..." -ForegroundColor Cyan
$host2 = $null
try {
  $host2 = Start-OverlayHost -Exe $exePath -Origin $chromeOrigin
  $proc2 = $host2.Process
  $sw2 = $host2.Stopwatch
  $pid2 = $proc2.Id

  $readyMsg2 = Read-NativeMessage -Stream $proc2.StandardOutput.BaseStream -TimeoutMs 2000
  $readyMs2 = $sw2.ElapsedMilliseconds
  Write-Host "  Received: $($readyMsg2.Raw) in ${readyMs2} ms"
  Assert-Condition ($readyMsg2.Json.type -eq "ready") "Expected type='ready', got '$($readyMsg2.Raw)'"
  Assert-Condition ($readyMs2 -le $readyLimitMs) "Ready latency ${readyMs2} ms exceeded ${readyLimitMs} ms limit"

  Write-Host "  Closing stdin abruptly..."
  $proc2.StandardInput.Close()

  $exited2 = $proc2.WaitForExit(3000)
  Assert-Condition $exited2 "Process remained running (zombie) after abrupt stdin close"
  Assert-Condition ($proc2.ExitCode -eq 0) "Expected exit code 0 after abrupt stdin close, got $($proc2.ExitCode)"

  Start-Sleep -Milliseconds 100
  $zombie = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
  Assert-Condition ($null -eq $zombie) "PID $pid2 is still alive after exit"

  Write-Host "[Test 2] PASSED" -ForegroundColor Green
} catch {
  $passed = $false
  Write-Host "[Test 2] FAILED: $($_.Exception.Message)" -ForegroundColor Red
} finally {
  if ($null -ne $host2 -and $null -ne $host2.Process) {
    if (-not $host2.Process.HasExited) {
      try { $host2.Process.Kill() } catch {}
    }
    $host2.Process.Dispose()
  }
}

if (-not $passed) {
  Write-Host "Protocol tests FAILED." -ForegroundColor Red
  exit 1
}

Write-Host "All Native Messaging protocol tests PASSED!" -ForegroundColor Green
exit 0
