import DiscordStatus from './services/discord-status.js';
import LyricsSyncer from './services/lyrics-syncer.js';
import LyricsFetcher from './services/lyrics-fetcher.js';
import { transliterateLRC, transliteratePlain } from './services/romaji-translator.js';

const statusClient = new DiscordStatus();
const syncer = new LyricsSyncer();
const fetcher = new LyricsFetcher();

let isInitialized = false;
const alivePorts = new Set();

const DEFAULT_SETTINGS = {
  updateInterval: 10000,
  showArtist: true,
  emoji: '🎵',
  sourceSpotify: true,
  sourceYoutubeMusic: true,
  sourceYoutube: true,
  romajiTranslation: true,
  resetSessionOnClose: true
};

// Initialize status client and syncer state from storage
async function init() {
  if (isInitialized) return;
  isInitialized = true;

  const data = await chrome.storage.local.get(['activeToken', 'syncEnabled', 'currentSong', 'lyricsState', 'settings']);
  if (data.activeToken) {
    statusClient.setToken(data.activeToken);
  }

  // Restore updateInterval setting to statusClient
  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  statusClient.setMinInterval(settings.updateInterval);

  const syncEnabled = data.syncEnabled !== false;

  // Restore syncer if browser was open and playing
  if (syncEnabled && data.currentSong && !data.currentSong.paused && data.lyricsState) {
    const song = data.currentSong;
    const lState = data.lyricsState;

    if (lState.syncedLyrics) {
      syncer.loadSyncedLyrics(lState.syncedLyrics);
      syncer.start(song.position);
    } else if (lState.plainLyrics) {
      syncer.loadPlainLyrics(lState.plainLyrics);
      syncer.start();
    }
  }
}

// Log formatting and management helper
async function addLog(type, message) {
  const time = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const logEntry = { time, type, message };

  const data = await chrome.storage.local.get(['logs']);
  const logs = data.logs || [];
  logs.unshift(logEntry);
  if (logs.length > 50) logs.pop();

  await chrome.storage.local.set({ logs });
  
  // Notify popup if open
  chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs }).catch(() => {});
}

// Connect listeners to DiscordStatus
statusClient.on('status-updated', async (result) => {
  if (result.success) {
    await addLog('success', `✅ Success: ${result.text}`);
  } else {
    await addLog('error', `❌ Error: Gagal update status: ${result.error} (${result.text})`);
  }
});

statusClient.on('status-queued', async (result) => {
  await addLog('queued', `⏳ Queued: ${result.text}`);
});

statusClient.on('status-discarded', async (result) => {
  await addLog('skipped', `⏩ Skipped: ${result.text}`);
});

// Connect listeners to LyricsSyncer
syncer.on('lineChanged', async (event) => {
  console.log('[Background] Line changed:', event.text);
  
  const activeLyric = {
    text: event.text,
    index: event.index,
    total: event.total,
    isSynced: event.isSynced
  };
  
  await chrome.storage.local.set({ activeLyric });
  
  chrome.runtime.sendMessage({
    type: 'LYRIC_CHANGED',
    activeLyric
  }).catch(() => {});

  if (statusClient.hasToken()) {
    const data = await chrome.storage.local.get(['settings', 'currentSong']);
    const settings = data.settings || { updateInterval: 10000, showArtist: true, emoji: '🎵' };
    let statusText = event.text;

    if (settings.showArtist && data.currentSong && data.currentSong.artist) {
      statusText = `${event.text} - ${data.currentSong.artist}`;
    }

    await statusClient.updateStatus(statusText, settings.emoji);
  }
});

// Disconnect from active Discord session
async function disconnectActive() {
  syncer.stop();
  if (statusClient.hasToken()) {
    await statusClient.clearStatus();
  }
  statusClient.setToken(null);
  await chrome.storage.local.remove(['activeAccount', 'activeToken', 'activeUser', 'currentSong', 'lyricsState', 'activeLyric']);
  await addLog('info', 'Akun terputus dan sesi dibersihkan.');
}

