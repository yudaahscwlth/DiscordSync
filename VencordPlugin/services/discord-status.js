import EventEmitter from './event-emitter.js';

/**
 * DiscordStatus — Updates Discord Custom Status via the undocumented user API.
 * 
 * ⚠️ WARNING: This uses Discord's internal API endpoints with a user token.
 * This is against Discord's Terms of Service and may result in account termination.
 * Use at your own risk.
 */
export default class DiscordStatus extends EventEmitter {
  constructor() {
    super();
    this._token = null;
    this._lastUpdate = 0;
    this._minInterval = 10000; // Minimum 10 seconds between updates (rate limit safety)
    this._pendingUpdate = null;
    this._pendingTimer = null;
    this._connected = false;
    this._apiBase = 'https://discord.com/api/v9';
    this._statusCleared = false;
    this._epoch = 0;              // Incremented on every clear; stale sends are dropped
    this._current = null;         // { text, emoji } currently shown on Discord
    this._refreshTimer = null;    // Keeps auto-expiring status alive while playing
    this._expireMs = 45000;
    this._refreshMs = 30000;
  }

  /**
   * Set the Discord user token
   * @param {string} token 
   */
  setToken(token) {
    this._token = token;
    this._connected = false;
    this._statusCleared = false;
    this._stopRefresh();
    this._current = null;
    this.clearPending();
  }

  /**
   * Get whether a token is set
   */
  hasToken() {
    return !!this._token;
  }

