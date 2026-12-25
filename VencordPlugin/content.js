/**
 * Vireo Content Script
 * - Detects song playback accurately across YouTube Music, Spotify Web, and YouTube
 * - Hosts the Modern Free-Resizable Always-On-Top Synced Lyrics Window (Document Picture-in-Picture)
 *   with zero inner box/header clutter, zero video-control overlays, and 4-way independent resize
 */

(() => {
  // Clean up any previous instance if re-injected after extension reload
  if (typeof window.__lyricSyncCleanup === 'function') {
    try {
      window.__lyricSyncCleanup();
    } catch (_) {}
  }

  // Also exit any leftover Video PiP or Document PiP from an older extension reload
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
  }
  if (window.documentPictureInPicture?.window) {
    try {
      window.documentPictureInPicture.window.close();
    } catch (_) {}
  }

  const IS_MEDIA_SITE = /(^|\.)(spotify\.com|youtube\.com|soundcloud\.com)$/i.test(window.location.hostname);

  function detectSource(hostname = window.location.hostname) {
    const h = String(hostname || '').toLowerCase();
    if (h.includes('spotify.com')) return 'spotify';
    if (h.includes('music.youtube.com')) return 'ytmusic';
    if (h.includes('youtube.com')) return 'youtube';
    if (h.includes('soundcloud.com')) return 'soundcloud';
    return '';
  }

  let lastState = {
    source: '',
    title: '',
    artist: '',
    album: '',
    position: 0,
    duration: 0,
    paused: true,
    timestamp: 0,
    cover: '',
    url: ''
  };

  let pollIntervalId = null;
  let lastTimeUpdateCheck = 0;

  // Cached lyrics state from chrome.storage.local for zero-latency PiP rendering
  let cachedLyricsState = null;
  let cachedTimedLines = [];
  let cachedSyncedRaw = null;
  let cachedActiveLyric = null;
  let cachedPipBounds = { width: 400, height: 148 };
  let cachedPanelBounds = null; // { left, top } once the panel was dragged; null = top-right default

  // Document Picture-in-Picture state (freely resizable top/bottom/left/right)
  let pipWindow = null;
  let pipEls = null;
  let pipTickTimer = null;
  let pipResizeSaveTimer = null;

  let lastRenderedPrev = null;
  let lastRenderedActive = null;
  let lastRenderedTrans = null;
  let lastRenderedNext = null;
  let lastRenderedMuted = null;
  let lastRenderedPaused = null;
  let lastRenderedCover = null;

  let gesturePromptEl = null;
  let gesturePromptTimer = null;

  const PIN_SVG_PATH = 'M235.32,81.37,174.63,20.69a16,16,0,0,0-22.63,0L98.37,74.49c-10.66-3.34-35-7.37-60.4,13.14a16,16,0,0,0-1.29,23.78L85,159.71,42.34,202.34a8,8,0,0,0,11.32,11.32L96.29,171l48.29,48.29A16,16,0,0,0,155.9,224c.38,0,.75,0,1.13,0a15.93,15.93,0,0,0,11.64-6.33c19.64-26.1,17.75-47.32,13.19-60L235.33,104A16,16,0,0,0,235.32,81.37Z';

  // Parse "m:ss" or "h:mm:ss" into milliseconds
  function parseTimeToMs(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/^-/, '');
    if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(cleaned)) return null;
    const parts = cleaned.split(':').map(n => parseInt(n, 10));
    if (parts.some(n => Number.isNaN(n))) return null;
    const seconds = parts.length === 3
      ? parts[0] * 3600 + parts[1] * 60 + parts[2]
      : parts[0] * 60 + parts[1];
    return seconds * 1000;
  }

  // Parse LRC text into sorted [{ time, text }]
  function parseLrcToTimedLines(lrcText) {
    if (!lrcText || typeof lrcText !== 'string') return [];
    const lines = [];
    const tagRegex = /\[(\d{1,2}):(\d{2})(?:[\.:](\d{1,3}))?\]/g;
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
        lines.push({ time: (min * 60 + sec) * 1000 + ms, text });
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function refreshCachedTimedLines() {
    const raw = cachedLyricsState?.syncedLyrics || null;
    const transRaw = cachedLyricsState?.translatedLyrics || '';
    const combinedKey = raw ? `${raw}\u0001${transRaw}` : null;
    if (combinedKey !== cachedSyncedRaw) {
      cachedSyncedRaw = combinedKey;
      if (Array.isArray(cachedLyricsState?.timedLines) && cachedLyricsState.timedLines.length > 0) {
        cachedTimedLines = cachedLyricsState.timedLines;
      } else if (raw) {
        cachedTimedLines = parseLrcToTimedLines(raw);
      } else {
        cachedTimedLines = [];
      }
    }
  }

  function clampBounds(bounds) {
    const w = Number(bounds?.width);
    const h = Number(bounds?.height);
    return {
      width: Number.isFinite(w) ? Math.min(1200, Math.max(220, Math.round(w))) : 400,
      height: Number.isFinite(h) ? Math.min(600, Math.max(64, Math.round(h))) : 148
    };
  }

  function initStorageSync() {
    if (!chrome.storage?.local) return;
    try {
      const keys = IS_MEDIA_SITE
        ? ['lyricsState', 'activeLyric', 'pipBounds', 'panelBounds']
        : ['panelBounds'];
      chrome.storage.local.get(keys, (data) => {
        if (chrome.runtime.lastError || !data) return;
        if (IS_MEDIA_SITE) {
          cachedLyricsState = data.lyricsState || null;
          cachedActiveLyric = data.activeLyric || null;
          if (data.pipBounds) {
            cachedPipBounds = clampBounds(data.pipBounds);
          }
          refreshCachedTimedLines();
          if (isPiPOpen()) renderPiPLyrics();
        }
        if (data.panelBounds) {
          cachedPanelBounds = data.panelBounds;
          if (panelHost) applyPanelBounds(panelHost);
        }
      });

      chrome.storage.onChanged.addListener(onStorageChanged);
    } catch (_) {}
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    if ('panelBounds' in changes && changes.panelBounds.newValue) {
      cachedPanelBounds = changes.panelBounds.newValue;
      if (panelHost && !panelDrag) applyPanelBounds(panelHost);
    }
    if (!IS_MEDIA_SITE) return;
    if ('lyricsState' in changes) {
      cachedLyricsState = changes.lyricsState.newValue || null;
      refreshCachedTimedLines();
    }
    if ('activeLyric' in changes) {
      cachedActiveLyric = changes.activeLyric.newValue || null;
    }
    if ('pipBounds' in changes && changes.pipBounds.newValue) {
      cachedPipBounds = clampBounds(changes.pipBounds.newValue);
    }
    if (isPiPOpen()) renderPiPLyrics();
  }

  // Find the primary active media element
  function getMediaElement() {
    const hostname = window.location.hostname;

    if (hostname.includes('music.youtube.com')) {
      const ytmMain =
        document.querySelector('ytmusic-player #movie_player video.html5-main-video') ||
        document.querySelector('#movie_player video.html5-main-video') ||
        document.querySelector('ytmusic-player video');
      if (ytmMain) return ytmMain;
    } else if (hostname.includes('youtube.com')) {
      const ytMain =
        document.querySelector('ytd-player #movie_player video.html5-main-video') ||
        document.querySelector('#movie_player video.html5-main-video');
      if (ytMain) return ytMain;
    }

    const elements = Array.from(document.querySelectorAll('video, audio')).filter(
      el => !el.closest('ytd-video-preview, #inline-preview-player, ytd-reel-video-renderer')
    );
    if (elements.length === 0) return null;

    const playing = elements.find(
      el => !el.paused && !el.ended && Number.isFinite(el.duration) && el.duration > 0
    );
    if (playing) return playing;

    return elements[0] || null;
  }

  function scrapePlaybackTiming(media) {
    const hostname = window.location.hostname;

    if (hostname.includes('youtube.com')) {
      const adPlaying = !!document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting');
      if (adPlaying) {
        return { paused: true, position: 0, duration: 0, isAd: true };
      }
    }

    let mediaPaused = media ? (media.paused || media.ended) : null;
    let mediaPos = media && Number.isFinite(media.currentTime) && media.currentTime >= 0
      ? media.currentTime * 1000
      : null;
    let mediaDur = media && Number.isFinite(media.duration) && media.duration > 0
      ? media.duration * 1000
      : null;

    if (hostname.includes('music.youtube.com')) {
      let uiPos = null;
      let uiDur = null;

      const timeInfoEl = document.querySelector('ytmusic-player-bar .time-info');
      if (timeInfoEl && timeInfoEl.textContent.includes('/')) {
        const [curStr, durStr] = timeInfoEl.textContent.split('/');
        uiPos = parseTimeToMs(curStr);
        uiDur = parseTimeToMs(durStr);
      }

      const slider = document.querySelector('ytmusic-player-bar #progress-bar');
      if (slider) {
        const sliderVal = Number(slider.value ?? slider.getAttribute('value'));
        const sliderMax = Number(slider.getAttribute('aria-valuemax') ?? slider.max);
        if (uiPos === null && Number.isFinite(sliderVal) && sliderVal >= 0) {
          uiPos = sliderVal * 1000;
        }
        if (uiDur === null && Number.isFinite(sliderMax) && sliderMax > 0) {
          uiDur = sliderMax * 1000;
        }
      }

      const finalDur = (uiDur && (!mediaDur || Math.abs(mediaDur - uiDur) > 3000))
        ? uiDur
        : (mediaDur || uiDur || 0);

      let finalPos = 0;
      if (mediaPos !== null && uiPos !== null) {
        finalPos = Math.abs(mediaPos - uiPos) <= 2500 ? mediaPos : uiPos;
      } else if (uiPos !== null) {
        finalPos = uiPos;
      } else if (mediaPos !== null) {
        finalPos = finalDur > 0 && mediaPos > finalDur + 2000 ? 0 : mediaPos;
      }

      const finalPaused = mediaPaused !== null
        ? mediaPaused
        : (navigator.mediaSession?.playbackState ? navigator.mediaSession.playbackState !== 'playing' : true);

      return { paused: finalPaused, position: finalPos, duration: finalDur, isAd: false };
    }

    if (hostname.includes('youtube.com')) {
      const uiPos = parseTimeToMs(document.querySelector('#movie_player .ytp-time-current')?.textContent);
      const uiDur = parseTimeToMs(document.querySelector('#movie_player .ytp-time-duration')?.textContent);

      const finalDur = (uiDur && (!mediaDur || Math.abs(mediaDur - uiDur) > 3000))
        ? uiDur
        : (mediaDur || uiDur || 0);

      let finalPos = mediaPos ?? uiPos ?? 0;
      if (mediaPos !== null && uiPos !== null && Math.abs(mediaPos - uiPos) > 3000) {
        finalPos = uiPos;
      }

      return {
        paused: mediaPaused ?? true,
        position: finalPos,
        duration: finalDur,
        isAd: false
      };
    }

    if (hostname.includes('spotify.com')) {
      const posText = document.querySelector('[data-testid="playback-position"]')?.textContent || '';
      const durText = document.querySelector('[data-testid="playback-duration"]')?.textContent || '';
      const uiPos = parseTimeToMs(posText);
      const rawDur = parseTimeToMs(durText);
      const uiDur = (rawDur !== null && durText.trim().startsWith('-') && uiPos !== null)
        ? uiPos + rawDur
        : rawDur;

      let spotifyPaused = mediaPaused;
      if (spotifyPaused === null) {
        if (navigator.mediaSession?.playbackState === 'playing') {
          spotifyPaused = false;
        } else if (navigator.mediaSession?.playbackState === 'paused') {
          spotifyPaused = true;
        } else {
          const playBtn = document.querySelector('[data-testid="control-button-playpause"]');
          const label = (playBtn?.getAttribute('aria-label') || '').toLowerCase();
          spotifyPaused = !(label.includes('pause') || label.includes('jeda'));
        }
      }

      return {
        paused: spotifyPaused,
        position: mediaPos ?? uiPos ?? 0,
        duration: mediaDur ?? uiDur ?? 0,
        isAd: false
      };
    }

    if (hostname.includes('soundcloud.com')) {
      const extractTimeStr = (sel) => {
        const visibleSpan = document.querySelector(`${sel} span[aria-hidden="true"]`);
        if (visibleSpan && visibleSpan.textContent.trim()) return visibleSpan.textContent.trim();
        const el = document.querySelector(sel);
        if (!el) return '';
        const match = el.textContent.match(/-?\d{1,2}:\d{2}(?::\d{2})?/);
        return match ? match[0] : '';
      };

      const posText = extractTimeStr('.playbackTimeline__timePassed');
      const durText = extractTimeStr('.playbackTimeline__duration');
      let uiPos = parseTimeToMs(posText);
      const rawDur = parseTimeToMs(durText);
      let uiDur = (rawDur !== null && durText.trim().startsWith('-') && uiPos !== null)
        ? uiPos + rawDur
        : rawDur;

      const progressWrapper = document.querySelector('.playbackTimeline__progressWrapper');
      if (progressWrapper) {
        const valNow = Number(progressWrapper.getAttribute('aria-valuenow'));
        const valMax = Number(progressWrapper.getAttribute('aria-valuemax'));
        if (uiPos === null && Number.isFinite(valNow) && valNow >= 0) {
          uiPos = valNow * 1000;
        }
        if (uiDur === null && Number.isFinite(valMax) && valMax > 0) {
          uiDur = valMax * 1000;
        }
      }

      const playBtn = document.querySelector('.playControl');
      let scPaused;
      if (playBtn) {
        scPaused = !playBtn.classList.contains('playing');
      } else if (navigator.mediaSession?.playbackState === 'playing') {
        scPaused = false;
      } else if (navigator.mediaSession?.playbackState === 'paused') {
        scPaused = true;
      } else {
        scPaused = mediaPaused ?? true;
      }

      return {
        paused: scPaused,
        position: uiPos ?? mediaPos ?? 0,
        duration: uiDur ?? mediaDur ?? 0,
        isAd: false
      };
    }

    return {
      paused: mediaPaused ?? true,
      position: mediaPos ?? 0,
      duration: mediaDur ?? 0,
      isAd: false
    };
  }

  function queryText(...selectors) {
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim()) return el.textContent.trim();
      } catch (_) {}
    }
    return '';
  }

  function scrapeMetadata() {
    const hostname = window.location.hostname;
    let title = '';
    let artist = '';
    let album = (navigator.mediaSession?.metadata?.album || '').trim();
    let url = window.location.href;

    if (hostname.includes('spotify.com')) {
      title = queryText(
        '[data-testid="now-playing-widget"] [data-testid="context-item-info-title"] a',
        '[data-testid="now-playing-widget"] [data-testid="context-item-link"]',
        '[data-testid="now-playing-widget"] [data-testid="track-info-title"] a',
        '[data-testid="now-playing-widget"] a[href^="/album/"]',
        '[data-testid="now-playing-widget"] a[href^="/track/"]',
        '[data-testid="context-item-info-title"]'
      );

      const artistEl =
        document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-artists"]') ||
        document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-subtitles"]') ||
        document.querySelector('[data-testid="now-playing-widget"] [data-testid="track-info-artists"]') ||
        document.querySelector('[data-testid="context-item-info-artists"]');

      if (artistEl) {
        const links = artistEl.querySelectorAll('a[href^="/artist/"]');
        artist = links.length > 0
          ? Array.from(links).map(a => a.textContent.trim()).join(', ')
          : artistEl.textContent.trim();
      }

      const trackLink =
        document.querySelector('[data-testid="now-playing-widget"] a[href^="/track/"]') ||
        document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-title"] a[href]');
      const trackHref = trackLink?.getAttribute('href');
      if (trackHref) {
        try {
          url = new URL(trackHref, window.location.origin).href;
        } catch (_) {}
      }

    } else if (hostname.includes('music.youtube.com')) {
      title = queryText(
        'ytmusic-player-bar .title.ytmusic-player-bar',
        'ytmusic-player-bar yt-formatted-string.title',
        '.ytmusic-player-bar .title',
        'ytmusic-player-queue-item[selected] .song-title',
        '.ytmusic-player-queue-item[selected] yt-formatted-string.song-title'
      );

      const bylineEl =
        document.querySelector('ytmusic-player-bar .byline.ytmusic-player-bar') ||
        document.querySelector('ytmusic-player-bar yt-formatted-string.byline') ||
        document.querySelector('.ytmusic-player-bar .byline') ||
        document.querySelector('.byline-wrapper .byline');

      if (bylineEl) {
        const links = bylineEl.querySelectorAll('a');
        const artistLinks = Array.from(links).filter(link => {
          const href = link.getAttribute('href') || '';
          return href.includes('channel/') || href.includes('browse/UC') ||
                 href.includes('artist/') || href.startsWith('/channel/');
        });

        if (artistLinks.length > 0) {
          artist = artistLinks.map(a => a.textContent.trim()).join(', ');
        } else if (links.length > 0) {
          artist = links[0].textContent.trim();
        }

        if (!artist) {
          const parts = bylineEl.textContent.split(/[•·]/);
          artist = parts[0].trim();
        }

        if (!album) {
          const albumLink = Array.from(links).find(link =>
            (link.getAttribute('href') || '').includes('browse/MPREb_')
          );
          if (albumLink && albumLink.textContent.trim()) {
            album = albumLink.textContent.trim();
          }
        }
      }

      if (!title && navigator.mediaSession?.metadata?.title) {
        title = navigator.mediaSession.metadata.title.trim();
        if (!artist && navigator.mediaSession.metadata.artist) {
          artist = navigator.mediaSession.metadata.artist.trim();
        }
      }

    } else if (hostname.includes('youtube.com')) {
      const isWatchPage = window.location.pathname.startsWith('/watch');
      const hasMiniplayer = !!document.querySelector('ytd-miniplayer[active]');

      if (!isWatchPage && !hasMiniplayer) {
        return { title: '', artist: '', album: '', url: '' };
      }

      if (isWatchPage) {
        title = queryText(
          'ytd-watch-flexy:not([hidden]) h1.ytd-watch-metadata yt-formatted-string',
          'ytd-watch-flexy:not([hidden]) ytd-video-primary-info-renderer .title yt-formatted-string',
          'ytd-watch-flexy:not([hidden]) #title h1 yt-formatted-string',
          'h1.ytd-watch-metadata yt-formatted-string'
        );

        if (!title) {
          const docTitle = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/i, '').trim();
          if (docTitle && docTitle.toLowerCase() !== 'youtube') {
            title = docTitle;
          }
        }

        artist = queryText(
          'ytd-watch-flexy:not([hidden]) ytd-video-owner-renderer yt-formatted-string a',
          'ytd-watch-flexy:not([hidden]) #upload-info #owner-name a',
          'ytd-watch-flexy:not([hidden]) ytd-channel-name a',
          '#channel-name a'
        );
      } else if (hasMiniplayer) {
        title = queryText(
          'ytd-miniplayer .miniplayer-title',
          'ytd-miniplayer #info-bar yt-formatted-string.title',
          'h1.ytd-watch-metadata yt-formatted-string'
        );

        artist = queryText(
          'ytd-miniplayer #owner-name a',
          'ytd-miniplayer #info-bar yt-formatted-string.byline',
          'ytd-video-owner-renderer yt-formatted-string a'
        );
      }

      if (title.includes(' - ') &&
          (!artist || artist.toLowerCase().includes('topic') || artist.toLowerCase().includes('vevo'))) {
        const parts = title.split(' - ');
        artist = parts[0].trim();
        title = parts.slice(1).join(' - ').trim();
      }
    } else if (hostname.includes('soundcloud.com')) {
      const titleLink = document.querySelector('.playbackSoundBadge__titleLink');
      if (titleLink) {
        const visibleSpan = titleLink.querySelector('span[aria-hidden="true"]');
        title = (visibleSpan?.textContent || '').trim() ||
                (titleLink.getAttribute('title') || '').trim() ||
                titleLink.textContent.replace(/^current track:\s*/i, '').trim();
        const href = titleLink.getAttribute('href');
        if (href) {
          try {
            url = new URL(href, window.location.origin).href;
          } catch (_) {}
        }
      }

      const artistLink = document.querySelector('.playbackSoundBadge__lightLink');
      if (artistLink) {
        artist = (artistLink.getAttribute('title') || '').trim() ||
                 artistLink.textContent.trim();
      }

      const ms = navigator.mediaSession?.metadata;
      if (!title && ms?.title) {
        title = ms.title.trim();
      }
      if (!artist && ms?.artist) {
        artist = ms.artist.trim();
      }
      if (!album && ms?.album) {
        album = ms.album.trim();
      }
    }

    return { title, artist, album, url };
  }

  function queryImgSrc(...selectors) {
    for (const sel of selectors) {
      const img = document.querySelector(sel);
      const src = img && (img.currentSrc || img.src);
      if (src && !src.startsWith('data:') && !src.startsWith('blob:')) return src;
    }
    return '';
  }

  // YT Music serves tiny 60px thumbs (…=w60-h60-l90-rj); ask for a bigger one.
  function upscaleThumb(src) {
    if (typeof src !== 'string') return src;
    return src.replace(/=w\d+-h\d+(-l\d+-rj)?/, '=w540-h540-l90-rj');
  }

  // SoundCloud badge artwork defaults to -t50x50 or -large; request 500x500 when present.
  function upscaleSoundCloudArt(src) {
    if (typeof src !== 'string') return src;
    return src.replace(/-(?:t50x50|t120x120|t200x200|large)\.(jpg|jpeg|png|webp)(\?|$)/i, '-t500x500.$1$2');
  }

  // Album cover, in priority order:
  // 1) Media Session artwork (the player's own art — Spotify, YT Music, YouTube, SoundCloud)
  // 2) The player bar's cover <img> / background-image per site
  // 3) YouTube video thumbnail (no album art exists for plain videos)
  function scrapeCover(media = null) {
    try {
      const art = navigator.mediaSession && navigator.mediaSession.metadata && navigator.mediaSession.metadata.artwork;
      if (art && art.length) {
        const sorted = [...art].sort((a, b) => {
          const pa = parseInt(String(a.sizes || '0x0').split('x')[0], 10) || 0;
          const pb = parseInt(String(b.sizes || '0x0').split('x')[0], 10) || 0;
          return pb - pa;
        });
        if (sorted[0] && sorted[0].src) {
          const src = sorted[0].src;
          return src.includes('sndcdn.com') ? upscaleSoundCloudArt(src) : src;
        }
      }
    } catch (_) {}
    // The video element's poster is the video thumbnail — reliable on YouTube
    // / YT Music even when Media Session and the player-bar img both miss.
    try {
      const m = media || getMediaElement();
      if (m && m.poster && !m.poster.startsWith('data:')) return m.poster;
    } catch (_) {}
    const host = window.location.hostname;
    if (host.includes('open.spotify.com')) {
      return queryImgSrc(
        '[data-testid="cover-art-image"]',
        '[data-testid="now-playing-widget"] img[src*="scdn.co"]',
        '[data-testid="now-playing-widget"] img'
      );
    }
    if (host.includes('music.youtube.com')) {
      const dom = queryImgSrc(
        'ytmusic-player-bar yt-img-shadow#thumbnail img',
        'ytmusic-player-bar #thumbnail img',
        'ytmusic-player-bar img[src*="googleusercontent.com"]',
        '#song-image img',
        'ytmusic-player-bar img'
      );
      if (dom) return upscaleThumb(dom);
      // No DOM art — fall through to the ?v= video thumbnail below.
    }
    if (host.includes('soundcloud.com')) {
      const selectors = [
        '.playbackSoundBadge__avatar .sc-artwork',
        '.playbackSoundBadge .sc-artwork',
        '.playbackSoundBadge .image__full',
        '.playbackSoundBadge span[style*="background-image"]'
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const bg = el.style?.backgroundImage || getComputedStyle(el).backgroundImage || '';
        const match = bg.match(/url\(["']?([^"')]+)["']?\)/i);
        if (match && match[1] && !match[1].startsWith('data:') && !match[1].startsWith('blob:')) {
          return upscaleSoundCloudArt(match[1]);
        }
      }
      return '';
    }
    try {
      const id = new URLSearchParams(window.location.search).get('v');
      if (id) return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    } catch (_) {}
    return '';
  }


  // ════════════════════════════════════════════════════════════════════════
  // MODERN 4-WAY RESIZABLE ALWAYS-ON-TOP LYRICS (DOCUMENT PICTURE-IN-PICTURE)
  // ════════════════════════════════════════════════════════════════════════

  const PIP_CSS = `
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    html, body {
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      text-rendering: optimizeLegibility;
      user-select: none;
      color: #ffffff;
      background: #121215;
    }

    /* Atmospheric ambient backdrop behind the frosted glass surface */
    .pip-shell {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background:
        radial-gradient(110% 95% at 15% 10%, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0) 60%),
        radial-gradient(100% 90% at 88% 92%, rgba(212, 212, 216, 0.10) 0%, rgba(212, 212, 216, 0) 62%),
        linear-gradient(160deg, #1b1b20 0%, #111114 55%, #0c0c0f 100%);
    }

    .pip-bg-art {
      position: absolute;
      inset: -24px;
      background-size: cover;
      background-position: center;
      filter: blur(34px) saturate(160%) brightness(0.46);
      transform: scale(1.18);
      opacity: 0;
      transition: opacity 0.45s ease;
      pointer-events: none;
      z-index: 0;
    }

    .pip-bg-art.has-art {
      opacity: 1;
    }

    /* Frosted glassmorphism layer — matches the floating panel's lyrics card */
    .lyrics-stage {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: clamp(8px, 8vh, 22px) clamp(14px, 5vw, 32px);
      gap: clamp(4px, 2.6vh, 10px);
      background: linear-gradient(
        180deg,
        rgba(255, 255, 255, 0.14) 0%,
        rgba(255, 255, 255, 0.08) 100%
      );
      backdrop-filter: blur(24px) saturate(160%);
      -webkit-backdrop-filter: blur(24px) saturate(160%);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.36),
        inset 0 0 0 1px rgba(255, 255, 255, 0.20);
      transition: opacity 0.25s ease;
    }

    .lyrics-stage.is-paused .lyric-active:not(.is-muted) {
      opacity: 0.78;
    }

    /* Previous lyric line (matches floating panel .lyric-line.previous) */
    .lyric-prev {
      display: -webkit-box;
      max-width: 92%;
      font-size: clamp(11px, min(3.1vw, 8.2vh), 14px);
      font-weight: 450;
      line-height: 1.4;
      letter-spacing: -0.005em;
      color: rgba(255, 255, 255, 0.5);
      opacity: 0.78;
      text-wrap: balance;
      overflow-wrap: anywhere;
      word-break: break-word;
      overflow: hidden;
      -webkit-line-clamp: 1;
      -webkit-box-orient: vertical;
      will-change: transform, opacity;
    }

    .lyric-prev:empty {
      display: none !important;
    }

    /* Active lyric line — bold white with soft shadow, no box (matches panel-mode .lyric-line.active) */
    .lyric-active {
      max-width: 96%;
      font-size: clamp(14.5px, min(4.6vw, 15vh), 25px);
      font-weight: 800;
      line-height: 1.35;
      letter-spacing: -0.02em;
      color: #ffffff;
      text-shadow: 0 1px 10px rgba(0, 0, 0, 0.45);
      text-wrap: balance;
      overflow-wrap: anywhere;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      transition: opacity 0.22s ease, color 0.22s ease;
      will-change: transform, opacity, filter;
    }

    .lyric-active.is-muted {
      font-weight: 600;
      color: rgba(255, 255, 255, 0.65);
      text-shadow: 0 1px 8px rgba(0, 0, 0, 0.35);
    }

    /* Translated meaning line directly beneath active lyric (matches .lyric-translation) */
    .lyric-trans {
      max-width: 92%;
      margin-top: 2px;
      padding-top: 5px;
      border-top: 1px solid rgba(255, 255, 255, 0.16);
      font-size: clamp(11px, min(3.4vw, 10vh), 16px);
      font-weight: 450;
      line-height: 1.38;
      letter-spacing: -0.005em;
      color: rgba(255, 255, 255, 0.72);
      text-shadow: 0 1px 6px rgba(0, 0, 0, 0.35);
      text-wrap: balance;
      overflow-wrap: anywhere;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      will-change: transform, opacity;
    }

    .lyric-trans:empty {
      display: none;
    }

    /* Next lyric line (matches floating panel .lyric-line.next) */
    .lyric-next {
      max-width: 92%;
      font-size: clamp(11px, min(3.1vw, 8.2vh), 14px);
      font-weight: 450;
      line-height: 1.4;
      letter-spacing: -0.005em;
      color: rgba(255, 255, 255, 0.5);
      opacity: 0.78;
      text-wrap: balance;
      overflow-wrap: anywhere;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 1;
      -webkit-box-orient: vertical;
      overflow: hidden;
      will-change: transform, opacity;
    }

    .lyric-next:empty {
      display: none;
    }

    /* Compact height: keep Active + Next (or Active + Translation) crisp without crowding */
    @media (max-height: 122px) {
      .lyric-prev {
        display: none !important;
      }
      .lyrics-stage.has-translation .lyric-next {
        display: none;
      }
    }

    /* Ultra-short strip mode (resized very thin vertically) */
    @media (max-height: 82px) {
      .lyrics-stage {
        padding: 4px clamp(12px, 4.5vw, 28px);
        gap: 0;
      }
      .lyric-active {
        -webkit-line-clamp: 2;
      }
      .lyric-trans,
      .lyric-next {
        display: none !important;
      }
    }

    /* Tall mode: allow more wrapped lines when user drags window taller */
    @media (min-height: 185px) {
      .lyric-active {
        -webkit-line-clamp: 4;
      }
      .lyric-trans {
        -webkit-line-clamp: 3;
      }
      .lyric-next {
        -webkit-line-clamp: 2;
      }
    }
  `;

  function isPiPOpen() {
    return !!(pipWindow && !pipWindow.closed);
  }

  function createSvgIcon(doc, pathData) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 256 256');
    svg.setAttribute('fill', 'currentColor');
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', pathData);
    svg.appendChild(path);
    return svg;
  }

  function buildPiPDom(win) {
    const doc = win.document;
    doc.title = 'Vireo';

    // Optional Google Font enhancement in separate <link> so strict CSP never affects PIP_CSS
    try {
      const fontLink = doc.createElement('link');
      fontLink.rel = 'stylesheet';
      fontLink.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap';
      doc.head.appendChild(fontLink);
    } catch (_) {}

    const styleEl = doc.createElement('style');
    styleEl.textContent = PIP_CSS;
    doc.head.appendChild(styleEl);

    doc.body.textContent = '';

    const shell = doc.createElement('div');
    shell.className = 'pip-shell';

    const bgArt = doc.createElement('div');
    bgArt.className = 'pip-bg-art';

    const stage = doc.createElement('main');
    stage.className = 'lyrics-stage';

    const prevLine = doc.createElement('div');
    prevLine.className = 'lyric-prev';

    const activeLine = doc.createElement('div');
    activeLine.className = 'lyric-active is-muted';
    activeLine.textContent = 'Preparing lyrics...';

    const transLine = doc.createElement('div');
    transLine.className = 'lyric-trans';

    const nextLine = doc.createElement('div');
    nextLine.className = 'lyric-next';

    stage.appendChild(prevLine);
    stage.appendChild(activeLine);
    stage.appendChild(transLine);
    stage.appendChild(nextLine);
    shell.appendChild(bgArt);
    shell.appendChild(stage);
    doc.body.appendChild(shell);

    pipEls = {
      bgArt,
      stage,
      prevLine,
      activeLine,
      transLine,
      nextLine
    };

    lastRenderedPrev = null;
    lastRenderedActive = null;
    lastRenderedTrans = null;
    lastRenderedNext = null;
    lastRenderedMuted = null;
    lastRenderedPaused = null;
    lastRenderedCover = null;
  }

  function computeCurrentPiPLines() {
    const media = getMediaElement();
    const { title, artist } = scrapeMetadata();
    const cover = scrapeCover(media);
    const timing = scrapePlaybackTiming(media);

    const currentSongKey = title ? `${title}\u0000${artist || ''}` : '';
    const stateMatchesSong = cachedLyricsState && cachedLyricsState.songKey === currentSongKey;
    const paused = !!timing.paused;

    if (!title) {
      return { prev: '', active: 'Play a song to display lyrics', trans: '', next: '', muted: true, paused: false, cover: '' };
    }
    if (!stateMatchesSong || cachedLyricsState.loading) {
      return { prev: '', active: 'Searching for lyrics...', trans: '', next: '', muted: true, paused, cover };
    }
    if (cachedLyricsState.notFound) {
      return { prev: '', active: 'Lyrics not available', trans: '', next: '', muted: true, paused, cover };
    }
    if (cachedLyricsState.instrumental) {
      return { prev: '', active: '♪ Instrumental ♪', trans: '', next: '', muted: true, paused, cover };
    }
    if (cachedLyricsState.syncedLyrics && cachedTimedLines.length > 0) {
      let idx = -1;
      for (let i = 0; i < cachedTimedLines.length; i++) {
        if (cachedTimedLines[i].time <= timing.position) {
          idx = i;
        } else {
          break;
        }
      }
      if (idx === -1) {
        return {
          prev: '',
          active: '♪ · · · ♪',
          trans: '',
          next: cachedTimedLines[0]?.text || '',
          muted: true,
          paused,
          cover
        };
      }
      const transLines = cachedLyricsState.translatedLines || [];
      return {
        prev: idx > 0 ? cachedTimedLines[idx - 1].text : '',
        active: cachedTimedLines[idx].text,
        trans: cachedTimedLines[idx].translation || transLines[idx] || '',
        next: cachedTimedLines[idx + 1]?.text || '',
        muted: false,
        paused,
        cover
      };
    }
    if (cachedLyricsState.plainLyrics) {
      const idx = typeof cachedActiveLyric?.index === 'number' ? cachedActiveLyric.index : 0;
      const lines = cachedLyricsState.allLines || [];
      const transLines = cachedLyricsState.translatedLines || [];
      return {
        prev: idx > 0 ? (lines[idx - 1] || '') : '',
        active: cachedActiveLyric?.text || lines[0] || 'Loading lyrics...',
        trans: cachedActiveLyric?.translation || transLines[idx] || '',
        next: lines[idx + 1] || '',
        muted: false,
        paused,
        cover
      };
    }
    return { prev: '', active: 'Preparing sync...', trans: '', next: '', muted: true, paused, cover };
  }

  function animateLyricTransition() {
    if (!pipEls) return;
    try {
      pipEls.activeLine.animate(
        [
          { opacity: 0.22, transform: 'translateY(6px) scale(0.985)', filter: 'blur(2px)' },
          { opacity: 1, transform: 'translateY(0) scale(1)', filter: 'blur(0px)' }
        ],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
      if (pipEls.transLine.textContent) {
        pipEls.transLine.animate(
          [
            { opacity: 0.16, transform: 'translateY(5px)' },
            { opacity: 1, transform: 'translateY(0)' }
          ],
          { duration: 235, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      }
      if (pipEls.nextLine.textContent) {
        pipEls.nextLine.animate(
          [
            { opacity: 0.12, transform: 'translateY(5px)' },
            { opacity: 1, transform: 'translateY(0)' }
          ],
          { duration: 230, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      }
      if (pipEls.prevLine.textContent) {
        pipEls.prevLine.animate(
          [
            { opacity: 0.12, transform: 'translateY(4px)' },
            { opacity: 1, transform: 'translateY(0)' }
          ],
          { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      }
    } catch (_) {}
  }

  function renderPiPLyrics() {
    if (!isPiPOpen() || !pipEls) return;

    const { prev, active, trans, next, muted, paused, cover } = computeCurrentPiPLines();

    if (cover !== lastRenderedCover) {
      lastRenderedCover = cover;
      if (pipEls.bgArt) {
        if (cover) {
          const safeUrl = cover.replace(/["\\]/g, '\\$&');
          pipEls.bgArt.style.backgroundImage = `url("${safeUrl}")`;
          pipEls.bgArt.classList.add('has-art');
        } else {
          pipEls.bgArt.style.backgroundImage = '';
          pipEls.bgArt.classList.remove('has-art');
        }
      }
    }

    if (paused !== lastRenderedPaused) {
      lastRenderedPaused = paused;
      pipEls.stage.classList.toggle('is-paused', paused);
    }

    const activeChanged = active !== lastRenderedActive;
    const transChanged = trans !== lastRenderedTrans;
    const prevChanged = prev !== lastRenderedPrev;
    const nextChanged = next !== lastRenderedNext;
    const mutedChanged = muted !== lastRenderedMuted;

    if (!activeChanged && !transChanged && !prevChanged && !nextChanged && !mutedChanged) return;

    const hadPreviousRender = lastRenderedActive !== null;

    lastRenderedPrev = prev;
    lastRenderedActive = active;
    lastRenderedTrans = trans;
    lastRenderedNext = next;
    lastRenderedMuted = muted;

    pipEls.prevLine.textContent = prev;
    pipEls.activeLine.textContent = active;
    pipEls.activeLine.classList.toggle('is-muted', muted);
    pipEls.transLine.textContent = trans;
    pipEls.stage.classList.toggle('has-translation', !!trans);
    pipEls.nextLine.textContent = next;

    if (hadPreviousRender && activeChanged) {
      animateLyricTransition();
    }
  }

  function dismissGesturePrompt() {
    if (gesturePromptTimer) {
      clearTimeout(gesturePromptTimer);
      gesturePromptTimer = null;
    }
    if (gesturePromptEl) {
      gesturePromptEl.remove();
      gesturePromptEl = null;
    }
  }

  function showPinGesturePrompt() {
    dismissGesturePrompt();

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:14px;right:16px;z-index:2147483647;font-family:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .prompt-pill {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 14px;
        border-radius: 14px;
        background: linear-gradient(150deg, rgba(39, 39, 42, 0.78) 0%, rgba(16, 16, 19, 0.92) 100%);
        backdrop-filter: blur(22px) saturate(150%);
        -webkit-backdrop-filter: blur(22px) saturate(150%);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 12px 32px rgba(0, 0, 0, 0.55);
        color: #fafafa;
        cursor: pointer;
        animation: popIn 0.2s cubic-bezier(0.16, 1, 0.3, 1);
        transition: transform 0.15s ease, border-color 0.15s ease;
      }
      .prompt-pill:hover {
        transform: translateY(-1px);
        border-color: rgba(255, 255, 255, 0.26);
      }
      .prompt-icon {
        width: 28px;
        height: 28px;
        border-radius: 9px;
        background: #f4f4f5;
        color: #09090b;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .prompt-icon svg {
        width: 15px;
        height: 15px;
      }
      .prompt-text {
        display: flex;
        flex-direction: column;
        gap: 1px;
      }
      .prompt-title {
        font-size: 12px;
        font-weight: 600;
        letter-spacing: -0.01em;
        color: #fafafa;
      }
      .prompt-sub {
        font-size: 10.5px;
        color: rgba(212, 212, 216, 0.68);
      }
      .prompt-close {
        background: none;
        border: none;
        color: rgba(212, 212, 216, 0.55);
        font-size: 15px;
        line-height: 1;
        padding: 2px 4px;
        cursor: pointer;
        margin-left: 2px;
      }
      .prompt-close:hover {
        color: #ffffff;
      }
      @keyframes popIn {
        from { opacity: 0; transform: translateY(-6px) scale(0.97); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
    `;

    const pill = document.createElement('div');
    pill.className = 'prompt-pill';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'prompt-icon';
    iconWrap.appendChild(createSvgIcon(document, PIN_SVG_PATH));

    const textWrap = document.createElement('div');
    textWrap.className = 'prompt-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'prompt-title';
    titleEl.textContent = 'Click to Pin Lyrics (Always on Top)';
    const subEl = document.createElement('span');
    subEl.className = 'prompt-sub';
    subEl.textContent = 'Freely resize top, bottom, left, and right';
    textWrap.appendChild(titleEl);
    textWrap.appendChild(subEl);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'prompt-close';
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissGesturePrompt();
    });

    pill.appendChild(iconWrap);
    pill.appendChild(textWrap);
    pill.appendChild(closeBtn);

    pill.addEventListener('click', () => {
      dismissGesturePrompt();
      openLyricsPiP();
    });

    shadow.appendChild(style);
    shadow.appendChild(pill);
    document.documentElement.appendChild(host);
    gesturePromptEl = host;

    gesturePromptTimer = setTimeout(dismissGesturePrompt, 12000);
  }

  function closeLyricsPiP() {
    if (pipTickTimer) {
      clearInterval(pipTickTimer);
      pipTickTimer = null;
    }
    if (pipResizeSaveTimer) {
      clearTimeout(pipResizeSaveTimer);
      pipResizeSaveTimer = null;
    }
    if (pipWindow && !pipWindow.closed) {
      try {
        pipWindow.close();
      } catch (_) {}
    }
    pipWindow = null;
    pipEls = null;
    safeSendMessage({ type: 'PIP_STATE_CHANGED', active: false });
  }

  async function openLyricsPiP() {
    dismissGesturePrompt();

    if (isPiPOpen()) {
      renderPiPLyrics();
      return { success: true, active: true };
    }

    if (!('documentPictureInPicture' in window)) {
      return {
        success: false,
        error: 'Your browser does not support Document Picture-in-Picture.'
      };
    }

    try {
      const { width, height } = clampBounds(cachedPipBounds);
      const win = await window.documentPictureInPicture.requestWindow({
        width,
        height,
        disallowReturnToOpener: true
      });

      pipWindow = win;
      buildPiPDom(win);
      renderPiPLyrics();

      if (pipTickTimer) clearInterval(pipTickTimer);
      pipTickTimer = setInterval(renderPiPLyrics, 100);

      // Persist custom free-resized dimensions (top/bottom/left/right)
      win.addEventListener('resize', () => {
        if (pipResizeSaveTimer) clearTimeout(pipResizeSaveTimer);
        pipResizeSaveTimer = setTimeout(() => {
          if (!win.closed && win.innerWidth > 0 && win.innerHeight > 0) {
            const nextBounds = clampBounds({
              width: win.innerWidth,
              height: win.innerHeight
            });
            cachedPipBounds = nextBounds;
            try {
              chrome.storage?.local?.set({ pipBounds: nextBounds });
            } catch (_) {}
          }
        }, 250);
      });

      win.addEventListener('pagehide', () => {
        if (pipTickTimer) {
          clearInterval(pipTickTimer);
          pipTickTimer = null;
        }
        if (pipResizeSaveTimer) {
          clearTimeout(pipResizeSaveTimer);
          pipResizeSaveTimer = null;
        }
        pipWindow = null;
        pipEls = null;
        safeSendMessage({ type: 'PIP_STATE_CHANGED', active: false });
      });

      safeSendMessage({ type: 'PIP_STATE_CHANGED', active: true });
      return { success: true, active: true };
    } catch (err) {
      const msg = err ? String(err.message || '') : '';
      if (
        (err && err.name === 'NotAllowedError') ||
        msg.toLowerCase().includes('user gesture') ||
        msg.toLowerCase().includes('user activation')
      ) {
        showPinGesturePrompt();
        return { success: false, needsGesture: true };
      }
      return { success: false, error: msg || 'Failed to open pinned lyrics window.' };
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  // FLOATING PANEL (Panel Melayang) — the full popup UI in an in-page window
  // ════════════════════════════════════════════════════════════════════════
  // v30 — the floating panel is 3 separate iframes (header / main / lyrics),
  // each one a glass card (mockup .glass) blurring the host page behind
  // itself. There is NO outer container: the gaps between the iframes show
  // the SHARP page, as in the mockup. Each iframe loads the same popup page
  // with a `part` query param; popup.js shows only that slice and reports
  // its height back (PANEL_HEIGHT) so the iframe element is sized to the
  // card. Toggled by the toolbar icon in panel mode (background.js
  // onClicked); on non-music tabs the background injects this content
  // script first, then toggles.
  const PANEL_WIDTH = 420;
  const PANEL_MIN_VISIBLE = 40; // drag clamp: keep at least this much on screen
  // First-paint heights (px) before the iframes report their real heights.
  const PANEL_PART_HEIGHTS = { header: 54, main: 250, lyrics: 180 };
  const PANEL_PARTS = ['header', 'main', 'lyrics'];
  let panelHost = null;
  let panelOpen = false;
  let panelTabIsDashboard = true;
  let panelDrag = null;
  let panelFrames = {}; // part -> iframe element
  let panelCards = {};  // part -> glass wrapper div
  let panelHeights = {}; // part -> last applied height (px)
  let panelReady = {};  // part -> true after initial height applied (enables transitions)
  let frameShrinkTimers = {}; // part -> timeout id for deferred iframe shrink
  let lyricsHideTimer = null;

  // Each card wrapper (.ls-card) holds a static ::before glass backdrop
  // (mockup .glass: fill 0.12, blur 24px, border 0.30, radius 18px, shadow)
  // while the cross-process <iframe> sits cleanly on top with a transparent
  // background and NO backdrop-filter of its own. Keeping backdrop-filter off
  // the OOPIF <iframe> avoids Chromium/Edge's partial-damage tile seam that
  // blinked across the lyrics card during playback repaints.
  const PANEL_CSS = `
    .ls-wrap { position: relative; width: 420px; display: flex; flex-direction: column; gap: 12px; isolation: isolate; pointer-events: none; }
    .ls-card {
      position: relative;
      width: 420px;
      isolation: isolate;
      pointer-events: auto;
    }
    /* Dynamic Island-style smooth morphing (enabled after initial paint so first open never wobbles). */
    .ls-card--ready[data-part="main"] {
      transition: height 0.38s cubic-bezier(0.32, 0.72, 0, 1);
    }
    .ls-card--ready[data-part="lyrics"] {
      transition:
        height 0.38s cubic-bezier(0.32, 0.72, 0, 1),
        margin-top 0.38s cubic-bezier(0.32, 0.72, 0, 1),
        transform 0.38s cubic-bezier(0.32, 0.72, 0, 1);
    }
    /* Keep main above BOTH header and lyrics so main's frequent repaints
       (progress bar, tab hover, height morph) never sit behind either sibling's
       backdrop-filter. Compact shadows ensure header/lyrics never bleed into main. */
    .ls-card[data-part="main"] { z-index: 3; }
    .ls-card[data-part="lyrics"] { z-index: 2; }
    .ls-card[data-part="header"] { z-index: 1; }
    .ls-card::before {
      content: '';
      position: absolute;
      inset: -1px;
      box-sizing: border-box;
      border: 1px solid rgba(255, 255, 255, 0.24);
      border-top-color: rgba(255, 255, 255, 0.42);
      border-radius: 18px;
      background: rgba(255, 255, 255, 0.12);
      backdrop-filter: blur(24px) saturate(160%);
      -webkit-backdrop-filter: blur(24px) saturate(160%);
      box-shadow: 0 4px 10px -2px rgba(0, 0, 0, 0.40);
      pointer-events: none;
      z-index: 0;
    }
    .ls-card[data-part="header"]::before {
      box-shadow: 0 2px 6px -1px rgba(0, 0, 0, 0.35);
    }
    .ls-card[data-part="lyrics"]::before {
      box-shadow: 0 4px 8px -2px rgba(0, 0, 0, 0.38);
    }
    /* NEVER put opacity < 1 on .ls-card[data-part="lyrics"] itself! In Chromium,
       opacity < 1 creates a Backdrop Root that disables ::before's backdrop-filter
       until opacity reaches 1 (causing transparent -> sudden blur pop). Instead,
       collapse height/margin while keeping ::before at full blur(24px) and fade
       only the sibling .ls-viewport text. */
    .ls-card[data-part="lyrics"] .ls-viewport {
      transition: opacity 0.24s ease-out 0.08s;
    }
    .ls-card[data-part="lyrics"].ls-lyrics--hidden {
      height: 0px !important;
      margin-top: -12px;
      transform: translateY(10px);
      pointer-events: none;
      transition:
        height 0.32s cubic-bezier(0.32, 0.72, 0, 1),
        margin-top 0.32s cubic-bezier(0.32, 0.72, 0, 1),
        transform 0.32s cubic-bezier(0.32, 0.72, 0, 1);
    }
    .ls-card[data-part="lyrics"].ls-lyrics--hidden::before {
      inset: 0;
      border-color: transparent;
      box-shadow: none;
      transition: border-color 0.12s ease-out 0.2s, box-shadow 0.12s ease-out 0.2s;
    }
    .ls-card[data-part="lyrics"].ls-lyrics--hidden .ls-viewport {
      opacity: 0;
      transition: opacity 0.14s ease-out 0s;
    }
    .ls-viewport {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 100%;
      overflow: hidden;
      border-radius: 17px;
    }
    .ls-frame {
      display: block;
      width: 100%;
      border: 0;
      background: transparent;
    }
    .ls-corner { position: absolute; top: -11px; width: 28px; height: 28px; border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.35); background: rgba(20, 20, 20, 0.75);
      color: #fff; font-size: 13px; line-height: 1; cursor: pointer; z-index: 10; pointer-events: auto;
      display: flex; align-items: center; justify-content: center; padding: 0;
      font-family: Inter, -apple-system, "Segoe UI", sans-serif; }
    .ls-corner:hover { background: rgba(20, 20, 20, 0.9); }
    .ls-close { right: -11px; }
    .ls-drag { left: -11px; cursor: grab; font-size: 11px; letter-spacing: 1px; }
    .ls-drag:active { cursor: grabbing; }
  `;

  // Messages posted by the panel iframes (popup.js): PANEL_HEIGHT resizes
  // a card wrapper to its content; PANEL_TAB hides the lyrics card unless
  // the main iframe is on the dashboard tab. The source must be one of our
  // iframes (a page script could otherwise resize them).
  function applyCardHeight(part, rawHeight) {
    const target = panelCards[part];
    const frame = panelFrames[part];
    const nextH = Number.isFinite(rawHeight) ? Math.ceil(rawHeight) : 0;
    if (!target || nextH <= 0) return;

    const firstReport = !panelReady[part];
    const prevH = panelHeights[part] || 0;
    if (prevH === nextH && !firstReport) return;

    panelHeights[part] = nextH;

    if (frameShrinkTimers[part]) {
      clearTimeout(frameShrinkTimers[part]);
      delete frameShrinkTimers[part];
    }

    if (firstReport || nextH >= prevH || !frame) {
      // Growing (or first paint): resize OOPIF once immediately so .ls-viewport
      // reveals the full incoming content as .ls-card glides open.
      if (frame) frame.style.height = nextH + 'px';
      target.style.height = nextH + 'px';
    } else {
      // Shrinking: keep the OOPIF at the taller height while .ls-card closes so
      // outgoing cross-fading content is clipped smoothly instead of flashing empty.
      target.style.height = nextH + 'px';
      frameShrinkTimers[part] = setTimeout(() => {
        if (panelFrames[part] === frame) {
          frame.style.height = nextH + 'px';
        }
        delete frameShrinkTimers[part];
      }, 400);
    }

    if (firstReport) {
      panelReady[part] = true;
      requestAnimationFrame(() => {
        if (panelCards[part] === target) {
          target.classList.add('ls-card--ready');
        }
      });
    }
  }

  function onPanelMessage(event) {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type !== 'PANEL_HEIGHT' && data.type !== 'PANEL_TAB') return;
    const fromOurFrame = Object.values(panelFrames).some((f) => f.contentWindow === event.source);
    if (!fromOurFrame) return;
    if (data.type === 'PANEL_HEIGHT') {
      applyCardHeight(data.part, data.height);
    } else if (data.type === 'PANEL_TAB') {
      if (lyricsHideTimer) {
        clearTimeout(lyricsHideTimer);
        lyricsHideTimer = null;
      }

      const lyricsCard = panelCards.lyrics;
      const showLyrics = data.tab === 'tab-dashboard';
      panelTabIsDashboard = showLyrics;
      try {
        panelFrames.lyrics?.contentWindow?.postMessage(
          { type: 'PANEL_VISIBILITY', visible: panelOpen && showLyrics },
          '*'
        );
      } catch (_) {}

      if (showLyrics && lyricsCard) {
        const targetLyricsH = panelHeights.lyrics || PANEL_PART_HEIGHTS.lyrics;
        lyricsCard.style.height = targetLyricsH + 'px';
        if (lyricsCard.style.display === 'none') {
          lyricsCard.classList.add('ls-lyrics--hidden');
          lyricsCard.style.display = '';
          // Commit 0px collapsed height beneath main's current height before
          // main shrinks and lyrics expands smoothly with full blur(24px).
          void lyricsCard.offsetHeight;
        }
        if (Number.isFinite(data.height) && data.height > 0) {
          applyCardHeight('main', data.height);
        }
        lyricsCard.classList.remove('ls-lyrics--hidden');
      } else {
        if (Number.isFinite(data.height) && data.height > 0) {
          applyCardHeight('main', data.height);
        }
        if (lyricsCard && lyricsCard.style.display !== 'none') {
          lyricsCard.classList.add('ls-lyrics--hidden');
          lyricsHideTimer = setTimeout(() => {
            if (panelCards.lyrics === lyricsCard) {
              lyricsCard.style.display = 'none';
            }
            lyricsHideTimer = null;
          }, 340);
        }
      }
    }
  }

  function applyPanelBounds(host) {
    if (
      cachedPanelBounds &&
      Number.isFinite(cachedPanelBounds.left) &&
      Number.isFinite(cachedPanelBounds.top)
    ) {
      host.style.left = Math.max(0, Math.min(window.innerWidth - 100, Math.round(cachedPanelBounds.left))) + 'px';
      host.style.top = Math.max(0, Math.min(window.innerHeight - 60, Math.round(cachedPanelBounds.top))) + 'px';
      host.style.right = 'auto';
    } else {
      host.style.top = '12px';
      host.style.right = '12px';
      host.style.left = 'auto';
    }
  }

  function createPanel() {
    if (panelHost) return;
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;';
    applyPanelBounds(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    const wrap = document.createElement('div');
    wrap.className = 'ls-wrap';
    const close = document.createElement('button');
    close.className = 'ls-corner ls-close';
    close.type = 'button';
    close.textContent = '✕';
    close.title = 'Close panel';
    close.addEventListener('click', (e) => { e.stopPropagation(); hidePanel(); });
    const grip = document.createElement('button');
    grip.className = 'ls-corner ls-drag';
    grip.type = 'button';
    grip.textContent = '⠿';
    grip.title = 'Drag to move panel';
    grip.addEventListener('mousedown', onPanelDragStart);
    panelFrames = {};
    panelCards = {};
    panelHeights = {};
    panelReady = {};
    frameShrinkTimers = {};
    if (lyricsHideTimer) {
      clearTimeout(lyricsHideTimer);
      lyricsHideTimer = null;
    }
    for (const part of PANEL_PARTS) {
      const initH = PANEL_PART_HEIGHTS[part];
      const card = document.createElement('div');
      card.className = 'ls-card';
      card.dataset.part = part;
      card.style.height = initH + 'px';
      panelHeights[part] = initH;

      const viewport = document.createElement('div');
      viewport.className = 'ls-viewport';

      const frame = document.createElement('iframe');
      frame.className = 'ls-frame';
      frame.dataset.part = part;
      frame.style.height = initH + 'px';
      frame.src = chrome.runtime.getURL(`popup/popup.html?panel=1&part=${part}`);
      frame.addEventListener('load', () => {
        const visible = part === 'lyrics' ? (panelOpen && panelTabIsDashboard) : panelOpen;
        if (!visible) {
          try {
            frame.contentWindow?.postMessage({ type: 'PANEL_VISIBILITY', visible: false }, '*');
          } catch (_) {}
        }
      });

      viewport.appendChild(frame);
      card.appendChild(viewport);
      wrap.appendChild(card);
      panelCards[part] = card;
      panelFrames[part] = frame;
    }
    wrap.appendChild(close);
    wrap.appendChild(grip);
    shadow.appendChild(style);
    shadow.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);
    panelHost = host;
    panelTabIsDashboard = true;
    window.addEventListener('message', onPanelMessage);
  }

  function notifyPanelVisibility(visible) {
    for (const [part, frame] of Object.entries(panelFrames)) {
      const partVisible = part === 'lyrics' ? (visible && panelTabIsDashboard) : visible;
      try {
        frame.contentWindow?.postMessage({ type: 'PANEL_VISIBILITY', visible: partVisible }, '*');
      } catch (_) {}
    }
  }

  function togglePanel() {
    const wasCreated = !panelHost;
    if (wasCreated) createPanel();
    panelOpen = !panelOpen;
    panelHost.style.display = panelOpen ? 'block' : 'none';
    if (!wasCreated) notifyPanelVisibility(panelOpen);
    return panelOpen;
  }

  function hidePanel() {
    if (!panelOpen) return;
    panelOpen = false;
    if (panelHost) panelHost.style.display = 'none';
    notifyPanelVisibility(false);
  }

  function destroyPanel() {
    panelOpen = false;
    panelTabIsDashboard = true;
    panelDrag = null;
    window.removeEventListener('message', onPanelMessage);
    for (const id of Object.values(frameShrinkTimers)) clearTimeout(id);
    frameShrinkTimers = {};
    if (lyricsHideTimer) {
      clearTimeout(lyricsHideTimer);
      lyricsHideTimer = null;
    }
    panelFrames = {};
    panelCards = {};
    panelHeights = {};
    panelReady = {};
    if (panelHost) {
      panelHost.remove();
      panelHost = null;
    }
  }

  function onPanelDragStart(e) {
    if (e.button !== 0 || !panelHost) return;
    const rect = panelHost.getBoundingClientRect();
    // Switch from right-anchored to explicit left/top on first drag.
    panelHost.style.left = rect.left + 'px';
    panelHost.style.top = rect.top + 'px';
    panelHost.style.right = 'auto';
    panelDrag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    document.addEventListener('mousemove', onPanelDragMove);
    document.addEventListener('mouseup', onPanelDragEnd, { once: true });
    e.preventDefault();
  }

  function onPanelDragMove(e) {
    if (!panelDrag || !panelHost) return;
    const left = Math.max(-PANEL_WIDTH + 80, Math.min(window.innerWidth - 80, e.clientX - panelDrag.dx));
    const top = Math.max(0, Math.min(window.innerHeight - PANEL_MIN_VISIBLE, e.clientY - panelDrag.dy));
    panelHost.style.left = left + 'px';
    panelHost.style.top = top + 'px';
  }

  function onPanelDragEnd() {
    document.removeEventListener('mousemove', onPanelDragMove);
    if (panelDrag && panelHost) {
      const rect = panelHost.getBoundingClientRect();
      cachedPanelBounds = { left: Math.round(rect.left), top: Math.round(rect.top) };
      try { chrome.storage?.local?.set({ panelBounds: cachedPanelBounds }); } catch (_) {}
    }
    panelDrag = null;
  }

  // ════════════════════════════════════════════════════════════════════════
  // LIFECYCLE & RUNTIME MESSAGING
  // ════════════════════════════════════════════════════════════════════════

  function cleanup() {
    dismissGesturePrompt();
    destroyPanel();
    closeLyricsPiP();
    if (pollIntervalId) {
      clearInterval(pollIntervalId);
      pollIntervalId = null;
    }
    try {
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
    } catch (_) {}
    try {
      chrome.runtime?.onMessage?.removeListener(onRuntimeMessage);
    } catch (_) {}
    document.removeEventListener('play', onMediaStateEvent, true);
    document.removeEventListener('pause', onMediaStateEvent, true);
    document.removeEventListener('seeked', onMediaStateEvent, true);
    document.removeEventListener('loadedmetadata', onMediaStateEvent, true);
    document.removeEventListener('timeupdate', onTimeUpdateEvent, true);
    window.removeEventListener('pagehide', onPageHide);
  }

  window.__lyricSyncCleanup = cleanup;

  function safeSendMessage(payload) {
    if (!chrome.runtime?.id) {
      cleanup();
      return;
    }
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch (_) {
      cleanup();
    }
  }

  function updateState(force = false) {
    if (!chrome.runtime?.id) {
      cleanup();
      return;
    }

    const { title, artist, album, url } = scrapeMetadata();
    const source = detectSource();
    const trackUrl = url || window.location.href;

    if (!title) {
      if (lastState.title) {
        lastState = { source: '', title: '', artist: '', album: '', position: 0, duration: 0, paused: true, timestamp: 0, cover: '', url: '' };
        safeSendMessage({ type: 'PLAYER_STOPPED' });
      }
      return;
    }

    const media = getMediaElement();
    const timing = scrapePlaybackTiming(media);
    if (timing.isAd) return;

    const cover = scrapeCover(media);

    const paused = timing.paused;
    let position = timing.position;
    const duration = timing.duration;
    const now = Date.now();

    const titleChanged = title !== lastState.title || artist !== lastState.artist;
    const coverChanged = cover !== (lastState.cover || '');
    const metaChanged = album !== (lastState.album || '') || trackUrl !== (lastState.url || '') || source !== (lastState.source || '');

    if (titleChanged && lastState.title) {
      const stillShowingOldEnd = duration > 0 && position > duration - 2500 && position > 10000;
      const unchangedFromOldTrack = lastState.position > 10000 && Math.abs(position - lastState.position) < 1200;
      if (stillShowingOldEnd || unchangedFromOldTrack) {
        position = 0;
      }
    }

    const pausedChanged = paused !== lastState.paused;
    const durationChanged = duration > 0 && Math.abs(duration - lastState.duration) > 2000;

    let drifted = false;
    if (!titleChanged && lastState.timestamp > 0) {
      if (paused) {
        if (Math.abs(position - lastState.position) > 1000) drifted = true;
      } else {
        const expectedPosition = lastState.position + (now - lastState.timestamp);
        if (Math.abs(position - expectedPosition) > 1000) drifted = true;
      }
    }

    const shouldUpdate =
      force ||
      titleChanged ||
      coverChanged ||
      metaChanged ||
      pausedChanged ||
      durationChanged ||
      drifted ||
      (!paused && (now - lastState.timestamp >= 1500));

    if (shouldUpdate) {
      lastState = { source, title, artist, album, position, duration, paused, timestamp: now, cover, url: trackUrl };

      safeSendMessage({
        type: 'PLAYER_STATE',
        state: {
          source,
          title,
          artist,
          album,
          position,
          duration,
          paused,
          cover,
          url: trackUrl,
          domain: window.location.hostname,
          tabId: null
        }
      });
    }
  }

  // Search open shadow roots (YT Music's player-bar buttons live inside
  // shadow DOM, where plain querySelector cannot see them — that is why
  // next/previous/pause silently did nothing).
  function queryShadow(selector, root, depth) {
    if (depth > 3) return null;
    let hosts = [];
    try { hosts = Array.from(root.querySelectorAll('*')); } catch (_) {}
    for (const host of hosts) {
      if (!host.shadowRoot) continue;
      let el = null;
      try { el = host.shadowRoot.querySelector(selector); } catch (_) {}
      if (el) return el;
      el = queryShadow(selector, host.shadowRoot, depth + 1);
      if (el) return el;
    }
    return null;
  }

  function clickDeep(...selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) { el.click(); return true; }
    }
    for (const sel of selectors) {
      const simple = sel.trim().split(/\s+/).pop();
      const el = queryShadow(simple, document, 0);
      if (el) { el.click(); return true; }
    }
    return false;
  }

  // Last resort: the player's own keyboard shortcuts (Shift+N next,
  // Shift+P previous, K play/pause). Never while the user is typing.
  function sendPlayerKey(key, shift) {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return false;
    const target = document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== 'function') return false;
    const init = { key, shiftKey: !!shift, bubbles: true, cancelable: true };
    try { init.keyCode = key === 'k' ? 75 : (key === 'N' ? 78 : 80); } catch (_) {}
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
  }

  // Real playback control for the site's own player.
  // Per action: (1) the media element itself, (2) the site's own buttons
  function seekViaProgressBar(selectors, pct) {
    const clamped = Math.max(0, Math.min(1, pct));
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0) continue;
        const clientX = rect.left + clamped * rect.width;
        const clientY = rect.top + rect.height / 2;
        const opts = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0, buttons: 1 };
        el.dispatchEvent(new PointerEvent('pointerdown', opts));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 }));
        return true;
      } catch (_) {}
    }
    return false;
  }

  // (light DOM, then shadow DOM), (3) the player's keyboard shortcuts.
  function handleMediaControl(action, payload) {
    const media = getMediaElement();
    let done = false;
    if (action === 'toggle') {
      if (media) {
        if (media.paused || media.ended) media.play().catch(() => {});
        else media.pause();
        done = true;
      } else {
        done = clickDeep(
          '[data-testid="control-button-playpause"]',
          'ytmusic-player-bar .play-pause-button',
          '.play-pause-button',
          '.ytp-play-button',
          '.playControl'
        ) || sendPlayerKey('k', false);
      }
    } else if (action === 'next') {
      done = clickDeep(
        '[data-testid="control-button-skip-forward"]',
        'ytmusic-player-bar .next-button',
        '.next-button',
        '.ytp-next-button',
        '.skipControl__next'
      ) || sendPlayerKey('N', true);
    } else if (action === 'previous') {
      if (media && media.currentTime > 3) {
        media.currentTime = 0;
        done = true;
      } else {
        done = clickDeep(
          '[data-testid="control-button-skip-back"]',
          'ytmusic-player-bar .previous-button',
          '.previous-button',
          '.ytp-prev-button',
          '.skipControl__previous'
        ) || sendPlayerKey('P', true);
      }
    } else if (action === 'seek') {
      const targetMs = Number(payload && payload.positionMs);
      if (Number.isFinite(targetMs) && targetMs >= 0) {
        const timing = scrapePlaybackTiming(media);
        const targetSec = targetMs / 1000;
        const pct = timing.duration > 0 ? targetMs / timing.duration : 0;

        if (media && Number.isFinite(media.currentTime)) {
          // Account for any YouTube Music MSE timeline offset vs visible player bar
          const mediaPosMs = media.currentTime * 1000;
          const mseOffsetSec = (timing.duration > 0 && Math.abs(mediaPosMs - timing.position) > 2500)
            ? (mediaPosMs - timing.position) / 1000
            : 0;
          const maxSec = Number.isFinite(media.duration) && media.duration > 0
            ? Math.max(0, media.duration - 0.1)
            : targetSec + mseOffsetSec;
          media.currentTime = Math.max(0, Math.min(maxSec, targetSec + mseOffsetSec));
          done = true;
        } else if (timing.duration > 0) {
          // Fallback for players without direct <video>/<audio> access (e.g. Spotify Web EME, SoundCloud)
          done = seekViaProgressBar([
            '[data-testid="playback-progressbar"] [data-testid="progress-bar"]',
            '[data-testid="playback-progressbar"]',
            'ytmusic-player-bar #progress-bar #sliderBar',
            'ytmusic-player-bar #progress-bar',
            '.ytp-progress-bar',
            '.playbackTimeline__progressWrapper'
          ], pct);
        }
        setTimeout(() => updateState(true), 120);
      }
    }
    updateState(true);
    return done;
  }

  function onMediaStateEvent() {
    updateState(true);
    if (isPiPOpen()) renderPiPLyrics();
  }

  function onTimeUpdateEvent() {
    const now = Date.now();
    if (now - lastTimeUpdateCheck < 400) return;
    lastTimeUpdateCheck = now;
    updateState(false);
    if (isPiPOpen()) renderPiPLyrics();
  }

  function onPageHide() {
    if (lastState.title) {
      safeSendMessage({ type: 'PLAYER_CLOSED' });
    }
    cleanup();
  }

  if (IS_MEDIA_SITE) {
    document.addEventListener('play', onMediaStateEvent, true);
    document.addEventListener('pause', onMediaStateEvent, true);
    document.addEventListener('seeked', onMediaStateEvent, true);
    document.addEventListener('loadedmetadata', onMediaStateEvent, true);
    document.addEventListener('timeupdate', onTimeUpdateEvent, true);
  }
  window.addEventListener('pagehide', onPageHide);

  // Named (not anonymous) so cleanup() can remove it. A re-injected
  // instance calls the previous instance's cleanup; if this listener is
  // not removed, the zombie keeps answering TOGGLE_PANEL with a panel of
  // its own — one extra panel per re-injection.
  function onRuntimeMessage(message, _sender, sendResponse) {
    if (!message || !message.type) return false;

    if (message.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'MEDIA_CONTROL') {
      const performed = handleMediaControl(message.action, message);
      sendResponse({ ok: true, performed });
      return false;
    }

    if (message.type === 'REQUEST_PLAYER_STATE') {
      if (IS_MEDIA_SITE) updateState(true);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'GET_PIP_STATUS') {
      sendResponse({ active: isPiPOpen() });
      return false;
    }

    if (message.type === 'CLOSE_PIP_LYRICS') {
      closeLyricsPiP();
      sendResponse({ success: true, active: false });
      return false;
    }

    if (message.type === 'OPEN_PIP_LYRICS') {
      openLyricsPiP().then(sendResponse);
      return true;
    }

    if (message.type === 'TOGGLE_PANEL') {
      const open = togglePanel();
      sendResponse({ ok: true, open });
      return false;
    }

    return false;
  }

  try {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
  } catch (_) {}

  initStorageSync();
  if (IS_MEDIA_SITE) {
    updateState(true);
    pollIntervalId = setInterval(() => updateState(false), 500);
  }

  console.log('[Vireo] Content script active on:', window.location.hostname);
})();
