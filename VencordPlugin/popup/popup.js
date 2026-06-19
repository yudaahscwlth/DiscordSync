// Lyric Sync Popup Handler

let currentSyncEnabled = true;
let activeAccountName = null;
let activeToken = null;

// Tab switcher
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    // Deactivate all tabs
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.content-pane').forEach(p => p.classList.remove('active'));
    
    // Activate clicked tab
    btn.classList.add('active');
    const targetTab = btn.getAttribute('data-tab');
    document.getElementById(targetTab).classList.add('active');
  });
});

// Eye Toggle for Token visibility
const tokenInput = document.getElementById('acc-token');
const toggleEye = document.getElementById('btn-toggle-token-visibility');
toggleEye.addEventListener('click', () => {
  if (tokenInput.type === 'password') {
    tokenInput.type = 'text';
    toggleEye.textContent = '🔒';
  } else {
    tokenInput.type = 'password';
    toggleEye.textContent = '👁️';
  }
});

// Guide Box Toggle
const guideBox = document.getElementById('token-guide-box');
document.getElementById('link-token-instructions').addEventListener('click', (e) => {
  e.preventDefault();
  guideBox.style.display = 'block';
  guideBox.scrollIntoView({ behavior: 'smooth' });
});
document.getElementById('btn-close-guide').addEventListener('click', () => {
  guideBox.style.display = 'none';
});

// Render Log List
function renderLogs(logs) {
  const container = document.getElementById('log-console');
  container.innerHTML = '';
  
  if (!logs || logs.length === 0) {
    container.innerHTML = '<div class="log-item info"><span class="log-time">--:--:--</span><span class="log-text">Tidak ada log aktivitas.</span></div>';
    return;
  }

  logs.forEach(log => {
    const el = document.createElement('div');
    el.className = `log-item ${log.type || 'info'}`;
    
    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = log.time || '00:00:00';
    
    const textSpan = document.createElement('span');
    textSpan.className = 'log-text';
    textSpan.textContent = log.message || '';
    
    el.appendChild(timeSpan);
    el.appendChild(textSpan);
    container.appendChild(el);
  });
  
  // Auto-scroll logs to bottom
  container.scrollTop = container.scrollHeight;
}

// Render Saved Profiles
function renderSavedProfiles(accounts, activeAccount) {
  const container = document.getElementById('saved-profiles-list');
  container.innerHTML = '';
  
  const accountNames = Object.keys(accounts);
  
  if (accountNames.length === 0) {
    container.innerHTML = '<p class="empty-list-text">Tidak ada akun tersimpan.</p>';
    return;
  }

  accountNames.forEach(name => {
    const isCurrent = name === activeAccount;
    
    const el = document.createElement('div');
    el.className = 'profile-list-item';
    
    const info = document.createElement('div');
    info.className = 'item-info';
    
    const nameEl = document.createElement('span');
    nameEl.className = 'item-name';
    nameEl.textContent = name;
    
    const statusEl = document.createElement('span');
    statusEl.className = `item-status ${isCurrent ? 'active-label' : ''}`;
    statusEl.textContent = isCurrent ? 'Tersambung' : 'Tersimpan';
    
    info.appendChild(nameEl);
    info.appendChild(statusEl);
    
    const actions = document.createElement('div');
    actions.className = 'item-actions';
    
    const connectBtn = document.createElement('button');
    connectBtn.className = `connect-action-btn ${isCurrent ? 'active' : ''}`;
    connectBtn.textContent = isCurrent ? 'Aktif' : 'Sambungkan';
    connectBtn.disabled = isCurrent;
    if (!isCurrent) {
      connectBtn.addEventListener('click', () => connectAccount(name));
    }
    
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'delete-action-btn';
    deleteBtn.textContent = 'Hapus';
    deleteBtn.addEventListener('click', () => deleteAccount(name));
    
    actions.appendChild(connectBtn);
    actions.appendChild(deleteBtn);
    
    el.appendChild(info);
    el.appendChild(actions);
    container.appendChild(el);
  });
}

