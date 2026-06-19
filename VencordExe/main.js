const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');

const MediaDetector = require('./src/services/media-detector');
const LyricsFetcher = require('./src/services/lyrics-fetcher');
const LyricsSyncer = require('./src/services/lyrics-syncer');
const DiscordStatus = require('./src/services/discord-status');

// ── Globals ──
let mainWindow = null;
let tray = null;

// ── Services ──
const mediaDetector = new MediaDetector();
const lyricsFetcher = new LyricsFetcher();
const lyricsSyncer = new LyricsSyncer();
const discordStatus = new DiscordStatus();

// ── State ──
let syncEnabled = false;
let accounts = [];
let activeToken = null;
let settings = {
  updateInterval: 10000, // ms between Discord status updates
  autoClear: true,       // Clear status when music stops
  emoji: '🎵',
  showArtist: true       // Include artist name in status
};

// ── Config File ──
const configPath = path.join(app.getPath('userData'), 'lyric-sync-config.json');

function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      
      // Load accounts list
      if (Array.isArray(data.accounts)) {
        accounts = data.accounts;
      }
      
      // Load active token
      if (data.activeToken) {
        activeToken = data.activeToken;
      } else if (data.token) {
        // Migrate legacy token configuration
        activeToken = data.token;
        if (!accounts.some(acc => acc.token === data.token)) {
          accounts.push({
            id: 'migrated-' + Date.now(),
            username: 'Migrated Account',
            globalName: 'Saved Account',
            avatar: null,
            token: data.token
          });
        }
      }
      
      // Pass activeToken to discordStatus if it exists
      if (activeToken) {
        discordStatus.setToken(activeToken);
      }
      
      if (data.settings) {
        settings = { ...settings, ...data.settings };
      }
      return data;
    }
  } catch (err) {
    console.error('[Config] Load error:', err.message);
  }
  return {};
}

function saveConfig() {
  try {
    const data = {
      accounts,
      activeToken,
      settings
    };
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('[Config] Save error:', err.message);
  }
}

