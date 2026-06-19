/**
 * Lyric Sync — Frontend Application Logic
 * Handles UI interactions, IPC communication, and state management.
 */

// ── State ──
const state = {
  syncEnabled: false,
  discordConnected: false,
  currentTrack: null,
  currentLyricIndex: -1,
  lyricsLines: [],
  searchResults: [],
  logEntries: []
};

// ── DOM References ──
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const dom = {
  // Titlebar
  btnMinimize: $('#btn-minimize'),
  btnClose: $('#btn-close'),
  indicatorMedia: $('#indicator-media'),
  indicatorDiscord: $('#indicator-discord'),

  // Tabs
  tabs: $$('.tab'),
  panels: $$('.panel'),

  // Now Playing
  disc: $('#disc'),
  npTitle: $('#np-title'),
  npArtist: $('#np-artist'),
  npSource: $('#np-source'),
  btnSync: $('#btn-sync'),
  syncIcon: $('#sync-icon'),
  syncLabel: $('#sync-label'),

  // Lyrics
  lyricsContent: $('#lyrics-content'),
  lyricsBadge: $('#lyrics-badge'),
  currentLine: $('#current-line'),
  currentLineText: $('#current-line-text'),

  // Status Log
  logEntries: $('#log-entries'),
  btnClearLog: $('#btn-clear-log'),

  // Search
  searchInput: $('#search-input'),
  btnSearch: $('#btn-search'),
  searchResults: $('#search-results'),

  // Settings
  tokenInput: $('#token-input'),
  btnConnect: $('#btn-connect'),
  btnDisconnect: $('#btn-disconnect'),
  discordStatus: $('#discord-status'),
  discordUserInfo: $('#discord-user-info'),
  activeAccountCard: $('#active-account-card'),
  activeAvatar: $('#active-avatar'),
  activeAvatarPlaceholder: $('#active-avatar-placeholder'),
  activeName: $('#active-name'),
  activeMeta: $('#active-meta'),
  accountsList: $('#accounts-list'),
  btnToggleAddAccount: $('#btn-toggle-add-account'),
  addAccountForm: $('#add-account-form'),
  btnClearAllData: $('#btn-clear-all-data'),
  settingInterval: $('#setting-interval'),
  settingAutoclear: $('#setting-autoclear'),
  settingShowartist: $('#setting-showartist'),
  settingEmoji: $('#setting-emoji')
};

// ═══════════════════════════
// Tab Navigation
// ═══════════════════════════

dom.tabs.forEach(tab => {
  tab.addEventListener('click', () => {
    const tabName = tab.dataset.tab;
    
    // Update tab buttons
    dom.tabs.forEach(t => t.classList.remove('tab--active'));
    tab.classList.add('tab--active');

    // Update panels
    dom.panels.forEach(p => p.classList.remove('panel--active'));
    $(`#panel-${tabName}`).classList.add('panel--active');
  });
});

// ═══════════════════════════
// Titlebar Buttons
// ═══════════════════════════

dom.btnMinimize?.addEventListener('click', () => {
  // Electron's minimize is handled via the main process
  // For frameless windows, we use IPC if needed
  const { remote } = window;
  // Simple approach: the window minimize is handled by Electron
  document.querySelector('.titlebar').dispatchEvent(new Event('minimize'));
});

dom.btnClose?.addEventListener('click', () => {
  window.close();
});

// ═══════════════════════════
// Sync Toggle
// ═══════════════════════════

dom.btnSync.addEventListener('click', async () => {
  state.syncEnabled = !state.syncEnabled;
  
  try {
    await window.api.toggleSync(state.syncEnabled);
  } catch (err) {
    addLog('error', `Failed to toggle sync: ${err.message}`);
    state.syncEnabled = !state.syncEnabled; // revert
  }

  updateSyncButton();
});

function updateSyncButton() {
  if (state.syncEnabled) {
    dom.btnSync.classList.add('sync-btn--active');
    dom.syncIcon.textContent = '⏸';
    dom.syncLabel.textContent = 'Pause Sync';
    dom.disc.classList.add('now-playing__disc--spinning');
  } else {
    dom.btnSync.classList.remove('sync-btn--active');
    dom.syncIcon.textContent = '▶';
    dom.syncLabel.textContent = 'Start Sync';
    dom.disc.classList.remove('now-playing__disc--spinning');
  }
}

// ═══════════════════════════
// Track Changed Event
// ═══════════════════════════