// Render Active Profile Display
function renderActiveProfile(activeAccount, activeUser) {
  const details = document.getElementById('active-profile-details');
  const disconnectBtn = document.getElementById('btn-disconnect');
  
  if (activeAccount && activeUser) {
    let avatarHtml = `<div class="profile-avatar-placeholder">👤</div>`;
    if (activeUser.avatar) {
      const avatarUrl = `https://cdn.discordapp.com/avatars/${activeUser.id}/${activeUser.avatar}.png?size=80`;
      avatarHtml = `<img src="${avatarUrl}" class="profile-avatar" onerror="this.src='https://cdn.discordapp.com/embed/avatars/0.png';">`;
    }
    
    details.innerHTML = `
      ${avatarHtml}
      <div class="profile-text">
        <span class="profile-name">${activeUser.globalName || activeUser.username}</span>
        <span class="profile-status">Tersambung (Profil: ${activeAccount})</span>
      </div>
    `;
    disconnectBtn.style.display = 'block';
    
    // Set Discord status indicator to online
    setIndicator('discord', true);
  } else {
    details.innerHTML = `
      <div class="profile-avatar-placeholder">❓</div>
      <div class="profile-text">
        <span class="profile-name">Belum Terhubung</span>
        <span class="profile-status">Hubungkan token Discord untuk memulai</span>
      </div>
    `;
    disconnectBtn.style.display = 'none';
    
    // Set Discord status indicator to offline
    setIndicator('discord', false);
  }
}

// Set Indicator Dot state
function setIndicator(type, isOnline) {
  const dot = document.querySelector(`#indicator-${type} .indicator-dot`);
  if (dot) {
    if (isOnline) {
      dot.classList.remove('offline');
      dot.classList.add('online');
    } else {
      dot.classList.remove('online');
      dot.classList.add('offline');
    }
  }
}

// Update Now Playing UI card
function updateNowPlaying(song) {
  const vinyl = document.getElementById('vinyl-record');
  const title = document.getElementById('track-title');
  const artist = document.getElementById('track-artist');
  const source = document.getElementById('track-source-label');
  const toggleBtn = document.getElementById('btn-toggle-sync-active');

  if (song && song.title) {
    title.textContent = song.title;
    artist.textContent = song.artist || 'Unknown Artist';
    source.textContent = `DIPUTAR DI: ${song.domain.replace('www.', '').toUpperCase()}`;
    
    if (song.paused) {
      vinyl.classList.remove('playing');
      setIndicator('media', false);
    } else {
      vinyl.classList.add('playing');
      setIndicator('media', true);
    }
    
    // Enable/disable sync controls based on Discord active connection
    toggleBtn.disabled = !activeToken;
    updateSyncButtonState();
  } else {
    title.textContent = 'Tidak ada musik terdeteksi';
    artist.textContent = 'Putar lagu di Spotify Web, YT Music, atau YouTube';
    source.textContent = 'TIDAK ADA LAGU';
    vinyl.classList.remove('playing');
    setIndicator('media', false);
    toggleBtn.disabled = true;
  }
}

// Update Sync Button label and styling
function updateSyncButtonState() {
  const btn = document.getElementById('btn-toggle-sync-active');
  if (currentSyncEnabled) {
    btn.textContent = 'Pause Sync';
    btn.className = 'action-btn pause-btn';
  } else {
    btn.textContent = 'Resume Sync';
    btn.className = 'action-btn pause-btn paused';
  }
}

