/**
 * LyricsFetcher — Fetches lyrics from LRCLIB (https://lrclib.net)
 */
export default class LyricsFetcher {
  constructor() {
    this.apiBase = 'https://lrclib.net/api';
  }

  /**
   * Clean track title and artist name to improve search accuracy
   */
  cleanText(text) {
    if (!text) return '';
    return text
      .replace(/\s*[\(\[][^\]\)]*(official|video|lyric|audio|hd|4k|mv|music video|visualizer)[^\]\)]*[\)\]]/gi, '')
      .replace(/\s*-\s*(official|video|audio|lyric|mv|music video|visualizer)\s*/gi, '')
      .trim();
  }

  /**
   * Fetch lyrics for a given track, artist, and optional duration
   * @param {string} title 
   * @param {string} artist 
   * @param {number} [durationSec] - Song duration in seconds
   * @returns {Promise<{syncedLyrics: string|null, plainLyrics: string|null, instrumental: boolean, success: boolean}>}
   */
  async fetchLyrics(title, artist, durationSec = 0) {
    if (!title) {
      return { success: false, error: 'Title is required' };
    }

    const cleanTitle = this.cleanText(title);
    const cleanArtist = this.cleanText(artist || '');

    console.log(`[LyricsFetcher] Fetching lyrics for: "${cleanTitle}" by "${cleanArtist}" (${durationSec}s)`);

    // 1. Try exact lookup first
    try {
      let url = `${this.apiBase}/get?track_name=${encodeURIComponent(cleanTitle)}`;
      if (cleanArtist) {
        url += `&artist_name=${encodeURIComponent(cleanArtist)}`;
      }
      if (durationSec > 0) {
        url += `&duration=${Math.round(durationSec)}`;
      }

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'LyricSyncExtension/1.0.0 (https://github.com/vencord-lyric-sync)'
        }
      });

      if (response.ok) {
        const data = await response.json();
        return {
          success: true,
          syncedLyrics: data.syncedLyrics || null,
          plainLyrics: data.plainLyrics || null,
          instrumental: !!data.instrumental,
          trackName: data.trackName,
          artistName: data.artistName
        };
      } else if (response.status !== 404) {
        console.warn(`[LyricsFetcher] Exact lookup failed with status: ${response.status}`);
      }
    } catch (err) {
      console.error('[LyricsFetcher] Exact lookup error:', err);
    }

    // 2. Try search as fallback
    try {
      const query = cleanArtist ? `${cleanArtist} - ${cleanTitle}` : cleanTitle;
      const url = `${this.apiBase}/search?q=${encodeURIComponent(query)}`;

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'LyricSyncExtension/1.0.0 (https://github.com/vencord-lyric-sync)'
        }
      });

      if (response.ok) {
        const results = await response.json();
        if (results && results.length > 0) {
          // If duration is specified, try to find the closest match by duration
          let bestMatch = results[0];
          if (durationSec > 0) {
            let minDiff = Infinity;
            for (const result of results) {
              const diff = Math.abs((result.duration || 0) - durationSec);
              if (diff < minDiff) {
                minDiff = diff;
                bestMatch = result;
              }
            }
          }

          return {
            success: true,
            syncedLyrics: bestMatch.syncedLyrics || null,
            plainLyrics: bestMatch.plainLyrics || null,
            instrumental: !!bestMatch.instrumental,
            trackName: bestMatch.trackName,
            artistName: bestMatch.artistName
          };
        }
      }
    } catch (err) {
      console.error('[LyricsFetcher] Search fallback error:', err);
    }

    return {
      success: false,
      error: 'Lyrics not found'
    };
  }
}