window.api.onTrackChanged((track) => {
  state.currentTrack = track;
  
  if (!track) {
    dom.npTitle.textContent = 'No song detected';
    dom.npArtist.textContent = 'Start playing music to begin';
    dom.npSource.textContent = '';
    dom.disc.classList.remove('now-playing__disc--spinning');
    return;
  }
  
  dom.npTitle.textContent = track.title;
  dom.npArtist.textContent = track.artist;
  dom.npSource.textContent = track.source === 'smtc' 
    ? '🖥️ Detected via Windows Media' 
    : track.source === 'manual-search'
    ? '🔍 Manual Search'
    : '✏️ Manual Input';

  if (state.syncEnabled) {
    dom.disc.classList.add('now-playing__disc--spinning');
  }

  addLog('info', `🎵 Now playing: ${track.artist} — ${track.title}`);
});

// ═══════════════════════════
// Lyrics Events
// ═══════════════════════════

window.api.onLyricsLoaded((data) => {
  state.lyricsLines = data.lines || [];
  state.currentLyricIndex = -1;

  if (data.notFound) {
    dom.lyricsContent.innerHTML = `
      <div class="lyrics-panel__empty">
        <span class="lyrics-panel__empty-icon">😞</span>
        <p>No lyrics found for "${data.title}"</p>
        <p style="font-size:11px; margin-top:4px;">Try searching manually in the Search tab</p>
      </div>
    `;
    dom.lyricsBadge.textContent = 'Not Found';
    dom.currentLine.style.display = 'none';
    return;
  }

  dom.lyricsBadge.textContent = data.hasSynced ? '⏱ Synced' : '📝 Plain';

  if (state.lyricsLines.length > 0) {
    renderLyrics();
    dom.currentLine.style.display = 'block';
    addLog('info', `📝 Loaded ${state.lyricsLines.length} lyric lines (${data.hasSynced ? 'synced' : 'plain'})`);
  } else {
    dom.lyricsContent.innerHTML = `
      <div class="lyrics-panel__empty">
        <span class="lyrics-panel__empty-icon">📝</span>
        <p>Lyrics loaded but empty</p>
      </div>
    `;
    dom.currentLine.style.display = 'none';
  }
});

window.api.onLyricLineChanged((data) => {
  state.currentLyricIndex = data.index;

  // Update current line display
  dom.currentLineText.textContent = data.text;
  dom.currentLine.style.display = 'block';

  // Update lyrics panel highlighting
  updateLyricsHighlight(data.index);
});

function renderLyrics() {
  dom.lyricsContent.innerHTML = state.lyricsLines.map((line, i) => `
    <div class="lyric-line" data-index="${i}" id="lyric-${i}">${escapeHtml(line)}</div>
  `).join('');
}

