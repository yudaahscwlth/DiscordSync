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
    toggleEye.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M53.92,34.62A8,8,0,1,0,42.08,45.38L61.32,66.55C25,88.84,9.38,123.2,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208a127.11,127.11,0,0,0,52.07-10.83l22,24.21a8,8,0,1,0,11.84-10.76Zm47.33,75.84,41.67,45.85a32,32,0,0,1-41.67-45.85ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.16,133.16,0,0,1,25,128c4.69-8.79,19.66-33.39,47.35-49.38l18,19.75a48,48,0,0,0,63.66,70l14.73,16.2A112,112,0,0,1,128,192Zm6-95.43a8,8,0,0,1,3-15.72,48.16,48.16,0,0,1,38.77,42.64,8,8,0,0,1-7.22,8.71,6.39,6.39,0,0,1-.75,0,8,8,0,0,1-8-7.26A32.09,32.09,0,0,0,134,96.57Zm113.28,34.69c-.42.94-10.55,23.37-33.36,43.8a8,8,0,1,1-10.67-11.92A132.77,132.77,0,0,0,231.05,128a133.15,133.15,0,0,0-23.12-30.77C185.67,75.19,158.78,64,128,64a118.37,118.37,0,0,0-19.36,1.57A8,8,0,1,1,106,49.79,134,134,0,0,1,128,48c34.88,0,66.57,13.26,91.66,38.35,18.83,18.83,27.3,37.62,27.65,38.41A8,8,0,0,1,247.31,131.26Z"/></svg>';
  } else {
    tokenInput.type = 'password';
    toggleEye.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M247.31,124.76c-.35-.79-8.82-19.58-27.65-38.41C194.57,61.26,162.88,48,128,48S61.43,61.26,36.34,86.35C17.51,105.18,9,124,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208s66.57-13.26,91.66-38.34c18.83-18.83,27.3-37.61,27.65-38.4A8,8,0,0,0,247.31,124.76ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.47,133.47,0,0,1,25,128,133.33,133.33,0,0,1,48.07,97.25C70.33,75.19,97.22,64,128,64s57.67,11.19,79.93,33.25A133.46,133.46,0,0,1,231.05,128C223.84,141.46,192.43,192,128,192Zm0-112a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z"/></svg>';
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
  
  // Scroll position is left natural so it stays in place when updated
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
    if (isCurrent) {
      connectBtn.className = 'disconnect-action-btn';
      connectBtn.textContent = 'Putuskan';
      connectBtn.addEventListener('click', disconnectAccountSession);
    } else {
      connectBtn.className = 'connect-action-btn';
      connectBtn.textContent = 'Sambungkan';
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
    let avatarHtml = `<div class="profile-avatar-placeholder"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M230.92,212c-15.23-26.33-38.7-45.21-66.09-54.16a72,72,0,1,0-73.66,0C63.78,166.78,40.31,185.66,25.08,212a8,8,0,1,0,13.85,8c18.84-32.56,52.14-52,89.07-52s70.23,19.44,89.07,52a8,8,0,1,0,13.85-8ZM72,96a56,56,0,1,1,56,56A56.06,56.06,0,0,1,72,96Z"/></svg></div>`;
    if (activeUser.avatar) {
      const avatarUrl = `https://cdn.discordapp.com/avatars/${activeUser.id}/${activeUser.avatar}.png?size=256`;
      avatarHtml = `<div class="profile-avatar-placeholder"><img src="${avatarUrl}" class="profile-avatar" onerror="this.src='https://cdn.discordapp.com/embed/avatars/0.png';"></div>`;
    }
    
    details.innerHTML = `
      ${avatarHtml}
      <div class="profile-text">
        <span class="profile-name">${activeUser.globalName || activeUser.username}</span>
        <span class="profile-status">Profil: ${activeAccount}</span>
      </div>
    `;
    disconnectBtn.style.display = 'block';
    
    // Set Discord status indicator to online
    setIndicator('discord', true);
  } else {
    details.innerHTML = `
      <div class="profile-avatar-placeholder"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M140,180a12,12,0,1,1-12-12A12,12,0,0,1,140,180ZM128,72c-22.06,0-40,16.15-40,36v4a8,8,0,0,0,16,0v-4c0-11,10.77-20,24-20s24,9,24,20-10.77,20-24,20a8,8,0,0,0-8,8v8a8,8,0,0,0,16,0v-.72c18.24-3.35,32-17.9,32-35.28C168,88.15,150.06,72,128,72Zm104,56A104,104,0,1,1,128,24,104.11,104.11,0,0,1,232,128Zm-16,0a88,88,0,1,0-88,88A88.1,88.1,0,0,0,216,128Z"/></svg></div>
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

  let emoji = document.getElementById('setting-emoji').value || '🎵';
  if (emoji === 'custom') {
    emoji = document.getElementById('setting-emoji-custom').value.trim() || '🎵';
  }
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
    document.getElementById('setting-session-reset').checked = settings.resetSessionOnClose !== false;
    document.getElementById('setting-romaji-toggle').checked = settings.romajiTranslation !== false;
    // Load emoji settings
    const currentEmoji = settings.emoji;
    const select = document.getElementById('setting-emoji');
    const customInput = document.getElementById('setting-emoji-custom');
    const predefinedOptions = ['🎵', '🎶', '🎤', '🎧', '💜', '✨'];
    if (predefinedOptions.includes(currentEmoji)) {
      select.value = currentEmoji;
      customInput.style.display = 'none';
      customInput.value = '';
    } else {
      select.value = 'custom';
      customInput.style.display = 'block';
      customInput.value = currentEmoji || '';
    }
    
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

// Custom Confirmation Dialog Function
function showCustomConfirm(title, message) {
  return new Promise((resolve) => {
    const modal = document.getElementById('custom-confirm-modal');
    const titleEl = document.getElementById('confirm-title');
    const messageEl = document.getElementById('confirm-message');
    const btnCancel = document.getElementById('btn-confirm-cancel');
    const btnOk = document.getElementById('btn-confirm-ok');

    titleEl.textContent = title;
    messageEl.textContent = message;
    modal.style.display = 'flex';

    function cleanUp(result) {
      modal.style.display = 'none';
      btnCancel.removeEventListener('click', onCancel);
      btnOk.removeEventListener('click', onOk);
      resolve(result);
    }

    function onCancel() {
      cleanUp(false);
    }

    function onOk() {
      cleanUp(true);
    }

    btnCancel.addEventListener('click', onCancel);
    btnOk.addEventListener('click', onOk);
  });
}

// Delete Profile Account
async function deleteAccount(name) {
  const confirmed = await showCustomConfirm('Hapus Profil', `Apakah Anda yakin ingin menghapus profil "${name}"?`);
  if (confirmed) {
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

// Disconnect session helper
async function disconnectAccountSession() {
  const confirmed = await showCustomConfirm('Putuskan Koneksi', 'Apakah Anda yakin ingin memutuskan koneksi status Discord?');
  if (confirmed) {
    chrome.runtime.sendMessage({ type: 'DISCONNECT' }, (response) => {
      if (response && response.success) {
        loadState();
      }
    });
  }
}

// Disconnect active session
document.getElementById('btn-disconnect').addEventListener('click', disconnectAccountSession);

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
  const resetSessionOnClose = document.getElementById('setting-session-reset').checked;
  const romajiTranslation = document.getElementById('setting-romaji-toggle').checked;
  let emoji = document.getElementById('setting-emoji').value;
  if (emoji === 'custom') {
    emoji = document.getElementById('setting-emoji-custom').value.trim() || '🎵';
  }
  const sourceSpotify = document.getElementById('setting-source-spotify').checked;
  const sourceYoutubeMusic = document.getElementById('setting-source-ytmusic').checked;
  const sourceYoutube = document.getElementById('setting-source-youtube').checked;

  const settings = { 
    updateInterval, 
    showArtist, 
    resetSessionOnClose,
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
document.getElementById('setting-session-reset').addEventListener('change', saveSettings);
document.getElementById('setting-romaji-toggle').addEventListener('change', saveSettings);
document.getElementById('setting-emoji').addEventListener('change', (e) => {
  const customInput = document.getElementById('setting-emoji-custom');
  if (e.target.value === 'custom') {
    customInput.style.display = 'block';
    customInput.focus();
  } else {
    customInput.style.display = 'none';
    saveSettings();
  }
});
document.getElementById('setting-emoji-custom').addEventListener('change', saveSettings);
document.getElementById('setting-emoji-custom').addEventListener('blur', saveSettings);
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