// Update Lyrics visualization
function updateLyricsUI(activeLyric, lyricsState) {
  const prevEl = document.getElementById('lyric-prev');
  const currentEl = document.getElementById('lyric-current');
  const nextEl = document.getElementById('lyric-next');
  const badge = document.getElementById('lyrics-sync-type');
  const preview = document.getElementById('discord-status-preview');

  const emoji = document.getElementById('setting-emoji').value || '🎵';
  const showArtist = document.getElementById('setting-show-artist').checked;
  const songArtist = document.getElementById('track-artist').textContent;
  const songTitle = document.getElementById('track-title').textContent;

  if (lyricsState) {
    if (lyricsState.instrumental) {
      badge.textContent = 'Instrumental';
      badge.className = 'badge synced';
      
      prevEl.textContent = '...';
      currentEl.textContent = '[Lagu Instrumental - Tanpa Lirik]';
      nextEl.textContent = '...';
      preview.textContent = `${emoji} Instrumental`;
      return;
    }

    const isSynced = activeLyric ? activeLyric.isSynced : (lyricsState.syncedLyrics ? true : false);
    badge.textContent = isSynced ? 'Synced LRC' : 'Plain Text';
    badge.className = `badge ${isSynced ? 'synced' : ''}`;

    if (activeLyric && lyricsState.allLines && lyricsState.allLines.length > 0) {
      const { index, text, total } = activeLyric;
      currentEl.textContent = text;
      prevEl.textContent = index > 0 ? lyricsState.allLines[index - 1] : '...';
      nextEl.textContent = index < total - 1 ? lyricsState.allLines[index + 1] : '...';
      
      let previewText = text;
      if (showArtist && songTitle !== 'Tidak ada musik terdeteksi' && songArtist && songArtist !== 'Unknown Artist' && songArtist !== 'Putar lagu di Spotify Web, YT Music, atau YouTube') {
        previewText = `${text} - ${songArtist}`;
      }
      preview.textContent = `${emoji} ${previewText}`;
    } else {
      prevEl.textContent = '...';
      currentEl.textContent = 'Mempersiapkan sinkronisasi...';
      nextEl.textContent = '...';
      preview.textContent = `${emoji} Menyinkronkan...`;
    }
  } else {
    badge.textContent = 'Tidak Ada';
    badge.className = 'badge';
    
    prevEl.textContent = '...';
    currentEl.textContent = 'Lirik akan muncul di sini saat lagu diputar';
    nextEl.textContent = '...';
    
    if (songTitle !== 'Tidak ada musik terdeteksi') {
      preview.textContent = `${emoji} Lirik tidak ditemukan`;
    } else {
      preview.textContent = `${emoji} Menunggu musik...`;
    }
  }
}

// Load state from background script
async function loadState() {
  chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
    if (chrome.runtime.lastError || !response) {
      console.error('Error loading state:', chrome.runtime.lastError);
      return;
    }

    currentSyncEnabled = response.syncEnabled;
    activeAccountName = response.activeAccount;
    activeToken = response.activeToken;

    // Checkboxes & buttons sync
    document.getElementById('setting-sync-toggle').checked = currentSyncEnabled;
    
    // Load settings values
    const settings = response.settings;
    document.getElementById('setting-interval').value = settings.updateInterval.toString();
    document.getElementById('setting-show-artist').checked = settings.showArtist;
    document.getElementById('setting-romaji-toggle').checked = settings.romajiTranslation !== false;
    document.getElementById('setting-emoji').value = settings.emoji;
    
    // Load media sources checkboxes
    document.getElementById('setting-source-spotify').checked = settings.sourceSpotify;
    document.getElementById('setting-source-ytmusic').checked = settings.sourceYoutubeMusic;
    document.getElementById('setting-source-youtube').checked = settings.sourceYoutube;

    renderSavedProfiles(response.accounts, response.activeAccount);
    renderActiveProfile(response.activeAccount, response.activeUser);
    updateNowPlaying(response.currentSong);
    updateLyricsUI(response.activeLyric, response.lyricsState);
    renderLogs(response.logs);
  });
}

// Send connection request
async function connectAccount(name) {
  const btn = document.querySelector(`.connect-action-btn`);
  const originalText = btn.textContent;
  
  // Set connecting status visually
  document.querySelectorAll('.connect-action-btn').forEach(b => b.disabled = true);
  
  chrome.runtime.sendMessage({ type: 'CONNECT_ACCOUNT', name }, (response) => {
    document.querySelectorAll('.connect-action-btn').forEach(b => b.disabled = false);
    if (response && response.success) {
      loadState();
    } else {
      alert(`Gagal terhubung: ${response ? response.error : 'Timeout/Error'}`);
      loadState();
    }
  });
}

// Delete Profile Account
async function deleteAccount(name) {
  if (confirm(`Apakah Anda yakin ingin menghapus profil "${name}"?`)) {
    chrome.runtime.sendMessage({ type: 'DELETE_ACCOUNT', name }, (response) => {
      if (response && response.success) {
        loadState();
      }
    });
  }
}

// Form Add Account Submission
document.getElementById('form-add-account').addEventListener('submit', (e) => {
  e.preventDefault();
  
  const name = document.getElementById('acc-name').value.trim();
  const token = document.getElementById('acc-token').value.trim();
  
  if (!name || !token) return;
  
  chrome.runtime.sendMessage({ type: 'ADD_ACCOUNT', name, token }, (response) => {
    if (response && response.success) {
      // Clear inputs
      document.getElementById('acc-name').value = '';
      document.getElementById('acc-token').value = '';
      
      loadState();
      
      // Auto switch focus to profiles list by triggering click simulation if wanted,
      // but just loading state will display it. We can show an alert or just rely on log.
    } else {
      alert(`Error: ${response.error}`);
    }
  });
});