// Search and trigger lyrics synchronization
async function triggerSongSync(song) {
  const data = await chrome.storage.local.get(['syncEnabled', 'activeToken', 'settings']);
  if (data.syncEnabled === false || !data.activeToken) {
    return;
  }

  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };

  syncer.stop();
  await addLog('info', `Mencari lirik: "${song.title}" - ${song.artist}`);
  const result = await fetcher.fetchLyrics(song.title, song.artist, song.duration / 1000);

  if (result.success) {
    // Apply Romaji transliteration if enabled
    if (settings.romajiTranslation) {
      try {
        if (result.syncedLyrics) {
          result.syncedLyrics = await transliterateLRC(result.syncedLyrics);
        } else if (result.plainLyrics) {
          result.plainLyrics = await transliteratePlain(result.plainLyrics);
        }
      } catch (err) {
        console.error('[Background] Romaji transliteration failed:', err);
      }
    }

    const lState = {
      syncedLyrics: result.syncedLyrics,
      plainLyrics: result.plainLyrics,
      instrumental: result.instrumental,
      allLines: []
    };

    if (result.instrumental) {
      lState.allLines = ['[Instrumental]'];
      await chrome.storage.local.set({ lyricsState: lState });
      chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: lState }).catch(() => {});

      await addLog('success', '🎵 Lagu instrumental (tanpa lirik).');
      if (!song.paused) {
        const settingsData = await chrome.storage.local.get(['settings']);
        const settings = { ...DEFAULT_SETTINGS, ...(settingsData.settings || {}) };
        await statusClient.updateStatus("Instrumental", settings.emoji);
      } else {
        await statusClient.clearStatus();
      }
    } else if (result.syncedLyrics) {
      syncer.loadSyncedLyrics(result.syncedLyrics);
      lState.allLines = syncer.getAllLines();
      await chrome.storage.local.set({ lyricsState: lState });
      chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: lState }).catch(() => {});

      await addLog('success', '✅ Lirik sinkron ditemukan.');
      if (!song.paused) {
        syncer.start(song.position);
      } else {
        await statusClient.clearStatus();
      }
    } else if (result.plainLyrics) {
      syncer.loadPlainLyrics(result.plainLyrics);
      lState.allLines = syncer.getAllLines();
      await chrome.storage.local.set({ lyricsState: lState });
      chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: lState }).catch(() => {});

      await addLog('success', 'ℹ️ Lirik teks biasa ditemukan.');
      if (!song.paused) {
        syncer.start();
      } else {
        await statusClient.clearStatus();
      }
    }
  } else {
    await addLog('error', `❌ Lirik tidak ditemukan untuk "${song.title}".`);
    await chrome.storage.local.remove(['lyricsState', 'activeLyric']);
    chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: null }).catch(() => {});
    await statusClient.clearStatus();
  }
}

// Process state updates from Content Script
async function handlePlayerState(state) {
  await init();

  const data = await chrome.storage.local.get(['syncEnabled', 'activeToken', 'currentSong', 'settings']);
  if (data.syncEnabled === false) return;

  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };

  // Check if this source/domain is allowed
  const domain = state.domain || '';
  let isSourceDisabled = false;
  if (domain.includes('spotify.com') && settings.sourceSpotify === false) isSourceDisabled = true;
  if (domain.includes('music.youtube.com') && settings.sourceYoutubeMusic === false) isSourceDisabled = true;
  if (domain.includes('youtube.com') && !domain.includes('music.youtube.com') && settings.sourceYoutube === false) isSourceDisabled = true;

  if (isSourceDisabled) {
    const currentSong = data.currentSong;
    if (currentSong && currentSong.domain === state.domain) {
      syncer.stop();
      await statusClient.clearStatus();
      await chrome.storage.local.remove(['currentSong', 'lyricsState', 'activeLyric']);
      chrome.runtime.sendMessage({ type: 'SONG_UPDATED', currentSong: null }).catch(() => {});
      chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: null }).catch(() => {});
    }
    return;
  }

  const prevSong = data.currentSong;

  // Update current song state in storage
  await chrome.storage.local.set({ currentSong: state });

  chrome.runtime.sendMessage({
    type: 'SONG_UPDATED',
    currentSong: state
  }).catch(() => {});

  if (!data.activeToken) return;

  const songChanged = !prevSong || prevSong.title !== state.title || prevSong.artist !== state.artist;

  if (songChanged) {
    await triggerSongSync(state);
  } else {
    // Same song, monitor playback state changes
    if (prevSong && prevSong.paused !== state.paused) {
      if (state.paused) {
        await addLog('info', '⏸️ Playback dijeda.');
        syncer.stop();
        await statusClient.clearStatus();
      } else {
        await addLog('info', '▶️ Playback dilanjutkan.');
        syncer.start(state.position);
      }
    } else if (state.paused) {
      // Safe fallback: if both are paused, ensure syncer is stopped and status cleared
      if (syncer._isRunning) {
        syncer.stop();
        await statusClient.clearStatus();
      }
    } else if (!state.paused) {
      // Re-initialize syncer if it was stopped (e.g. background script slept)
      if (!syncer._isRunning) {
        const stored = await chrome.storage.local.get(['lyricsState']);
        if (stored.lyricsState) {
          if (stored.lyricsState.syncedLyrics) {
            syncer.loadSyncedLyrics(stored.lyricsState.syncedLyrics);
            syncer.start(state.position);
          } else if (stored.lyricsState.plainLyrics) {
            syncer.loadPlainLyrics(stored.lyricsState.plainLyrics);
            syncer.start();
          }
        }
      } else {
        // Sync position to adjust for network/timing drifts
        syncer.syncPosition(state.position);
      }
    }
  }
}