function updateLyricsHighlight(activeIndex) {
  // Remove all active states
  const allLines = dom.lyricsContent.querySelectorAll('.lyric-line');
  allLines.forEach(el => el.classList.remove('lyric-line--active'));

  // Add active to current line
  const activeLine = dom.lyricsContent.querySelector(`#lyric-${activeIndex}`);
  if (activeLine) {
    activeLine.classList.add('lyric-line--active');
    
    // Smooth scroll to active line
    activeLine.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

// ═══════════════════════════
// Discord Status Updates
// ═══════════════════════════

window.api.onStatusUpdate((data) => {
  if (data.success) {
    addLog('success', `✅ Discord status: "${data.text}"`);
  } else {
    addLog('error', `❌ Status update failed: ${data.error}`);
  }
});

window.api.onStatusQueued((data) => {
  addLog('warning', `⏳ Queued Discord status: "${data.text}" (rate limit)`);
});

window.api.onStatusDiscarded((data) => {
  addLog('info', `⏩ Skipped: "${data.text}" (superseded by newer lyric)`);
});

// ═══════════════════════════
// Sync State Changes
// ═══════════════════════════

window.api.onSyncStateChanged((data) => {
  state.syncEnabled = data.enabled;
  updateSyncButton();
  addLog('info', data.enabled ? '▶ Sync started' : '⏸ Sync paused');
});

// ═══════════════════════════
// Media Detection Status
// ═══════════════════════════

window.api.onMediaDetectionStatus((data) => {
  const dot = dom.indicatorMedia.querySelector('.indicator__dot');
  if (data.available) {
    dot.classList.remove('indicator__dot--inactive', 'indicator__dot--warning');
    dot.classList.add('indicator__dot--active');

    const methodLabels = {
      'smtc': '🖥️ Media detection active (Windows SMTC)',
      'window-title': '🔍 Media detection active (Window Title)',
      'auto': '🔄 Media detection started (auto-detect)'
    };
    addLog('info', methodLabels[data.method] || '🖥️ Media detection active');
  } else {
    dot.classList.remove('indicator__dot--inactive', 'indicator__dot--active');
    dot.classList.add('indicator__dot--warning');
    addLog('info', '⚠️ Auto-detection unavailable. Use Search tab for manual mode.');
  }
});

// ═══════════════════════════
// Errors
// ═══════════════════════════

window.api.onError((data) => {
  addLog('error', `❌ ${data.message}`);
});

// ═══════════════════════════
// Search
// ═══════════════════════════

dom.btnSearch.addEventListener('click', performSearch);
dom.searchInput.addEventListener('keypress', (e) => {
  if (e.key === 'Enter') performSearch();
});

async function performSearch() {
  const query = dom.searchInput.value.trim();
  if (!query) return;

  dom.searchResults.innerHTML = '<div class="search-loading">Searching</div>';
  dom.btnSearch.disabled = true;

  try {
    const results = await window.api.searchSong(query);
    state.searchResults = results;

    if (results.length === 0) {
      dom.searchResults.innerHTML = `
        <div class="search-empty">
          <p>No results found for "${escapeHtml(query)}"</p>
          <p style="font-size:12px; margin-top:4px;">Try a different search term</p>
        </div>
      `;
    } else {
      renderSearchResults(results);
    }
  } catch (err) {
    dom.searchResults.innerHTML = `
      <div class="search-empty">
        <p>Search error: ${escapeHtml(err.message)}</p>
      </div>
    `;
  }

  dom.btnSearch.disabled = false;
}

function renderSearchResults(results) {
  dom.searchResults.innerHTML = results.map((r, i) => `
    <div class="search-result" data-id="${r.id}">
      <div class="search-result__info">
        <div class="search-result__title">${escapeHtml(r.title)}</div>
        <div class="search-result__artist">${escapeHtml(r.artist)}${r.album ? ` • ${escapeHtml(r.album)}` : ''}</div>
      </div>
      <div class="search-result__meta">
        <span class="search-result__badge ${r.hasSynced ? 'search-result__badge--synced' : 'search-result__badge--plain'}">
          ${r.hasSynced ? '⏱ Synced' : '📝 Plain'}
        </span>
        <button class="search-result__use" data-id="${r.id}">Use</button>
      </div>
    </div>
  `).join('');

  // Add click handlers
  dom.searchResults.querySelectorAll('.search-result__use').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const songId = btn.dataset.id;
      btn.textContent = '...';
      btn.disabled = true;

      try {
        await window.api.selectSong(parseInt(songId));
        addLog('info', '🔍 Song selected from search');
        
        // Switch to dashboard tab
        dom.tabs.forEach(t => t.classList.remove('tab--active'));
        dom.tabs[0].classList.add('tab--active');
        dom.panels.forEach(p => p.classList.remove('panel--active'));
        $('#panel-dashboard').classList.add('panel--active');
      } catch (err) {
        addLog('error', `Failed to select song: ${err.message}`);
      }

      btn.textContent = 'Use';
      btn.disabled = false;
    });
  });
}

// ═══════════════════════════
// Settings — Discord Account Manager
// ═══════════════════════════