// ── Create Window ──
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 680,
    minWidth: 750,
    minHeight: 550,
    frame: false,        // Frameless for custom titlebar
    transparent: false,
    backgroundColor: '#0F0F1A',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    },
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Minimize to tray instead of closing
  mainWindow.on('close', (event) => {
    if (!app.isQuiting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

// ── System Tray ──
function createTray() {
  // Create a simple tray icon (16x16 purple circle)
  const iconSize = 16;
  const canvas = nativeImage.createEmpty();
  
  // Use a simple icon — in production you'd use an .ico file
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    if (fs.existsSync(iconPath)) {
      tray = new Tray(iconPath);
    } else {
      // Create a tiny 16x16 placeholder icon
      tray = new Tray(nativeImage.createFromBuffer(
        createPlaceholderIcon(), { width: 16, height: 16 }
      ));
    }
  } catch {
    // Fallback: don't create tray if it fails
    console.log('[Tray] Could not create tray icon');
    return;
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '🎵 Lyric Sync',
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Show Window',
      click: () => {
        mainWindow?.show();
        mainWindow?.focus();
      }
    },
    {
      label: syncEnabled ? '⏸ Pause Sync' : '▶ Start Sync',
      click: () => {
        syncEnabled = !syncEnabled;
        handleSyncToggle(syncEnabled);
        createTray(); // Refresh menu
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: async () => {
        app.isQuiting = true;
        
        // Clear active token so it is not saved on quit
        activeToken = null;
        discordStatus.setToken(null);
        discordStatus._connected = false;
        saveConfig();

        if (settings.autoClear) {
          try {
            await discordStatus.clearStatus();
          } catch (err) {
            console.error('[Main] Clear status error on tray quit:', err.message);
          }
        }
        app.quit();
      }
    }
  ]);

  tray.setToolTip('Lyric Sync — Discord Lyrics Status');
  tray.setContextMenu(contextMenu);

  tray.on('double-click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

/**
 * Create a simple 16x16 PNG buffer as placeholder icon.
 * This is a minimal valid PNG (solid purple pixel repeated).
 */
function createPlaceholderIcon() {
  // Minimal 1x1 purple PNG
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR chunk
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // 1x1
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54,
    0x08, 0xd7, 0x63, 0xd8, 0xab, 0x8c, 0x01, 0x00,
    0x01, 0x2d, 0x00, 0xe9, 0x7f, 0x09, 0xa5, 0x51,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82
  ]);
  return pngHeader;
}

// ── Service Wiring ──

/**
 * Handle toggling sync on/off
 */
async function handleSyncToggle(enabled) {
  syncEnabled = enabled;
  
  if (enabled) {
    await mediaDetector.start();
    console.log('[Main] Sync enabled');
  } else {
    mediaDetector.stop();
    lyricsSyncer.stop();
    if (settings.autoClear) {
      await discordStatus.clearStatus();
    }
    console.log('[Main] Sync disabled');
  }

  mainWindow?.webContents.send('sync-state-changed', { enabled });
}

// When a new track is detected
mediaDetector.on('trackChanged', async (track) => {
  // Clear any pending queued status updates from the previous song
  discordStatus.clearPending();

  if (!track) {
    console.log('[Main] Track cleared or paused');
    mainWindow?.webContents.send('track-changed', null);
    mainWindow?.webContents.send('lyrics-loaded', {
      title: 'No song detected',
      artist: 'Start playing music to begin',
      lines: [],
      hasSynced: false,
      notFound: false
    });
    lyricsSyncer.stop();
    if (settings.autoClear) {
      await discordStatus.clearStatus();
    }
    return;
  }

  console.log(`[Main] New track: ${track.artist} - ${track.title}`);
  
  // Notify renderer
  mainWindow?.webContents.send('track-changed', track);

  // Fetch lyrics
  const lyrics = await lyricsFetcher.search(track.title, track.artist);

  if (lyrics) {
    mainWindow?.webContents.send('lyrics-loaded', {
      ...lyrics,
      lines: lyrics.syncedLyrics 
        ? parseLRCForDisplay(lyrics.syncedLyrics)
        : lyrics.plainLyrics?.split('\n').filter(l => l.trim()) || []
    });

    // Load into syncer
    if (lyrics.syncedLyrics) {
      lyricsSyncer.loadSyncedLyrics(lyrics.syncedLyrics);
    } else if (lyrics.plainLyrics) {
      lyricsSyncer.loadPlainLyrics(lyrics.plainLyrics);
    }

    // Start syncing lyrics (either at positionMs from SMTC or 0)
    lyricsSyncer.start(track.positionMs || 0);
  } else {
    mainWindow?.webContents.send('lyrics-loaded', {
      title: track.title,
      artist: track.artist,
      lines: [],
      hasSynced: false,
      notFound: true
    });
  }
});

// When the current track is updated (e.g. playback position)
mediaDetector.on('trackUpdated', (track) => {
  if (track && track.positionMs !== undefined) {
    lyricsSyncer.syncPosition(track.positionMs);
  }
});

// When media detection status changes
mediaDetector.on('detection-status', (status) => {
  mainWindow?.webContents.send('media-detection-status', status);
});

// When a lyric line changes
lyricsSyncer.on('lineChanged', async (data) => {
  // Notify renderer for visual display
  mainWindow?.webContents.send('lyric-line-changed', data);

  // Update Discord status if sync is enabled
  if (syncEnabled && discordStatus.hasToken()) {
    const track = mediaDetector.currentTrack;
    let statusText = data.text;
    
    if (settings.showArtist && track) {
      statusText = `${data.text}`;
    }

    await discordStatus.updateStatus(statusText, settings.emoji);
  }
});

// Forward Discord status updates to renderer
discordStatus.on('status-updated', (data) => {
  mainWindow?.webContents.send('status-update', data);
});

discordStatus.on('status-queued', (data) => {
  mainWindow?.webContents.send('status-queued', data);
});

discordStatus.on('status-discarded', (data) => {
  mainWindow?.webContents.send('status-discarded', data);
});

/**
 * Parse LRC text into display lines (text only, no timestamps)
 */
function parseLRCForDisplay(lrcText) {
  const lines = [];
  const regex = /\[\d{1,2}:\d{2}\.\d{2,3}\]\s*(.*)/;
  for (const line of lrcText.split('\n')) {
    const match = line.match(regex);
    if (match && match[1].trim()) {
      lines.push(match[1].trim());
    }
  }
  return lines;
}

// ── IPC Handlers ──

ipcMain.on('copy-to-clipboard', (_event, text) => {
  clipboard.writeText(text);
});

ipcMain.handle('get-accounts', async () => {
  const activeAccount = accounts.find(acc => acc.token === activeToken);
  return {
    accounts: accounts.map(acc => ({
      id: acc.id,
      username: acc.username,
      globalName: acc.globalName,
      avatar: acc.avatar
    })),
    activeAccountId: activeAccount ? activeAccount.id : null,
    connected: discordStatus._connected,
    activeUser: activeAccount ? {
      id: activeAccount.id,
      username: activeAccount.username,
      globalName: activeAccount.globalName,
      avatar: activeAccount.avatar
    } : null
  };
});

ipcMain.handle('add-account', async (_event, token) => {
  if (!token) return { success: false, error: 'Token kosong' };
  
  discordStatus.setToken(token);
  const result = await discordStatus.testConnection();
  
  if (result.success) {
    const user = result.user;
    
    // Check if account already exists
    const existingIndex = accounts.findIndex(acc => acc.id === user.id || acc.token === token);
    
    const accountData = {
      id: user.id,
      username: user.username,
      globalName: user.globalName || user.username,
      avatar: user.avatar,
      token: token
    };
    
    if (existingIndex !== -1) {
      accounts[existingIndex] = accountData;
    } else {
      accounts.push(accountData);
    }
    
    activeToken = token;
    saveConfig();
    
    return {
      success: true,
      account: {
        id: user.id,
        username: user.username,
        globalName: user.globalName || user.username,
        avatar: user.avatar
      }
    };
  } else {
    // Revert to previous active token
    if (activeToken) {
      discordStatus.setToken(activeToken);
    } else {
      discordStatus.setToken(null);
    }
    return result;
  }
});

ipcMain.handle('select-account', async (_event, accountId) => {
  const account = accounts.find(acc => acc.id === accountId);
  if (!account) return { success: false, error: 'Akun tidak ditemukan' };
  
  discordStatus.setToken(account.token);
  const result = await discordStatus.testConnection();
  
  if (result.success) {
    activeToken = account.token;
    saveConfig();
  } else {
    // If it fails, reset active connection
    discordStatus.setToken(null);
    activeToken = null;
    saveConfig();
  }
  return result;
});

ipcMain.handle('delete-account', async (_event, accountId) => {
  const accountIndex = accounts.findIndex(acc => acc.id === accountId);
  if (accountIndex === -1) return { success: false, error: 'Akun tidak ditemukan' };
  
  const deletedAccount = accounts[accountIndex];
  accounts.splice(accountIndex, 1);
  
  if (activeToken === deletedAccount.token) {
    activeToken = null;
    discordStatus.setToken(null);
    discordStatus._connected = false;
  }
  
  saveConfig();
  return { success: true };
});

ipcMain.handle('disconnect-account', async () => {
  if (discordStatus._connected) {
    await discordStatus.clearStatus();
  }
  activeToken = null;
  discordStatus.setToken(null);
  discordStatus._connected = false;
  saveConfig();
  return { success: true };
});

ipcMain.handle('clear-all-data', async () => {
  if (discordStatus._connected) {
    await discordStatus.clearStatus();
  }
  
  accounts = [];
  activeToken = null;
  discordStatus.setToken(null);
  discordStatus._connected = false;
  saveConfig();
  
  if (mainWindow) {
    await mainWindow.webContents.session.clearStorageData();
  }
  
  return { success: true };
});

ipcMain.handle('toggle-sync', async (_event, enabled) => {
  await handleSyncToggle(enabled);
  return { enabled: syncEnabled };
});

ipcMain.handle('get-sync-state', async () => {
  return {
    enabled: syncEnabled,
    currentTrack: mediaDetector.currentTrack,
    hasToken: discordStatus.hasToken(),
    connected: discordStatus._connected
  };
});

ipcMain.handle('search-song', async (_event, query) => {
  try {
    const response = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': 'LyricSync/1.0' } }
    );
    if (!response.ok) return [];
    const results = await response.json();
    return results.slice(0, 10).map(r => ({
      id: r.id,
      title: r.trackName,
      artist: r.artistName,
      album: r.albumName,
      duration: r.duration,
      hasSynced: !!r.syncedLyrics
    }));
  } catch {
    return [];
  }
});