// Process messages from Popup UI
async function handleMessage(message, sender) {
  await init();

  switch (message.type) {
    case 'GET_STATE': {
      const data = await chrome.storage.local.get([
        'accounts',
        'activeAccount',
        'activeToken',
        'activeUser',
        'syncEnabled',
        'currentSong',
        'lyricsState',
        'activeLyric',
        'logs',
        'settings'
      ]);
      return {
        accounts: data.accounts || {},
        activeAccount: data.activeAccount || null,
        activeToken: data.activeToken || null,
        activeUser: data.activeUser || null,
        syncEnabled: data.syncEnabled !== false,
        currentSong: data.currentSong || null,
        lyricsState: data.lyricsState || null,
        activeLyric: data.activeLyric || null,
        logs: data.logs || [],
        settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) }
      };
    }

    case 'ADD_ACCOUNT': {
      const { name, token } = message;
      if (!name || !token) return { success: false, error: 'Nama dan token harus diisi.' };

      const data = await chrome.storage.local.get(['accounts']);
      const accounts = data.accounts || {};
      accounts[name] = token;
      await chrome.storage.local.set({ accounts });
      await addLog('info', `Profil akun "${name}" berhasil ditambahkan.`);
      return { success: true, accounts };
    }

    case 'DELETE_ACCOUNT': {
      const { name } = message;
      const data = await chrome.storage.local.get(['accounts', 'activeAccount']);
      const accounts = data.accounts || {};
      delete accounts[name];

      let disconnected = false;
      if (data.activeAccount === name) {
        await disconnectActive();
        disconnected = true;
      }

      await chrome.storage.local.set({ accounts });
      await addLog('info', `Profil akun "${name}" berhasil dihapus.`);
      return { success: true, accounts, disconnected };
    }

    case 'CONNECT_ACCOUNT': {
      const { name } = message;
      const data = await chrome.storage.local.get(['accounts']);
      const accounts = data.accounts || {};
      const token = accounts[name];

      if (!token) return { success: false, error: 'Token akun tidak ditemukan.' };

      await addLog('info', `Mencoba menyambungkan ke akun "${name}"...`);
      
      const testClient = new DiscordStatus();
      testClient.setToken(token);
      const testResult = await testClient.testConnection();

      if (testResult.success) {
        statusClient.setToken(token);
        statusClient._originalStatus = testClient._originalStatus;
        statusClient._connected = true;

        await chrome.storage.local.set({
          activeAccount: name,
          activeToken: token,
          activeUser: {
            username: testResult.user.username,
            globalName: testResult.user.globalName,
            avatar: testResult.user.avatar,
            id: testResult.user.id
          }
        });

        await addLog('success', `✅ Akun "${name}" tersambung! User: ${testResult.user.globalName || testResult.user.username}`);

        // Trigger sync if song was already playing
        const songData = await chrome.storage.local.get(['currentSong']);
        if (songData.currentSong && !songData.currentSong.paused) {
          triggerSongSync(songData.currentSong);
        }

        return { success: true, user: testResult.user };
      } else {
        await addLog('error', `❌ Sambungan gagal ke "${name}": ${testResult.error}`);
        return { success: false, error: testResult.error };
      }
    }

    case 'DISCONNECT': {
      await disconnectActive();
      return { success: true };
    }

    case 'TOGGLE_SYNC': {
      const { enabled } = message;
      await chrome.storage.local.set({ syncEnabled: enabled });

      if (enabled) {
        await addLog('info', 'Sinkronisasi lirik diaktifkan.');
        const songData = await chrome.storage.local.get(['currentSong']);
        if (songData.currentSong && !songData.currentSong.paused) {
          triggerSongSync(songData.currentSong);
        }
      } else {
        await addLog('info', 'Sinkronisasi lirik dimatikan.');
        syncer.stop();
        await statusClient.clearStatus();
      }
      return { success: true };
    }

    case 'CLEAR_LOGS': {
      await chrome.storage.local.set({ logs: [] });
      return { success: true };
    }

    case 'UPDATE_SETTINGS': {
      const { settings } = message;
      const fullSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
      await chrome.storage.local.set({ settings: fullSettings });
      if (settings && typeof settings.updateInterval === 'number') {
        statusClient.setMinInterval(settings.updateInterval);
      }

      // If current song is from a disabled source, clear it
      let isSourceDisabled = false;
      const currentData = await chrome.storage.local.get(['currentSong']);
      if (currentData.currentSong && settings) {
        const domain = currentData.currentSong.domain || '';
        if (domain.includes('spotify.com') && fullSettings.sourceSpotify === false) isSourceDisabled = true;
        if (domain.includes('music.youtube.com') && fullSettings.sourceYoutubeMusic === false) isSourceDisabled = true;
        if (domain.includes('youtube.com') && !domain.includes('music.youtube.com') && fullSettings.sourceYoutube === false) isSourceDisabled = true;

        if (isSourceDisabled) {
          syncer.stop();
          await statusClient.clearStatus();
          await chrome.storage.local.remove(['currentSong', 'lyricsState', 'activeLyric']);
          chrome.runtime.sendMessage({ type: 'SONG_UPDATED', currentSong: null }).catch(() => {});
          chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: null }).catch(() => {});
          await addLog('info', 'Sumber media dinonaktifkan. Sinkronisasi dihentikan.');
        }
      }

      // Re-trigger song sync to instantly apply changes (like Romaji toggle)
      const syncStatus = await chrome.storage.local.get(['syncEnabled']);
      if (currentData.currentSong && syncStatus.syncEnabled !== false && !isSourceDisabled) {
        triggerSongSync(currentData.currentSong).catch(err => {
          console.error('[Background] Error re-triggering sync:', err);
        });
      }

      await addLog('info', 'Pengaturan berhasil diperbarui.');
      return { success: true };
    }

    default:
      return { error: 'Unknown message type' };
  }
}

