/**
 * LyricsFetcher — Fetches lyrics from LRCLIB (https://lrclib.net)
 * Validates LRC timestamps and duration alignment so broken/snippet LRCs never cause desync.
 */
export default class LyricsFetcher {
  constructor() {
    this.apiBase = 'https://lrclib.net/api';
    this.headers = {
      'User-Agent': 'LyricSyncExtension/1.0.0 (https://github.com/vencord-lyric-sync)'
    };
  }

  /**
   * Clean track title and artist name to improve search accuracy
   */
  cleanText(text) {
    if (!text) return '';
    return text
      .replace(/\s*[\(\[][^\]\)]*(official|video|lyric|lyrics|audio|hd|hq|4k|mv|m\/v|music video|visualizer|live|performance|karaoke)[^\]\)]*[\)\]]/gi, '')
      .replace(/\s*-\s*(official|video|audio|lyric|lyrics|mv|music video|visualizer)\b.*/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Clean artist string (e.g., YouTube's "- Topic" auto-generated suffix)
   */
  cleanArtistName(artist) {
    if (!artist) return '';
    return this.cleanText(artist)
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\bVEVO$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Further simplify title by stripping edition/remaster/featuring tags
   * without accidentally stripping subtitles like "(Dance with Somebody)".
   */
  simplifyTitle(title) {
    if (!title) return '';
    return this.cleanText(title)
      .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|with\s+|prod\.?\s*)[^\]\)]*[\)\]]/gi, '')
      .replace(/\s*[\(\[][^\]\)]*\b(?:deluxe|remaster|remastered|anniversary|edition|bonus|explicit|clean|radio edit|single version)\b[^\]\)]*[\)\]]/gi, '')
      .replace(/\s*-\s*([0-9]{4}\s*)?(?:remaster|remastered|deluxe|mono|stereo|single|radio edit)\b.*/gi, '')
      .replace(/\s+(?:feat\.?|ft\.?)\s+.*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Extract primary artist when multiple artists are listed
   */
  primaryArtist(artist) {
    const cleaned = this.cleanArtistName(artist);
    if (!cleaned) return '';
    return cleaned
      .split(/\s*(?:,|&|;|\/|\bfeat\.?|\bft\.?|\bx\b|\bwith\b)\s*/i)[0]
      .trim();
  }

  /**
   * Verify that syncedLyrics actually has progressing timestamps (rejects fake [00:00.00] uploads
   * and tiny 30s ringtone snippets for full-length songs).
   */
  isValidSyncedLRC(lrcText, durationSec = 0) {
    if (typeof lrcText !== 'string' || !lrcText.trim()) return false;
    const tagRegex = /\[(\d{1,2}):(\d{2})(?:[\.:](\d{1,3}))?\]/g;
    const times = [];

    for (const rawLine of lrcText.split('\n')) {
      const matches = [...rawLine.matchAll(tagRegex)];
      if (matches.length === 0) continue;
      const text = rawLine.replace(tagRegex, '').trim();
      if (!text) continue;
      for (const m of matches) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        let ms = 0;
        if (m[3]) {
          ms = parseInt(m[3], 10);
          if (m[3].length === 1) ms *= 100;
          else if (m[3].length === 2) ms *= 10;
        }
        times.push((min * 60 + sec) * 1000 + ms);
      }
    }

    if (times.length < 3) return false;
    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);

    // Reject fake LRC files where all lines share [00:00.00] or span < 5 seconds
    if (maxTime - minTime < 5000) return false;

    // If playing a normal-length song (>90s), reject truncated snippet LRCs that end before 35% of the track
    if (durationSec > 90 && maxTime < durationSec * 350) return false;

    return true;
  }

  /**
   * Normalize an LRCLIB candidate, demoting broken syncedLyrics to plainLyrics if needed
   */
  normalizeCandidate(item, durationSec = 0) {
    if (!item || typeof item !== 'object') return null;
    const validSynced = this.isValidSyncedLRC(item.syncedLyrics, durationSec)
      ? item.syncedLyrics
      : null;
    const validPlain = (typeof item.plainLyrics === 'string' && item.plainLyrics.trim().length > 0)
      ? item.plainLyrics
      : null;
    const isInst = item.instrumental === true;

    if (!validSynced && !validPlain && !isInst) return null;

    return {
      ...item,
      syncedLyrics: validSynced,
      plainLyrics: validPlain,
      instrumental: isInst
    };
  }

  /**
   * Pick the best candidate from LRCLIB search results:
   * - Filters out empty stubs & fake [00:00.00] LRCs
   * - Strongly enforces duration proximity so MV skit versions don't desync album audio
   */
  pickBestMatch(results, durationSec = 0) {
    if (!Array.isArray(results) || results.length === 0) return null;

    const valid = results
      .map(r => this.normalizeCandidate(r, durationSec))
      .filter(Boolean);
    if (valid.length === 0) return null;

    const hasSynced = r => !!r.syncedLyrics;
    const durDiff = r => (durationSec > 0 && r.duration > 0)
      ? Math.abs(r.duration - durationSec)
      : 0;

    if (durationSec > 0) {
      // 1. Synced lyrics within ±8s (exact album/video cut)
      const exactSynced = valid
        .filter(r => hasSynced(r) && durDiff(r) <= 8)
        .sort((a, b) => durDiff(a) - durDiff(b));
      if (exactSynced.length > 0) return exactSynced[0];

      // 2. Synced lyrics within ±20s
      const closeSynced = valid
        .filter(r => hasSynced(r) && durDiff(r) <= 20)
        .sort((a, b) => durDiff(a) - durDiff(b));
      if (closeSynced.length > 0) return closeSynced[0];

      // 3. Synced lyrics within ±35s (max acceptable drift before falling back to plain)
      const tolerantSynced = valid
        .filter(r => hasSynced(r) && durDiff(r) <= 35)
        .sort((a, b) => durDiff(a) - durDiff(b));
      if (tolerantSynced.length > 0) return tolerantSynced[0];

      // 4. Plain / instrumental within ±25s
      const closePlain = valid
        .filter(r => durDiff(r) <= 25)
        .sort((a, b) => durDiff(a) - durDiff(b));
      if (closePlain.length > 0) return closePlain[0];

      // 5. Closest overall only if reasonably close (<= 45s)
      const fallback = [...valid].sort((a, b) => durDiff(a) - durDiff(b))[0];
      if (durDiff(fallback) <= 45) return fallback;

      // If only plain lyrics exist with unknown/mismatched duration, return plain ONLY (don't use wildly wrong timestamps!)
      if (fallback.plainLyrics) {
        return { ...fallback, syncedLyrics: null };
      }
      return null;
    }

    return valid.find(r => hasSynced(r)) || valid[0];
  }

  /**
   * Format an LRCLIB record into our standard return object
   */
  formatResult(match) {
    return {
      success: true,
      syncedLyrics: match.syncedLyrics || null,
      plainLyrics: match.plainLyrics || null,
      instrumental: !!match.instrumental,
      trackName: match.trackName,
      artistName: match.artistName
    };
  }

  /**
   * Execute an LRCLIB /api/search request safely
   */
  async _search(paramsObj) {
    try {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(paramsObj)) {
        if (v) params.set(k, v);
      }
      const url = `${this.apiBase}/search?${params.toString()}`;
      const response = await fetch(url, { headers: this.headers });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      console.error('[LyricsFetcher] Search request failed:', err);
      return [];
    }
  }

  /**
   * Fetch lyrics for a given track, artist, and optional duration
   */
  async fetchLyrics(title, artist, durationSec = 0) {
    if (!title) {
      return { success: false, error: 'Title is required' };
    }

    const cleanTitle = this.cleanText(title);
    const cleanArtist = this.cleanArtistName(artist || '');
    const simpleTitle = this.simplifyTitle(title);
    const mainArtist = this.primaryArtist(artist || '');

    console.log(`[LyricsFetcher] Fetching lyrics for: "${cleanTitle}" by "${cleanArtist}" (${Math.round(durationSec)}s)`);

    const searchAttempts = [];

    if (cleanTitle) {
      searchAttempts.push({ track_name: cleanTitle, artist_name: cleanArtist });
      searchAttempts.push({ q: `${cleanTitle} ${cleanArtist}`.trim() });
    }

    if ((simpleTitle && simpleTitle !== cleanTitle) || (mainArtist && mainArtist !== cleanArtist)) {
      if (simpleTitle) {
        searchAttempts.push({ track_name: simpleTitle, artist_name: mainArtist });
        searchAttempts.push({ q: `${simpleTitle} ${mainArtist}`.trim() });
      }
    }

    if (cleanTitle.includes(' - ')) {
      const parts = cleanTitle.split(/\s+-\s+/);
      if (parts.length >= 2) {
        const ytArtist = parts[0].trim();
        const ytTrack = this.simplifyTitle(parts.slice(1).join(' - ').trim());
        if (ytTrack && ytArtist) {
          searchAttempts.push({ track_name: ytTrack, artist_name: ytArtist });
          searchAttempts.push({ q: `${ytTrack} ${ytArtist}`.trim() });
        }
      }
    }

    let bestSyncedCandidate = null;
    let bestSyncedDiff = Infinity;
    let bestPlainFallback = null;
    const seenKeys = new Set();

    for (const attempt of searchAttempts) {
      const key = JSON.stringify(attempt);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const results = await this._search(attempt);
      const match = this.pickBestMatch(results, durationSec);
      if (!match) continue;

      if (match.syncedLyrics || match.instrumental) {
        const diff = (durationSec > 0 && match.duration > 0)
          ? Math.abs(match.duration - durationSec)
          : 0;

        // Exact duration match (within ±8s): return immediately!
        if (durationSec <= 0 || diff <= 8) {
          return this.formatResult(match);
        }

        // Otherwise remember the closest synced match while checking simplified queries for a tighter duration match
        if (diff < bestSyncedDiff) {
          bestSyncedDiff = diff;
          bestSyncedCandidate = match;
        }
        continue;
      }

      if (!bestPlainFallback) {
        bestPlainFallback = match;
      }
    }

    if (bestSyncedCandidate) {
      return this.formatResult(bestSyncedCandidate);
    }

    if (bestPlainFallback) {
      return this.formatResult(bestPlainFallback);
    }

    return {
      success: false,
      error: 'Lyrics not found'
    };
  }
}
