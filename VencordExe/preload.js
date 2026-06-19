const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload script — Secure IPC bridge between main process and renderer.
 * Exposes a safe `api` object to the renderer process via contextBridge.
 */
contextBridge.exposeInMainWorld('api', {
  // ── Clipboard ──
  writeClipboard: (text) => ipcRenderer.send('copy-to-clipboard', text),

  // ── Discord Account Manager ──
  getAccounts: () => ipcRenderer.invoke('get-accounts'),
  addAccount: (token) => ipcRenderer.invoke('add-account', token),
  selectAccount: (accountId) => ipcRenderer.invoke('select-account', accountId),
  deleteAccount: (accountId) => ipcRenderer.invoke('delete-account', accountId),
  disconnectAccount: () => ipcRenderer.invoke('disconnect-account'),
  clearAllData: () => ipcRenderer.invoke('clear-all-data'),

  // ── Sync Controls ──
  toggleSync: (enabled) => ipcRenderer.invoke('toggle-sync', enabled),
  getSyncState: () => ipcRenderer.invoke('get-sync-state'),

  // ── Manual Song Search ──
  searchSong: (query) => ipcRenderer.invoke('search-song', query),
  selectSong: (songId) => ipcRenderer.invoke('select-song', songId),

  // ── Settings ──
  getSettings: () => ipcRenderer.invoke('get-settings'),
  updateSettings: (settings) => ipcRenderer.invoke('update-settings', settings),

  // ── Events from Main Process ──
  onTrackChanged: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('track-changed', handler);
    return () => ipcRenderer.removeListener('track-changed', handler);
  },
  onLyricLineChanged: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('lyric-line-changed', handler);
    return () => ipcRenderer.removeListener('lyric-line-changed', handler);
  },
  onLyricsLoaded: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('lyrics-loaded', handler);
    return () => ipcRenderer.removeListener('lyrics-loaded', handler);
  },
  onStatusUpdate: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('status-update', handler);
    return () => ipcRenderer.removeListener('status-update', handler);
  },
  onStatusQueued: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('status-queued', handler);
    return () => ipcRenderer.removeListener('status-queued', handler);
  },
  onStatusDiscarded: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('status-discarded', handler);
    return () => ipcRenderer.removeListener('status-discarded', handler);
  },
  onSyncStateChanged: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('sync-state-changed', handler);
    return () => ipcRenderer.removeListener('sync-state-changed', handler);
  },
  onError: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('app-error', handler);
    return () => ipcRenderer.removeListener('app-error', handler);
  },
  onMediaDetectionStatus: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('media-detection-status', handler);
    return () => ipcRenderer.removeListener('media-detection-status', handler);
  }
});