// Port listener for keepAlive connection
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'lyric-sync-keepalive') {
    alivePorts.add(port);
    port.onDisconnect.addListener(() => {
      alivePorts.delete(port);
    });
  }
});

// Orchestrate messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'PLAYER_STATE') {
    if (sender.tab) {
      message.state.tabId = sender.tab.id;
    }
    handlePlayerState(message.state).catch((err) => {
      console.error('[Background] Error handling player state:', err);
    });
    return false; // Synchronous
  }

  // Handle popup messages asynchronously
  handleMessage(message, sender).then(sendResponse);
  return true;
});

// Clear connection / status when playing tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const data = await chrome.storage.local.get(['currentSong']);
  if (data.currentSong && data.currentSong.tabId === tabId) {
    await addLog('info', 'Tab pemutar musik ditutup.');
    syncer.stop();
    await statusClient.clearStatus();
    await chrome.storage.local.remove(['currentSong', 'lyricsState', 'activeLyric']);
    chrome.runtime.sendMessage({ type: 'SONG_UPDATED', currentSong: null }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'LYRICS_LOADED', lyricsState: null }).catch(() => {});
  }
});

// Clear sessions on browser startup (Reset active token on close)
chrome.runtime.onStartup.addListener(async () => {
  console.log('[Background] Browser started. Checking resetSessionOnClose setting.');
  const data = await chrome.storage.local.get(['settings']);
  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  if (settings.resetSessionOnClose) {
    await chrome.storage.local.remove(['activeToken', 'activeAccount', 'activeUser', 'currentSong', 'lyricsState', 'activeLyric']);
    await addLog('info', 'Aplikasi dimulai. Sesi sebelumnya telah di-reset (Pengaturan Reset Sesi Aktif).');
  } else {
    await addLog('info', 'Aplikasi dimulai. Sesi sebelumnya dipertahankan.');
  }
});

// Clear sessions on extension install / update
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install' || details.reason === 'update') {
    const data = await chrome.storage.local.get(['settings']);
    const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    if (settings.resetSessionOnClose) {
      await chrome.storage.local.remove(['activeToken', 'activeAccount', 'activeUser', 'currentSong', 'lyricsState', 'activeLyric']);
      await addLog('info', 'Ekstensi dipasang/diperbarui. Sesi di-reset.');
    }
  }
});
