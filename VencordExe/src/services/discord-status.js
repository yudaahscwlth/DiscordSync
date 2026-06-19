const { EventEmitter } = require('events');

/**
 * DiscordStatus — Updates Discord Custom Status via the undocumented user API.
 * 
 * ⚠️ WARNING: This uses Discord's internal API endpoints with a user token.
 * This is against Discord's Terms of Service and may result in account termination.
 * Use at your own risk.
 */
class DiscordStatus extends EventEmitter {
  constructor() {
    super();
    this._token = null;
    this._lastUpdate = 0;
    this._minInterval = 10000; // Minimum 10 seconds between updates (rate limit safety)
    this._pendingUpdate = null;
    this._pendingTimer = null;
    this._connected = false;
    this._originalStatus = null; // Store original status to restore later
    this._apiBase = 'https://discord.com/api/v9';
  }

  /**
   * Set the Discord user token
   * @param {string} token 
   */
  setToken(token) {
    this._token = token;
    this._connected = false;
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
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      if (!response.ok) {
        const text = await response.text();
        return { success: false, error: `HTTP ${response.status}: ${text}` };
      }

      const user = await response.json();
      this._connected = true;

      // Save original custom status
      await this._saveOriginalStatus();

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
   * Save the user's original custom status so we can restore it later
   */
  async _saveOriginalStatus() {
    try {
      const response = await fetch(`${this._apiBase}/users/@me/settings`, {
        headers: {
          'Authorization': this._token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });

      if (response.ok) {
        const settings = await response.json();
        this._originalStatus = settings.custom_status || null;
      }
    } catch {
      // Non-critical, just can't restore later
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

    // Truncate text to 128 chars (Discord limit)
    const statusText = text.length > 128 ? text.substring(0, 125) + '...' : text;

    const now = Date.now();
    const timeSinceLastUpdate = now - this._lastUpdate;

    if (timeSinceLastUpdate < this._minInterval) {
      // If there was already a pending update, notify that it was superseded/skipped
      if (this._pendingUpdate && this._pendingUpdate.text !== statusText) {
        this.emit('status-discarded', { text: this._pendingUpdate.text });
      }

      // Queue the update for later
      this._pendingUpdate = { text: statusText, emoji };
      
      this.emit('status-queued', { text: statusText });
      
      if (!this._pendingTimer) {
        const delay = this._minInterval - timeSinceLastUpdate;
        this._pendingTimer = setTimeout(async () => {
          this._pendingTimer = null;
          if (this._pendingUpdate) {
            const pending = this._pendingUpdate;
            this._pendingUpdate = null;
            await this._sendStatusUpdate(pending.text, pending.emoji);
          }
        }, delay);
      }

      return { success: true, queued: true };
    }

    return this._sendStatusUpdate(statusText, emoji);
  }

  /**
   * Send the actual PATCH request to Discord
   */
  async _sendStatusUpdate(text, emoji) {
    try {
      this._lastUpdate = Date.now();
      const body = {
        custom_status: {
          text: text,
          emoji_name: emoji,
          expires_at: null
        }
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

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[DiscordStatus] Update failed: ${response.status} ${errorText}`);
        const result = { success: false, error: `HTTP ${response.status}`, text: text };
        this.emit('status-updated', result);
        return result;
      }

      console.log(`[DiscordStatus] Status updated: ${text}`);
      const result = { success: true, text: text };
      this.emit('status-updated', result);
      return result;
    } catch (err) {
      console.error('[DiscordStatus] Update error:', err.message);
      const result = { success: false, error: err.message, text: text };
      this.emit('status-updated', result);
      return result;
    }
  }

  /**
   * Clear the custom status (restore to original or empty)
   */
  async clearStatus() {
    if (!this._token) return;

    // Cancel any pending updates
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    this._pendingUpdate = null;

    try {
      const body = {
        custom_status: this._originalStatus || null
      };

      await fetch(`${this._apiBase}/users/@me/settings`, {
        method: 'PATCH',
        headers: {
          'Authorization': this._token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(body)
      });

      console.log('[DiscordStatus] Status cleared/restored');
    } catch (err) {
      console.error('[DiscordStatus] Clear error:', err.message);
    }
  }

  /**
   * Set minimum interval between updates (in milliseconds)
   */
  setMinInterval(ms) {
    this._minInterval = Math.max(0, ms);
  }

  clearPending() {
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    this._pendingUpdate = null;
  }
}

module.exports = DiscordStatus;