ipcMain.handle('select-song', async (_event, songId) => {
  try {
    const response = await fetch(
      `https://lrclib.net/api/get/${songId}`,
      { headers: { 'User-Agent': 'LyricSync/1.0' } }
    );
    if (!response.ok) return null;
    const song = await response.json();

    const track = {
      title: song.trackName,
      artist: song.artistName,
      album: song.albumName || '',
      source: 'manual-search'
    };

    // Set as current track
    mediaDetector.setManualTrack(track.title, track.artist);

    const lyrics = {
      id: song.id,
      title: song.trackName,
      artist: song.artistName,
      album: song.albumName || '',
      duration: song.duration,
      syncedLyrics: song.syncedLyrics || null,
      plainLyrics: song.plainLyrics || null,
      hasSynced: !!song.syncedLyrics,
      lines: song.syncedLyrics
        ? parseLRCForDisplay(song.syncedLyrics)
        : song.plainLyrics?.split('\n').filter(l => l.trim()) || []
    };

    mainWindow?.webContents.send('track-changed', track);
    mainWindow?.webContents.send('lyrics-loaded', lyrics);

    // Load into syncer
    if (song.syncedLyrics) {
      lyricsSyncer.loadSyncedLyrics(song.syncedLyrics);
    } else if (song.plainLyrics) {
      lyricsSyncer.loadPlainLyrics(song.plainLyrics);
    }

    lyricsSyncer.start(0);

    return lyrics;
  } catch (err) {
    return null;
  }
});

ipcMain.handle('get-settings', async () => {
  return settings;
});

ipcMain.handle('update-settings', async (_event, newSettings) => {
  settings = { ...settings, ...newSettings };
  discordStatus.setMinInterval(settings.updateInterval);
  saveConfig();
  return settings;
});

// ── App Lifecycle ──

app.whenReady().then(() => {
  loadConfig();
  createWindow();
  createTray();
});

app.on('window-all-closed', () => {
  // Don't quit — keep running in tray
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on('before-quit', async () => {
  app.isQuiting = true;
  mediaDetector.stop();
  lyricsSyncer.stop();

  // Clear active token so it is not saved for next run
  activeToken = null;
  discordStatus.setToken(null);
  discordStatus._connected = false;
  saveConfig();

  if (settings.autoClear) {
    try {
      await discordStatus.clearStatus();
    } catch (err) {
      console.error('[Main] Clear status error on quit:', err.message);
    }
  }
});
