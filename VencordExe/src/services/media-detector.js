const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

/**
 * MediaDetector — Detects currently playing media on Windows.
 * 
 * Strategy:
 * Runs a persistent PowerShell background process that monitors
 * Windows SMTC (System Media Transport Controls) and Window Titles.
 * It writes JSON updates to stdout which are parsed in real-time.
 */
class MediaDetector extends EventEmitter {
  constructor() {
    super();
    this._currentTrack = null;
    this._isRunning = false;
    this._detectionMethod = 'none';
    this._scriptsDir = path.join(os.tmpdir(), 'lyric-sync-scripts');
    this._monitorScriptPath = path.join(this._scriptsDir, 'monitor-media.ps1');
    this._scriptsReady = false;
    this._process = null;
  }

  get currentTrack() {
    return this._currentTrack;
  }

  /**
   * Start polling/monitoring for media changes
   */
  async start() {
    if (this._isRunning) return;
    this._isRunning = true;

    // Write PS scripts to disk (once)
    this._prepareScripts();

    console.log('[MediaDetector] Starting detection...');
    this.emit('detection-status', { available: true, method: 'auto' });
    this._startMonitoring();
  }

  /**
   * Stop polling/monitoring
   */
  stop() {
    this._isRunning = false;
    if (this._process) {
      try {
        this._process.kill();
      } catch (err) {
        console.error('[MediaDetector] Failed to kill process:', err.message);
      }
      this._process = null;
    }
  }

  /**
   * Manually set the current track (from UI input)
   */
  setManualTrack(title, artist) {
    const track = {
      title: title || 'Unknown',
      artist: artist || 'Unknown',
      album: '',
      source: 'manual'
    };
    this._updateTrack(track);
  }

  /**
   * Write PowerShell script to temp directory.
   */
  _prepareScripts() {
    if (this._scriptsReady) return;

    try {
      if (!fs.existsSync(this._scriptsDir)) {
        fs.mkdirSync(this._scriptsDir, { recursive: true });
      }

      const scriptContent = `# Load Windows Runtime for SMTC
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSession, Windows.Media.Control, ContentType = WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackInfo, Windows.Media.Control, ContentType = WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionTimelineProperties, Windows.Media.Control, ContentType = WindowsRuntime]
} catch {}

# Compile C# EnumWindows helper once
$code = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;

public class WindowHelper {
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    public static List<string> GetOpenWindows() {
        var windows = new List<string>();
        EnumWindows((hWnd, lParam) => {
            if (IsWindowVisible(hWnd)) {
                int length = GetWindowTextLength(hWnd);
                if (length > 0) {
                    var builder = new StringBuilder(length + 1);
                    if (GetWindowText(hWnd, builder, builder.Capacity) > 0) {
                        windows.Add(builder.ToString());
                    }
                }
            }
            return true;
        }, IntPtr.Zero);
        return windows;
    }
}
"@
try {
    Add-Type -TypeDefinition $code
} catch {}

# Helper function to get SMTC media properties with real-time timeline position extrapolation
function Get-SmtcMedia {
    try {
        $asyncOp = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
        $awaiterMethod = $null
        foreach($method in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
            if ($method.Name -eq 'AsTask' -and $method.GetParameters().Count -eq 1) {
                foreach($param in $method.GetParameters()) {
                    if ($param.ParameterType.Name -eq 'IAsyncOperation\`1') {
                        $awaiterMethod = $method
                        break
                    }
                }
            }
        }
        if (-not $awaiterMethod) { return $null }

        $closedMethod = $awaiterMethod.MakeGenericMethod([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
        $task = $closedMethod.Invoke($null, @($asyncOp))
        $task.Wait()
        $sessionManager = $task.Result
        
        $session = $sessionManager.GetCurrentSession()
        if (-not $session) { return $null }

        $mediaPropsOp = $session.TryGetMediaPropertiesAsync()
        $closedMethod2 = $awaiterMethod.MakeGenericMethod([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        $task2 = $closedMethod2.Invoke($null, @($mediaPropsOp))
        $task2.Wait()
        $mediaProps = $task2.Result
        
        $info = $session.GetPlaybackInfo()
        $status = $info.PlaybackStatus.ToString()
        
        if ($status -eq 'Playing' -and $mediaProps.Title) {
            $extrapolatedPositionMs = $null
            try {
                $timeline = $session.GetTimelineProperties()
                if ($timeline) {
                    $position = $timeline.Position
                    $elapsedSinceUpdate = [DateTime]::UtcNow - $timeline.LastUpdatedTime.UtcDateTime
                    $extrapolatedPositionMs = $position.TotalMilliseconds
                    if ($elapsedSinceUpdate.TotalMilliseconds -gt 0) {
                        $extrapolatedPositionMs += $elapsedSinceUpdate.TotalMilliseconds
                    }
                }
            } catch {}

            $result = @{
                title = $mediaProps.Title
                artist = $mediaProps.Artist
                album = $mediaProps.AlbumTitle
                status = $status
                source = 'smtc'
            }
            if ($extrapolatedPositionMs -ne $null) {
                $result.positionMs = $extrapolatedPositionMs
            }
            return $result
        }
    } catch {}
    return $null
}

# Helper function to parse YouTube Music title
function Parse-YTMusicTitle ($title) {
    if ($title -like '*YouTube Music*') {
        $cleaned = $title -replace '\\s*-\\s*(Brave|Google Chrome|Microsoft Edge|Mozilla Firefox|Opera)\\s*$', ''
        $cleaned = $cleaned -replace '\\s*-\\s*YouTube Music\\s*$', ''
        $cleaned = $cleaned.Trim()

        if ($cleaned -and $cleaned -ne 'YouTube Music') {
            $dashIndex = $cleaned.LastIndexOf(' - ')
            if ($dashIndex -gt 0) {
                return @{
                    title = $cleaned.Substring(0, $dashIndex).Trim()
                    artist = $cleaned.Substring($dashIndex + 3).Trim()
                    album = ''
                    status = 'Playing'
                    source = 'window-title'
                }
            } else {
                return @{
                    title = $cleaned
                    artist = 'Unknown'
                    album = ''
                    status = 'Playing'
                    source = 'window-title'
                }
            }
        }
    }
    return $null
}

# Helper function to parse Spotify title
function Parse-SpotifyTitle ($title) {
    if ($title -like '*Spotify*') {
        if ($title -match '^Spotify\\s*(Free|Premium|–|—)?$') { return $null }
        $cleaned = $title -replace '\\s*-\\s*(Brave|Google Chrome|Microsoft Edge|Mozilla Firefox|Opera)\\s*$', ''
        $cleaned = $cleaned -replace '\\s*-\\s*Spotify\\s*$', ''
        $cleaned = $cleaned.Trim()

        if ($cleaned -and $cleaned -ne 'Spotify') {
            $dashIndex = $cleaned.IndexOf(' - ')
            if ($dashIndex -gt 0) {
                return @{
                    title = $cleaned.Substring(0, $dashIndex).Trim()
                    artist = $cleaned.Substring($dashIndex + 3).Trim()
                    album = ''
                    status = 'Playing'
                    source = 'window-title'
                }
            }
        }
    }
    return $null
}

# Loop and write progress to stdout
$lastTrackJson = ""
while ($true) {
    $track = Get-SmtcMedia
    
    if (-not $track) {
        # Fallback to window title
        try {
            $windows = [WindowHelper]::GetOpenWindows()
            foreach ($win in $windows) {
                $track = Parse-YTMusicTitle $win
                if ($track) { break }
                $track = Parse-SpotifyTitle $win
                if ($track) { break }
            }
        } catch {}
    }

    if ($track) {
        $trackJson = $track | ConvertTo-Json -Compress
    } else {
        $trackJson = '{"status":"paused"}'
    }

    # Output every tick if using SMTC to get real-time position updates,
    # or output only on track change if paused/window-title (where position is not used)
    if ($trackJson -ne $lastTrackJson -or ($track -and $track.source -eq 'smtc')) {
        Write-Output $trackJson
        $lastTrackJson = $trackJson
    }

    Start-Sleep -Milliseconds 500
}
`;

      fs.writeFileSync(this._monitorScriptPath, scriptContent, 'utf8');
      this._scriptsReady = true;
      console.log('[MediaDetector] Monitor script prepared at:', this._monitorScriptPath);

    } catch (err) {
      console.error('[MediaDetector] Failed to prepare scripts:', err.message);
    }
  }