// Render saved accounts list & active account state
async function refreshAccountsUI() {
  try {
    const data = await window.api.getAccounts();
    
    // Update active account UI
    if (data.connected && data.activeUser) {
      state.discordConnected = true;
      updateDiscordIndicator(true);
      
      dom.discordStatus.textContent = 'Connected';
      dom.discordStatus.className = 'settings-group__status settings-group__status--connected';
      
      dom.activeAccountCard.style.display = 'flex';
      
      const user = data.activeUser;
      const name = user.globalName || user.username;
      dom.activeName.textContent = name;
      dom.activeMeta.textContent = 'Connected';
      
      if (user.avatar) {
        dom.activeAvatar.src = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`;
        dom.activeAvatar.style.display = 'block';
        dom.activeAvatarPlaceholder.style.display = 'none';
      } else {
        dom.activeAvatar.style.display = 'none';
        dom.activeAvatarPlaceholder.textContent = name.substring(0, 1);
        dom.activeAvatarPlaceholder.style.display = 'flex';
      }
    } else {
      state.discordConnected = false;
      updateDiscordIndicator(false);
      
      dom.discordStatus.textContent = 'Not Connected';
      dom.discordStatus.className = 'settings-group__status settings-group__status--disconnected';
      
      dom.activeAccountCard.style.display = 'none';
    }
    
    // Render saved accounts list
    if (data.accounts && data.accounts.length > 0) {
      dom.accountsList.innerHTML = data.accounts.map(acc => {
        const isActive = acc.id === data.activeAccountId && data.connected;
        const name = acc.globalName || acc.username;
        const avatarHtml = acc.avatar 
          ? `<img class="account-avatar" src="https://cdn.discordapp.com/avatars/${acc.id}/${acc.avatar}.png" alt="Avatar" />`
          : `<div class="account-avatar-placeholder" style="font-size: 13px;">${escapeHtml(name.substring(0, 1))}</div>`;
          
        return `
          <div class="account-item ${isActive ? 'account-item--active' : ''}" data-id="${acc.id}">
            <div class="account-profile">
              ${avatarHtml}
              <div class="account-details">
                <div class="account-name">${escapeHtml(name)}</div>
                <div class="account-item__meta">${isActive ? 'Active' : 'Saved'}</div>
              </div>
            </div>
            <div class="account-item__actions">
              ${!isActive ? `<button class="account-item__btn-select" data-id="${acc.id}">Select</button>` : ''}
              <button class="account-item__btn-delete" data-id="${acc.id}" title="Delete Account">✕</button>
            </div>
          </div>
        `;
      }).join('');
      
      // Add event listeners to accounts list buttons
      dom.accountsList.querySelectorAll('.account-item__btn-select').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const accountId = btn.dataset.id;
          btn.textContent = '...';
          btn.disabled = true;
          
          try {
            const result = await window.api.selectAccount(accountId);
            if (result.success) {
              addLog('success', `🟢 Switched to account: ${result.user.globalName || result.user.username}`);
            } else {
              addLog('error', `❌ Failed to switch account: ${result.error}`);
            }
          } catch (err) {
            addLog('error', `❌ Error switching account: ${err.message}`);
          }
          await refreshAccountsUI();
        });
      });
      
      dom.accountsList.querySelectorAll('.account-item__btn-delete').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const accountId = btn.dataset.id;
          if (confirm('Delete this account from saved list?')) {
            try {
              await window.api.deleteAccount(accountId);
              addLog('info', '🗑️ Account deleted from saved list');
            } catch (err) {
              addLog('error', `❌ Failed to delete account: ${err.message}`);
            }
            await refreshAccountsUI();
          }
        });
      });
      
    } else {
      dom.accountsList.innerHTML = '<div class="accounts-list__empty">No saved accounts</div>';
    }
  } catch (err) {
    console.error('Failed to load accounts list:', err);
  }
}

// Toggle Add Account form visibility
dom.btnToggleAddAccount?.addEventListener('click', () => {
  const isHidden = dom.addAccountForm.style.display === 'none';
  dom.addAccountForm.style.display = isHidden ? 'block' : 'none';
  dom.btnToggleAddAccount.textContent = isHidden ? '➖ Hide Form' : '➕ Add Discord Account';
});

// Connect and Save Account
dom.btnConnect.addEventListener('click', async () => {
  const token = dom.tokenInput.value.trim();
  if (!token) {
    dom.discordUserInfo.textContent = '⚠️ Please enter a token';
    dom.discordUserInfo.style.color = 'var(--yellow)';
    return;
  }

  dom.btnConnect.textContent = 'Connecting...';
  dom.btnConnect.disabled = true;

  try {
    const result = await window.api.addAccount(token);
    
    if (result.success) {
      dom.discordUserInfo.textContent = `✅ Connected as ${result.account.globalName || result.account.username}`;
      dom.discordUserInfo.style.color = 'var(--green)';
      dom.tokenInput.value = '';
      
      // Hide form
      dom.addAccountForm.style.display = 'none';
      dom.btnToggleAddAccount.textContent = '➕ Add Discord Account';
      
      addLog('success', `🟢 Connected & Saved Account: ${result.account.globalName || result.account.username}`);
      await refreshAccountsUI();
    } else {
      dom.discordUserInfo.textContent = `❌ ${result.error}`;
      dom.discordUserInfo.style.color = 'var(--red)';
      addLog('error', `Discord connection failed: ${result.error}`);
    }
  } catch (err) {
    dom.discordUserInfo.textContent = `❌ Error: ${err.message}`;
    dom.discordUserInfo.style.color = 'var(--red)';
  }

  dom.btnConnect.textContent = 'Connect & Save';
  dom.btnConnect.disabled = false;
});

// Disconnect active account
dom.btnDisconnect.addEventListener('click', async () => {
  try {
    await window.api.disconnectAccount();
    addLog('info', '🔴 Discord disconnected');
    await refreshAccountsUI();
  } catch (err) {
    addLog('error', `Failed to disconnect: ${err.message}`);
  }
});

// Reset application data (clear config & cookies)
dom.btnClearAllData.addEventListener('click', async () => {
  if (confirm('⚠️ WARNING: Clear all cookies, cache, and saved accounts? This will restart the connection state.')) {
    try {
      await window.api.clearAllData();
      addLog('success', '🗑️ Session cleaned & accounts reset!');
      dom.tokenInput.value = '';
      dom.discordUserInfo.textContent = '';
      await refreshAccountsUI();
    } catch (err) {
      addLog('error', `Failed to reset application: ${err.message}`);
    }
  }
});

function updateDiscordIndicator(connected) {
  const dot = dom.indicatorDiscord.querySelector('.indicator__dot');
  if (connected) {
    dot.classList.remove('indicator__dot--inactive');
    dot.classList.add('indicator__dot--active');
  } else {
    dot.classList.remove('indicator__dot--active');
    dot.classList.add('indicator__dot--inactive');
  }
}

// ═══════════════════════════
// Settings — Other
// ═══════════════════════════

dom.settingInterval.addEventListener('change', () => {
  saveSettings();
});

dom.settingAutoclear.addEventListener('change', () => {
  saveSettings();
});

dom.settingShowartist.addEventListener('change', () => {
  saveSettings();
});

dom.settingEmoji.addEventListener('change', () => {
  saveSettings();
});

async function saveSettings() {
  const newSettings = {
    updateInterval: parseInt(dom.settingInterval.value),
    autoClear: dom.settingAutoclear.checked,
    showArtist: dom.settingShowartist.checked,
    emoji: dom.settingEmoji.value
  };

  try {
    await window.api.updateSettings(newSettings);
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}

// ═══════════════════════════
// Status Log
// ═══════════════════════════

function addLog(type, message) {
  const now = new Date();
  const time = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
  
  const entry = document.createElement('div');
  entry.className = `status-log__entry status-log__entry--${type}`;
  entry.innerHTML = `
    <span class="status-log__time">${time}</span>
    <span>${escapeHtml(message)}</span>
  `;

  dom.logEntries.appendChild(entry);
  dom.logEntries.scrollTop = dom.logEntries.scrollHeight;

  // Keep only last 50 entries
  while (dom.logEntries.children.length > 50) {
    dom.logEntries.removeChild(dom.logEntries.firstChild);
  }
}

dom.btnClearLog.addEventListener('click', () => {
  dom.logEntries.innerHTML = '';
  addLog('info', 'Log cleared');
});

// ═══════════════════════════
// Utilities
// ═══════════════════════════

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ═══════════════════════════
// Copy Code Button
// ═══════════════════════════

const btnCopyCode = $('#btn-copy-code');
if (btnCopyCode) {
  btnCopyCode.addEventListener('click', async () => {
    const codeEl = $('#console-code');
    if (!codeEl) return;

    try {
      if (window.api && typeof window.api.writeClipboard === 'function') {
        window.api.writeClipboard(codeEl.textContent);
      } else {
        await navigator.clipboard.writeText(codeEl.textContent);
      }

      // Visual feedback
      btnCopyCode.textContent = '✅ Copied!';
      btnCopyCode.classList.add('code-copy-btn--copied');

      setTimeout(() => {
        btnCopyCode.textContent = '📋 Copy';
        btnCopyCode.classList.remove('code-copy-btn--copied');
      }, 2000);
    } catch {
      // Fallback: select the text manually
      const range = document.createRange();
      range.selectNodeContents(codeEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      btnCopyCode.textContent = '⚠️ Select & Ctrl+C';
      setTimeout(() => {
        btnCopyCode.textContent = '📋 Copy';
      }, 3000);
    }
  });
}

// ═══════════════════════════
// Initialize
// ═══════════════════════════

async function init() {
  try {
    // Load accounts and connection state
    await refreshAccountsUI();

    // Load settings
    const settings = await window.api.getSettings();
    dom.settingInterval.value = settings.updateInterval.toString();
    dom.settingAutoclear.checked = settings.autoClear;
    dom.settingShowartist.checked = settings.showArtist;
    dom.settingEmoji.value = settings.emoji;

    // Check sync state
    const syncState = await window.api.getSyncState();
    state.syncEnabled = syncState.enabled;
    updateSyncButton();

    if (syncState.currentTrack) {
      state.currentTrack = syncState.currentTrack;
      dom.npTitle.textContent = syncState.currentTrack.title;
      dom.npArtist.textContent = syncState.currentTrack.artist;
    }

  } catch (err) {
    console.error('Init error:', err);
    addLog('error', `Initialization error: ${err.message}`);
  }
}

// Run init when DOM is ready
document.addEventListener('DOMContentLoaded', init);