  /**
   * Test the token by fetching user info
   * @returns {Promise<object>} User info or error
   */
  async testConnection() {
    if (!this._token) {
      return { success: false, error: 'No token set' };
    }

    try {
      const response = await fetch(`${this._apiBase}/users/@me`, {
        headers: {
          'Authorization': this._token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });

      if (!response.ok) {
        const text = await response.text();
        return { success: false, error: `HTTP ${response.status}: ${text}` };
      }

      const user = await response.json();
      this._connected = true;

      return {
        success: true,
        user: {
          id: user.id,
          username: user.username,
          globalName: user.global_name,
          discriminator: user.discriminator,
          avatar: user.avatar
        }
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Update the Discord Custom Status with a lyric line.
   * Rate-limited to prevent Discord API abuse.
   * 
   * @param {string} text - The status text (max 128 chars)
   * @param {string} emoji - Emoji name (default: 🎵)
   */
  async updateStatus(text, emoji = '🎵') {
    if (!this._token) {
      console.log('[DiscordStatus] No token set, skipping update');
      return { success: false, error: 'No token' };
    }

    const normalizedEmoji = emoji ? emoji.trim() : null;

    // Truncate text to 128 chars (Discord limit)
    const statusText = text.length > 128 ? text.substring(0, 125) + '...' : text;

    // Same text and emoji already shown -> nothing to do (refresh timer keeps it alive)
    if (!this._statusCleared && this._current && this._current.text === statusText && this._current.emoji === normalizedEmoji && !this._pendingUpdate) {
      return { success: true, unchanged: true };
    }

    const now = Date.now();
    const timeSinceLastUpdate = now - this._lastUpdate;

    if (timeSinceLastUpdate < this._minInterval) {
      // If there was already a pending update, notify that it was superseded/skipped
      if (this._pendingUpdate && this._pendingUpdate.text !== statusText) {
        this.emit('status-discarded', { text: this._pendingUpdate.text });
      }

      // Queue the update for later
      this._pendingUpdate = { text: statusText, emoji: normalizedEmoji };
      
      this.emit('status-queued', { text: statusText });
      
      if (!this._pendingTimer) {
        const delay = this._minInterval - timeSinceLastUpdate;
        const epoch = this._epoch;
        this._pendingTimer = setTimeout(async () => {
          this._pendingTimer = null;
          if (this._pendingUpdate && epoch === this._epoch) {
            const pending = this._pendingUpdate;
            this._pendingUpdate = null;
            await this._sendStatusUpdate(pending.text, pending.emoji);
          }
        }, delay);
      }

      return { success: true, queued: true };
    }

    return this._sendStatusUpdate(statusText, normalizedEmoji);
  }

  /**
   * Periodically re-send the current status so the auto-expiry never fires while playing.
   */
  _startRefresh() {
    this._stopRefresh();
    this._refreshTimer = setInterval(() => {
      if (!this._token || this._statusCleared || !this._current) return;
      if (Date.now() - this._lastUpdate < this._refreshMs - 1000) return;
      this._sendStatusUpdate(this._current.text, this._current.emoji, true);
    }, 5000);
  }

  _stopRefresh() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  /**
   * Send the actual PATCH request to Discord
   */
  async _sendStatusUpdate(text, emoji, isRefresh = false) {
    const epoch = this._epoch;
    try {
      this._lastUpdate = Date.now();
      // Auto-expire: Discord server will automatically clear the status
      // if extension is closed, crashed, reloaded, or network drops.
      // While playing, _startRefresh() keeps extending it.
      const expiresAt = new Date(Date.now() + this._expireMs).toISOString();
      const customStatus = {
        text: text,
        expires_at: expiresAt
      };
      if (emoji) {
        customStatus.emoji_name = emoji;
      }
      const body = {
        custom_status: customStatus
      };

      const response = await fetch(`${this._apiBase}/users/@me/settings`, {
        method: 'PATCH',
        headers: {
          'Authorization': this._token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(body)
      });

      // A clear happened while this request was in flight -> undo our update
      if (epoch !== this._epoch) {
        console.log('[DiscordStatus] Stale update landed after clear, re-clearing.');
        this._statusCleared = false;
        await this.clearStatus();
        return { success: false, error: 'stale', text };
      }

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[DiscordStatus] Update failed: ${response.status} ${errorText}`);

        // Rate limited: retry once after Discord's retry_after
        if (response.status === 429) {
          let retryMs = 5000;
          try { retryMs = Math.ceil((JSON.parse(errorText).retry_after || 5) * 1000); } catch (_) {}
          this._lastUpdate = Date.now() + retryMs - this._minInterval;
          this._pendingUpdate = { text, emoji };
          if (!this._pendingTimer) {
            this._pendingTimer = setTimeout(async () => {
              this._pendingTimer = null;
              if (this._pendingUpdate && epoch === this._epoch) {
                const p = this._pendingUpdate;
                this._pendingUpdate = null;
                await this._sendStatusUpdate(p.text, p.emoji);
              }
            }, retryMs);
          }
        }

        const result = { success: false, error: `HTTP ${response.status}`, text: text };
        if (!isRefresh) this.emit('status-updated', result);
        return result;
      }

      console.log(`[DiscordStatus] Status ${isRefresh ? 'refreshed' : 'updated'}: ${text}`);
      this._statusCleared = false;
      this._current = { text, emoji };
      if (!this._refreshTimer) this._startRefresh();
      const result = { success: true, text: text };
      if (!isRefresh) this.emit('status-updated', result);
      return result;
    } catch (err) {
      console.error('[DiscordStatus] Update error:', err.message);
      const result = { success: false, error: err.message, text: text };
      if (!isRefresh) this.emit('status-updated', result);
      return result;
    }
  }

  /**
   * Clear the custom status (restore to original or empty)
   */
  async clearStatus(useKeepalive = false) {
    if (!this._token) return;

    this._epoch++;
    this.clearPending();
    this._stopRefresh();
    this._current = null;

    if (this._statusCleared) return;
    this._statusCleared = true;

    try {
      this._lastUpdate = Date.now();
      const body = {
        custom_status: null
      };

      await fetch(`${this._apiBase}/users/@me/settings`, {
        method: 'PATCH',
        keepalive: useKeepalive,
        headers: {
          'Authorization': this._token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(body)
      });

      console.log('[DiscordStatus] Status cleared completely');
    } catch (err) {
      this._statusCleared = false;
      console.error('[DiscordStatus] Clear error:', err.message);
    }
  }

  /**
   * Cancel any pending update timers
   */
  clearPending() {
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    this._pendingUpdate = null;
  }

  /**
   * Set minimum interval between updates (in milliseconds)
   */
  setMinInterval(ms) {
    this._minInterval = Math.max(0, ms);
  }
}
