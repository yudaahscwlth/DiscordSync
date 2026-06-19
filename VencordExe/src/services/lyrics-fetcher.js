/**
 * LyricsFetcher — Fetches synced (LRC) and plain lyrics from LRCLIB API.
 * 
 * LRCLIB is a free, open-source lyrics API that requires no API key.
 * https://lrclib.net/docs
 */
class LyricsFetcher {
  constructor() {
    this._cache = new Map(); // Simple in-memory cache
    this._baseUrl = 'https://lrclib.net/api';
    this._userAgent = 'LyricSync/1.0 (https://github.com/lyric-sync)';
  }

  /**
   * Search for lyrics by track name and artist
   * @param {string} title - Song title
   * @param {string} artist - Artist name
   * @returns {Promise<object|null>} Lyrics object or null
   */
  async search(title, artist) {
    const cacheKey = `${title}::${artist}`.toLowerCase();
    
    if (this._cache.has(cacheKey)) {
      console.log(`[LyricsFetcher] Cache hit: ${cacheKey}`);
      return this._cache.get(cacheKey);
    }

    try {
      // Try search endpoint first
      const results = await this._searchApi(title, artist);
      
      if (results && results.length > 0) {
        // Find the best match — prioritize synced lyrics
        const best = this._findBestMatch(results, title, artist);
        
        if (best) {
          const lyrics = {
            id: best.id,
            title: best.trackName,
            artist: best.artistName,
            album: best.albumName || '',
            duration: best.duration,
            syncedLyrics: best.syncedLyrics || null,
            plainLyrics: best.plainLyrics || null,
            hasSynced: !!best.syncedLyrics
          };

          this._cache.set(cacheKey, lyrics);
          console.log(`[LyricsFetcher] Found lyrics: ${lyrics.title} (synced: ${lyrics.hasSynced})`);
          return lyrics;
        }
      }

      console.log(`[LyricsFetcher] No lyrics found for: ${artist} - ${title}`);
      this._cache.set(cacheKey, null);
      return null;

    } catch (err) {
      console.error('[LyricsFetcher] Error:', err.message);
      return null;
    }
  }

  /**
   * Call LRCLIB search API
   */
  async _searchApi(title, artist) {
    const query = `${artist} ${title}`;
    const url = `${this._baseUrl}/search?q=${encodeURIComponent(query)}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': this._userAgent
      }
    });

    if (!response.ok) {
      throw new Error(`LRCLIB API error: ${response.status}`);
    }

    return response.json();
  }

  /**
   * Find the best matching result from search results.
   * Prioritizes: exact match + synced lyrics > exact match + plain > partial match
   */
  _findBestMatch(results, title, artist) {
    const normalizeStr = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const nTitle = normalizeStr(title);
    const nArtist = normalizeStr(artist);

    // Score each result
    const scored = results.map(r => {
      let score = 0;
      const rTitle = normalizeStr(r.trackName || '');
      const rArtist = normalizeStr(r.artistName || '');

      // Title matching
      if (rTitle === nTitle) score += 10;
      else if (rTitle.includes(nTitle) || nTitle.includes(rTitle)) score += 5;

      // Artist matching
      if (rArtist === nArtist) score += 10;
      else if (rArtist.includes(nArtist) || nArtist.includes(rArtist)) score += 5;

      // Synced lyrics bonus
      if (r.syncedLyrics) score += 3;

      return { result: r, score };
    });

    // Sort by score descending
    scored.sort((a, b) => b.score - a.score);

    return scored[0]?.result || results[0];
  }

  /**
   * Clear the lyrics cache
   */
  clearCache() {
    this._cache.clear();
  }
}

module.exports = LyricsFetcher;
