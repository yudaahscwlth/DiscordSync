import EventEmitter from './event-emitter.js';

/**
 * Normalize two strings to detect redundant identical translations (e.g. "Oh yeah!" vs "Oh yeah!")
 */
function isDistinctTranslation(primaryText, translatedText) {
  if (!translatedText || !primaryText) return false;
  const norm = (s) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '')
      .trim();
  const a = norm(primaryText);
  const b = norm(translatedText);
  return !!b && a !== b;
}

/**
 * LyricsSyncer — Parses LRC format lyrics (plus optional aligned translations)
 * and syncs them in real-time.
 */
export default class LyricsSyncer extends EventEmitter {
  constructor() {
    super();
    this._lines = [];              // [{ time: ms, text: string, translation: string }]
    this._plainLines = [];         // string[]
    this._plainTranslations = [];  // string[]
    this._currentIndex = -1;
    this._timer = null;
    this._startTime = 0;
    this._isRunning = false;
    this._isSynced = false;
    this._plainRotateInterval = 8000;
    this._plainIndex = 0;
  }

  /**
   * Load synced lyrics (LRC format) with optional aligned translated LRC
   * @param {string} lrcText - Primary LRC formatted text (original or romanized)
   * @param {string|null} translatedLrcText - Optional translated LRC formatted text
   */
  loadSyncedLyrics(lrcText, translatedLrcText = null) {
    this.stop();
    const primaryParsed = this._parseLRC(lrcText);
    const transParsed = translatedLrcText ? this._parseLRC(translatedLrcText) : null;

    if (transParsed && transParsed.length === primaryParsed.length) {
      for (let i = 0; i < primaryParsed.length; i++) {
        const candidate = transParsed[i].text;
        primaryParsed[i].translation = isDistinctTranslation(primaryParsed[i].text, candidate)
          ? candidate
          : '';
      }
    } else if (transParsed && transParsed.length > 0) {
      // Fallback match by exact timestamp if line counts differed
      const byTime = new Map();
      for (const item of transParsed) {
        if (!byTime.has(item.time)) byTime.set(item.time, item.text);
      }
      for (const line of primaryParsed) {
        const candidate = byTime.get(line.time) || '';
        line.translation = isDistinctTranslation(line.text, candidate) ? candidate : '';
      }
    }

    this._lines = primaryParsed;
    this._plainLines = [];
    this._plainTranslations = [];
    this._isSynced = true;
    this._currentIndex = -1;
    console.log(`[LyricsSyncer] Loaded ${this._lines.length} synced lines`);
  }

  /**
   * Load plain (unsynced) lyrics with optional aligned translated plain text
   * @param {string} plainText - Primary plain lyrics text
   * @param {string|null} translatedPlainText - Optional translated plain lyrics text
   */
  loadPlainLyrics(plainText, translatedPlainText = null) {
    this.stop();
    this._lines = [];
    this._plainLines = plainText
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0);

    const transArr = translatedPlainText
      ? translatedPlainText.split('\n').map(l => l.trim()).filter(l => l.length > 0)
      : [];

    this._plainTranslations = this._plainLines.map((primary, idx) => {
      const candidate = transArr[idx] || '';
      return isDistinctTranslation(primary, candidate) ? candidate : '';
    });