  /**
   * Spawn PowerShell monitor process
   */
  _startMonitoring() {
    if (this._process) return;

    try {
      this._process = spawn('powershell', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        this._monitorScriptPath
      ], {
        windowsHide: true
      });

      let buffer = '';

      this._process.stdout.on('data', (data) => {
        buffer += data.toString();
        let boundary = buffer.indexOf('\n');
        while (boundary !== -1) {
          const line = buffer.substring(0, boundary).trim();
          buffer = buffer.substring(boundary + 1);
          boundary = buffer.indexOf('\n');

          if (!line) continue;

          try {
            const track = JSON.parse(line);
            if (track.status === 'Playing' && track.title) {
              const updatedTrack = {
                title: track.title,
                artist: track.artist || 'Unknown',
                album: track.album || '',
                source: track.source
              };
              if (track.positionMs !== undefined && track.positionMs !== null) {
                updatedTrack.positionMs = track.positionMs;
              }
              
              if (this._detectionMethod !== track.source) {
                this._detectionMethod = track.source;
                this.emit('detection-status', { available: true, method: track.source });
                console.log(`[MediaDetector] Using detection: ${track.source}`);
              }
              
              this._updateTrack(updatedTrack);
            } else {
              // Paused/none
              this._updateTrack(null);
            }
          } catch (err) {
            console.error('[MediaDetector] Error parsing stdout line:', err.message, 'Line:', line);
          }
        }
      });

      this._process.stderr.on('data', (data) => {
        console.error('[MediaDetector] PS Error:', data.toString());
      });

      this._process.on('close', (code) => {
        console.log(`[MediaDetector] PS process closed with code ${code}`);
        this._process = null;
        if (this._isRunning) {
          // Restart after 5 seconds
          setTimeout(() => this._startMonitoring(), 5000);
        }
      });

    } catch (err) {
      console.error('[MediaDetector] Failed to start monitoring process:', err.message);
    }
  }

  /**
   * Update current track
   */
  _updateTrack(track) {
    const prev = this._currentTrack;
    const trackChanged = (!prev && track) ||
                        (prev && !track) ||
                        (prev && track && (prev.title !== track.title || prev.artist !== track.artist));

    if (trackChanged) {
      this._currentTrack = track;
      this.emit('trackChanged', track);
      if (track) {
        console.log(`[MediaDetector] Track changed: ${track.artist} - ${track.title} (via ${track.source})`);
      } else {
        console.log(`[MediaDetector] Track cleared/paused`);
      }
    } else if (prev && track) {
      // Same track, but position/status updated
      this._currentTrack = track;
      this.emit('trackUpdated', track);
    }
  }
}

module.exports = MediaDetector;