// Disconnect active session
document.getElementById('btn-disconnect').addEventListener('click', () => {
  if (confirm('Apakah Anda yakin ingin memutuskan koneksi status Discord?')) {
    chrome.runtime.sendMessage({ type: 'DISCONNECT' }, (response) => {
      if (response && response.success) {
        loadState();
      }
    });
  }
});

// Toggle Sync from Dashboard button
document.getElementById('btn-toggle-sync-active').addEventListener('click', () => {
  const newEnabled = !currentSyncEnabled;
  chrome.runtime.sendMessage({ type: 'TOGGLE_SYNC', enabled: newEnabled }, (response) => {
    if (response && response.success) {
      currentSyncEnabled = newEnabled;
      document.getElementById('setting-sync-toggle').checked = newEnabled;
      updateSyncButtonState();
    }
  });
});

// Toggle Sync from Settings checkbox
document.getElementById('setting-sync-toggle').addEventListener('change', (e) => {
  const enabled = e.target.checked;
  chrome.runtime.sendMessage({ type: 'TOGGLE_SYNC', enabled }, (response) => {
    if (response && response.success) {
      currentSyncEnabled = enabled;
      updateSyncButtonState();
    }
  });
});

// Save settings to background helper
function saveSettings() {
  const updateInterval = parseInt(document.getElementById('setting-interval').value, 10);
  const showArtist = document.getElementById('setting-show-artist').checked;
  const romajiTranslation = document.getElementById('setting-romaji-toggle').checked;
  const emoji = document.getElementById('setting-emoji').value;
  const sourceSpotify = document.getElementById('setting-source-spotify').checked;
  const sourceYoutubeMusic = document.getElementById('setting-source-ytmusic').checked;
  const sourceYoutube = document.getElementById('setting-source-youtube').checked;

  const settings = { 
    updateInterval, 
    showArtist, 
    romajiTranslation,
    emoji,
    sourceSpotify,
    sourceYoutubeMusic,
    sourceYoutube
  };

  chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings }, (response) => {
    if (chrome.runtime.lastError || !response || !response.success) {
      console.error('Error saving settings:', chrome.runtime.lastError);
    } else {
      // Refresh the lyrics UI to update status preview instantly
      chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
        if (response) {
          updateLyricsUI(response.activeLyric, response.lyricsState);
        }
      });
    }
  });
}

// Add event listeners for settings inputs
document.getElementById('setting-interval').addEventListener('change', saveSettings);
document.getElementById('setting-show-artist').addEventListener('change', saveSettings);
document.getElementById('setting-romaji-toggle').addEventListener('change', saveSettings);
document.getElementById('setting-emoji').addEventListener('change', saveSettings);
document.getElementById('setting-source-spotify').addEventListener('change', saveSettings);
document.getElementById('setting-source-ytmusic').addEventListener('change', saveSettings);
document.getElementById('setting-source-youtube').addEventListener('change', saveSettings);

// Clear logs console
document.getElementById('btn-clear-logs').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' }, (response) => {
    if (response && response.success) {
      document.getElementById('log-console').innerHTML = '<div class="log-item info"><span class="log-time">--:--:--</span><span class="log-text">Log aktivitas dibersihkan.</span></div>';
    }
  });
});

// Listen to runtime messages for real-time UI updates
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'LOGS_UPDATED':
      renderLogs(message.logs);
      break;
    case 'SONG_UPDATED':
      updateNowPlaying(message.currentSong);
      break;
    case 'LYRICS_LOADED':
      // Get state to get current active lyric alongside lyricsState
      chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
        if (response) {
          updateLyricsUI(response.activeLyric, response.lyricsState);
        }
      });
      break;
    case 'LYRIC_CHANGED':
      // Get state to fetch full lyricsState config
      chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
        if (response) {
          updateLyricsUI(message.activeLyric, response.lyricsState);
        }
      });
      break;
  }
});

// Load initial state on open
document.addEventListener('DOMContentLoaded', loadState);