    this._isSynced = false;
    this._plainIndex = 0;
    console.log(`[LyricsSyncer] Loaded ${this._plainLines.length} plain lines`);
  }

  /**
   * Get all primary parsed lines (for UI display)
   */
  getAllLines() {
    if (this._isSynced) {
      return this._lines.map(l => l.text);
    }
    return this._plainLines;
  }

  /**
   * Get all aligned translated lines (empty string where identical or disabled)
   */
  getTranslatedLines() {
    if (this._isSynced) {
      return this._lines.map(l => l.translation || '');
    }
    return this._plainTranslations;
  }

  /**
   * Get timed lines [{ time, text, translation }] for client-side live UI interpolation
   */
  getTimedLines() {
    if (this._isSynced) {
      return this._lines.map(l => ({
        time: l.time,
        text: l.text,
        translation: l.translation || ''
      }));
    }
    return [];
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
   * Compute the lyric line at a given position without starting the playback timer
   * @param {number} positionMs - Playback position in milliseconds
   */
  peekAt(positionMs = 0) {
    if (this._isSynced && this._lines.length > 0) {
      const idx = this._findLineAtTime(positionMs);
      this._currentIndex = idx;
      if (idx >= 0) {
        const line = this._lines[idx];
        return {
          text: line.text,
          translation: line.translation || '',
          index: idx,
          total: this._lines.length,
          timeMs: line.time,
          isSynced: true,
          isIntro: false
        };
      }
      return {
        text: '♪ (Intro / Musik) ♪',
        translation: '',
        index: -1,
        total: this._lines.length,
        timeMs: 0,
        isSynced: true,
        isIntro: true
      };
    }

    if (!this._isSynced && this._plainLines.length > 0) {
      const idx = Math.min(Math.max(0, this._plainIndex), this._plainLines.length - 1);
      return {
        text: this._plainLines[idx],
        translation: this._plainTranslations[idx] || '',
        index: idx,
        total: this._plainLines.length,
        timeMs: 0,
        isSynced: false,
        isIntro: false
      };
    }

    return null;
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
   * Sync playback position with external source.
   * Always evaluates current line even when drift is small so throttled SW timers never freeze lyrics.
   */
  syncPosition(positionMs) {
    if (!this._isRunning || !this._isSynced) return;

    const expectedElapsed = Date.now() - this._startTime;
    const diff = Math.abs(expectedElapsed - positionMs);

    if (diff > 300) {
      console.log(`[LyricsSyncer] Syncing position: current=${expectedElapsed.toFixed(0)}ms, target=${positionMs.toFixed(0)}ms (diff=${diff.toFixed(0)}ms)`);
      this._startTime = Date.now() - positionMs;
    }

    const effectivePos = Date.now() - this._startTime;
    const newIndex = this._findLineAtTime(effectivePos);
    if (newIndex !== this._currentIndex) {
      this._currentIndex = newIndex;
      if (newIndex >= 0) {
        this._emitLine(newIndex);
      } else {
        this._emitIntro();
      }
    }
  }

  /**
   * Start synced lyrics playback using timestamps
   */
  _startSyncedPlayback(startPositionMs) {
    this._startTime = Date.now() - startPositionMs;

    this._currentIndex = this._findLineAtTime(startPositionMs);
    if (this._currentIndex >= 0) {
      this._emitLine(this._currentIndex);
    } else {
      this._emitIntro();
    }

    this._timer = setInterval(() => {
      if (!this._isRunning) return;

      const elapsed = Date.now() - this._startTime;
      const newIndex = this._findLineAtTime(elapsed);

      if (newIndex !== this._currentIndex) {
        this._currentIndex = newIndex;
        if (newIndex >= 0) {
          this._emitLine(newIndex);
        } else {
          this._emitIntro();
        }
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
      translation: line.translation || '',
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
      translation: this._plainTranslations[index] || '',
      index: index,
      total: this._plainLines.length,
      timeMs: 0,
      isSynced: false
    });
  }

  /**
   * Emit an intro / instrumental state event
   */
  _emitIntro() {
    this.emit('lineChanged', {
      text: '♪ (Intro / Musik) ♪',
      translation: '',
      index: -1,
      total: this._lines.length,
      timeMs: 0,
      isSynced: true,
      isIntro: true
    });
  }

  /**
   * Parse LRC formatted text into an array of { time, text, translation } objects.
   */
  _parseLRC(lrcText) {
    const lines = [];
    const tagGlobalRegex = /\[(\d{1,2}):(\d{2})(?:[\.:](\d{1,3}))?\]/g;

    for (const rawLine of lrcText.split('\n')) {
      const matches = [...rawLine.matchAll(tagGlobalRegex)];
      if (matches.length === 0) continue;

      const text = rawLine.replace(tagGlobalRegex, '').trim();
      if (text.length === 0) continue;

      for (const match of matches) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        let millis = 0;
        if (match[3]) {
          millis = parseInt(match[3], 10);
          if (match[3].length === 1) millis *= 100;
          else if (match[3].length === 2) millis *= 10;
        }

        const timeMs = (minutes * 60 + seconds) * 1000 + millis;
        lines.push({ time: timeMs, text, translation: '' });
      }
    }

    lines.sort((a, b) => a.time - b.time);
    return lines;
  }
}
