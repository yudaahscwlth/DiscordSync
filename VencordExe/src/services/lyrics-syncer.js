const { EventEmitter } = require('events');

/**
 * LyricsSyncer — Parses LRC format lyrics and syncs them in real-time.
 * 
 * LRC Format example:
 * [00:12.34] First line of lyrics
 * [00:18.56] Second line of lyrics
 * 
 * For songs without synced lyrics, rotates through plain lyrics
 * at a configurable interval.
 */
class LyricsSyncer extends EventEmitter {
  constructor() {
    super();
    this._lines = [];        // Parsed lyric lines: [{time: ms, text: string}]
    this._plainLines = [];   // Plain lyrics lines
    this._currentIndex = -1;
    this._timer = null;
    this._startTime = 0;
    this._isRunning = false;
    this._isSynced = false;
    this._plainRotateInterval = 8000; // 8 seconds per line for plain lyrics
    this._plainIndex = 0;
  }

  /**
   * Load synced lyrics (LRC format)
   * @param {string} lrcText - LRC formatted text
   */
  loadSyncedLyrics(lrcText) {
    this.stop();
    this._lines = this._parseLRC(lrcText);
    this._isSynced = true;
    this._currentIndex = -1;
    console.log(`[LyricsSyncer] Loaded ${this._lines.length} synced lines`);
  }

  /**
   * Load plain (unsynced) lyrics
   * @param {string} plainText - Plain lyrics text
   */
  loadPlainLyrics(plainText) {
    this.stop();
    this._plainLines = plainText
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0);
    this._isSynced = false;
    this._plainIndex = 0;
    console.log(`[LyricsSyncer] Loaded ${this._plainLines.length} plain lines`);
  }

  /**
   * Get all parsed lines (for UI display)
   */
  getAllLines() {
    if (this._isSynced) {
      return this._lines.map(l => l.text);
    }
    return this._plainLines;
  }

  /**
   * Get current line index
   */
  getCurrentIndex() {
    if (this._isSynced) {
      return this._currentIndex;
    }
    return this._plainIndex;
  }

  /**
   * Start syncing lyrics from a given playback position
   * @param {number} startPositionMs - Starting position in milliseconds (default 0)
   */
  start(startPositionMs = 0) {
    this.stop();
    this._isRunning = true;

    if (this._isSynced && this._lines.length > 0) {
      this._startSyncedPlayback(startPositionMs);
    } else if (this._plainLines.length > 0) {
      this._startPlainRotation();
    }
  }

  /**
   * Stop syncing
   */
  stop() {
    this._isRunning = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Sync playback position with external source (e.g. SMTC position)
   * @param {number} positionMs - Position in milliseconds
   */
  syncPosition(positionMs) {
    if (!this._isRunning || !this._isSynced) return;

    const expectedElapsed = Date.now() - this._startTime;
    const diff = Math.abs(expectedElapsed - positionMs);

    // Only sync if the difference is significant (e.g. > 1500ms)
    // to avoid jitter from poll latency, but respond instantly to seeking
    // Only sync if the difference is significant (e.g. > 400ms)
    // to avoid jitter from poll latency, but respond instantly to seeking
    if (diff > 400) {
      console.log(`[LyricsSyncer] Syncing position: current=${expectedElapsed.toFixed(0)}ms, target=${positionMs.toFixed(0)}ms (diff=${diff.toFixed(0)}ms)`);
      this._startTime = Date.now() - positionMs;
      
      const newIndex = this._findLineAtTime(positionMs);
      if (newIndex !== this._currentIndex && newIndex >= 0) {
        this._currentIndex = newIndex;
        this._emitLine(newIndex);
      }
    }
  }

  /**
   * Start synced lyrics playback using timestamps
   */
  _startSyncedPlayback(startPositionMs) {
    this._startTime = Date.now() - startPositionMs;

    // Find the initial line based on start position
    this._currentIndex = this._findLineAtTime(startPositionMs);
    if (this._currentIndex >= 0) {
      this._emitLine(this._currentIndex);
    }

    // Check every 100ms which line we should be on
    this._timer = setInterval(() => {
      if (!this._isRunning) return;

      const elapsed = Date.now() - this._startTime;
      const newIndex = this._findLineAtTime(elapsed);

      if (newIndex !== this._currentIndex && newIndex >= 0) {
        this._currentIndex = newIndex;
        this._emitLine(newIndex);
      }
    }, 100);
  }

  /**
   * Start plain lyrics rotation (for unsynced lyrics)
   */
  _startPlainRotation() {
    this._plainIndex = 0;
    this._emitPlainLine(0);

    this._timer = setInterval(() => {
      if (!this._isRunning) return;

      this._plainIndex = (this._plainIndex + 1) % this._plainLines.length;
      this._emitPlainLine(this._plainIndex);
    }, this._plainRotateInterval);
  }

  /**
   * Find which lyric line should be active at a given time
   * @param {number} timeMs - Time in milliseconds
   * @returns {number} Index of the active line
   */
  _findLineAtTime(timeMs) {
    let result = -1;
    for (let i = 0; i < this._lines.length; i++) {
      if (this._lines[i].time <= timeMs) {
        result = i;
      } else {
        break;
      }
    }
    return result;
  }

  /**
   * Emit a synced lyric line change event
   */
  _emitLine(index) {
    const line = this._lines[index];
    if (!line) return;

    this.emit('lineChanged', {
      text: line.text,
      index: index,
      total: this._lines.length,
      timeMs: line.time,
      isSynced: true
    });
  }

  /**
   * Emit a plain lyric line change event
   */
  _emitPlainLine(index) {
    const text = this._plainLines[index];
    if (!text) return;

    this.emit('lineChanged', {
      text: text,
      index: index,
      total: this._plainLines.length,
      timeMs: 0,
      isSynced: false
    });
  }

  /**
   * Parse LRC formatted text into an array of {time, text} objects.
   * 
   * Handles formats like:
   * [00:12.34] Some lyrics
   * [01:05.00] More lyrics
   * [1:05.00] Also valid
   */
  _parseLRC(lrcText) {
    const lines = [];
    const regex = /\[(\d{1,2}):(\d{2})\.(\d{2,3})\]\s*(.*)/;

    for (const rawLine of lrcText.split('\n')) {
      const match = rawLine.match(regex);
      if (match) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        let millis = parseInt(match[3], 10);
        // If milliseconds are 2 digits, multiply by 10
        if (match[3].length === 2) millis *= 10;

        const timeMs = (minutes * 60 + seconds) * 1000 + millis;
        const text = match[4].trim();

        if (text.length > 0) {
          lines.push({ time: timeMs, text });
        }
      }
    }

    // Sort by time
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }
}

module.exports = LyricsSyncer;
