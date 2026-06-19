/**
 * Lyric Sync Content Script
 * Detects song playback and sends state to background service worker.
 */

// Track the state we last sent to the background to avoid redundant messages
let lastState = {
  title: '',
  artist: '',
  position: 0,
  duration: 0,
  paused: true,
  timestamp: 0
};

// Find the active HTML5 video or audio element
function getMediaElement() {
  const elements = Array.from(document.querySelectorAll('video, audio'));
  
  // Return the one that is currently playing if possible
  const playing = elements.find(el => !el.paused && el.currentTime > 0);
  if (playing) return playing;
  
  // Fallback to the one with duration > 0
  return elements.find(el => el.duration > 0) || elements[0];
}

// Scrape song metadata based on current domain
function scrapeMetadata() {
  const hostname = window.location.hostname;
  let title = '';
  let artist = '';

  if (hostname.includes('spotify.com')) {
    // Spotify Web Player
    const titleEl = document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-title"] a') ||
                    document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-link"]') ||
                    document.querySelector('[data-testid="now-playing-widget"] [data-testid="track-info-title"] a') ||
                    document.querySelector('[data-testid="now-playing-widget"] a[href^="/album/"]') ||
                    document.querySelector('[data-testid="now-playing-widget"] a[href^="/track/"]');
    
    const artistEl = document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-artists"]') ||
                     document.querySelector('[data-testid="now-playing-widget"] [data-testid="context-item-info-subtitles"]') ||
                     document.querySelector('[data-testid="now-playing-widget"] [data-testid="track-info-artists"]');

    if (titleEl) {
      title = titleEl.textContent.trim();
    }
    
    if (artistEl) {
      const links = artistEl.querySelectorAll('a[href^="/artist/"]');
      if (links.length > 0) {
        artist = Array.from(links).map(a => a.textContent.trim()).join(', ');
      } else {
        artist = artistEl.textContent.trim();
      }
    }
  } else if (hostname.includes('music.youtube.com')) {
    // YouTube Music
    const titleEl = document.querySelector('ytmusic-player-bar .title');
    const bylineEl = document.querySelector('ytmusic-player-bar .byline');

    if (titleEl) {
      title = titleEl.textContent.trim();
    }

    if (bylineEl) {
      const links = bylineEl.querySelectorAll('a');
      if (links.length > 0) {
        // Filter out links that look like album or year links
        const artistLinks = Array.from(links).filter(link => {
          const href = link.getAttribute('href');
          return href && (href.includes('channel/') || href.includes('browse/UC') || href.includes('artist/'));
        });
        if (artistLinks.length > 0) {
          artist = artistLinks.map(a => a.textContent.trim()).join(', ');
        } else {
          artist = links[0].textContent.trim();
        }
      }
      if (!artist) {
        const text = bylineEl.textContent;
        const parts = text.split(/[•·]/);
        artist = parts[0].trim();
      }
    }
  } else if (hostname.includes('youtube.com')) {
    // YouTube
    const titleEl = document.querySelector('h1.ytd-watch-metadata yt-formatted-string') || 
                    document.querySelector('ytd-video-primary-info-renderer .title yt-formatted-string');
    const ownerEl = document.querySelector('ytd-video-owner-renderer yt-formatted-string a') || 
                    document.querySelector('#upload-info #owner-name a') ||
                    document.querySelector('ytd-channel-name a');

    if (titleEl) {
      title = titleEl.textContent.trim();
    } else {
      title = document.title.replace(/\s*-\s*YouTube$/i, '').trim();
    }

    if (ownerEl) {
      artist = ownerEl.textContent.trim();
    }

    // Often YouTube videos are named "Artist - Track"
    if (title.includes(' - ') && (!artist || artist.toLowerCase().includes('topic') || artist.toLowerCase().includes('vevo'))) {
      const parts = title.split(' - ');
      artist = parts[0].trim();
      title = parts.slice(1).join(' - ').trim();
    }
  }

  return { title, artist };
}

// Check playback status and report to background
function updateState() {
  const media = getMediaElement();
  const { title, artist } = scrapeMetadata();

  if (!title) {
    // Nothing playing, or elements not loaded yet
    return;
  }

  const paused = media ? media.paused : true;
  const position = media ? media.currentTime * 1000 : 0;
  const duration = media ? (media.duration || 0) * 1000 : 0;
  const now = Date.now();

  // Check if anything significant changed
  const titleChanged = title !== lastState.title || artist !== lastState.artist;
  const pausedChanged = paused !== lastState.paused;
  
  // Check if timeline drifted (e.g. seeked or paused/played)
  let drifted = false;
  if (!paused && !titleChanged && lastState.timestamp > 0) {
    const expectedElapsed = now - lastState.timestamp;
    const expectedPosition = lastState.position + expectedElapsed;
    const diff = Math.abs(position - expectedPosition);
    if (diff > 1500) {
      drifted = true; // Seek occurred (drift > 1.5s)
    }
  }

  // Determine if we should send an update
  const shouldUpdate = 
    titleChanged || 
    pausedChanged || 
    drifted || 
    (!paused && (now - lastState.timestamp >= 2000)); // Periodic heartbeat (every 2s)

  if (shouldUpdate) {
    lastState = {
      title,
      artist,
      position,
      duration,
      paused,
      timestamp: now
    };

    chrome.runtime.sendMessage({
      type: 'PLAYER_STATE',
      state: {
        title,
        artist,
        position,
        duration,
        paused,
        url: window.location.href,
        domain: window.location.hostname,
        tabId: null // background script will fill this in
      }
    }).catch(err => {
      // Ignore errors when background worker is sleeping / disconnected
    });
  }
}

// Start polling
let intervalId = setInterval(updateState, 500);

// Cleanup on script unload
window.addEventListener('unload', () => {
  clearInterval(intervalId);
});

console.log('[Lyric Sync] Content script injected successfully.');
