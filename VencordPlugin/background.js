import DiscordStatus from "./services/discord-status.js";
import LyricsSyncer from "./services/lyrics-syncer.js";
import LyricsFetcher from "./services/lyrics-fetcher.js";
import {
  transliterateLRC,
  transliteratePlain,
  translateLRC,
  translatePlain,
} from "./services/romaji-translator.js";

const statusClient = new DiscordStatus();
const syncer = new LyricsSyncer();
const fetcher = new LyricsFetcher();

let isInitialized = false;
let lastPlayerPing = 0;

// Display mode: "popup" (action popup window) or "panel" (floating in-page
// panel). In panel mode the action popup is cleared, so icon clicks fire
// chrome.action.onClicked instead of opening the popup.
async function applyDisplayMode(mode) {
  try {
    await chrome.action.setPopup({
      popup: mode === "panel" ? "" : "popup/popup.html",
    });
  } catch (err) {
    console.error("[Background] Error applying display mode:", err);
  }
}

// Panel mode: the toolbar icon toggles the floating panel. If the active tab
// has no content script (e.g. Instagram), inject it first, then toggle.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || typeof tab.id !== "number") return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PANEL" });
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });
      await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PANEL" });
    } catch (err) {
      console.error("[Background] Error opening floating panel:", err);
    }
  }
});

const DEFAULT_SETTINGS = {
  updateInterval: 10000,
  showArtist: true,
  emoji: "🎵",
  sourceSpotify: true,
  sourceYoutubeMusic: true,
  sourceYoutube: true,
  romajiTranslation: true,
  translationLanguage: "off",
  translationMode: "bilingual",
  resetSessionOnClose: true,
  displayMode: "panel",
};

function buildDiscordStatusText(lyricObj, song, settings) {
  let baseText = lyricObj?.text || "";
  const trans = lyricObj?.translation || "";

  if (
    settings.translationLanguage &&
    settings.translationLanguage !== "off" &&
    settings.translationMode === "bilingual" &&
    trans
  ) {
    baseText = `${baseText} (${trans})`;
  }

  if (settings.showArtist && song && song.artist) {
    const withArtist = `${baseText} - ${song.artist}`;
    // Keep full bilingual text readable if adding artist would exceed Discord's 128-char limit
    if (withArtist.length <= 128 || baseText.length > 120) {
      return withArtist;
    }
    return baseText;
  }

  return baseText;
}

// Monotonic counter: bumped whenever the song changes / sync is reset.
// Any async work started for an older generation is discarded.
let syncGeneration = 0;

// Tracks the songKey currently being fetched so heartbeats don't duplicate or cancel in-flight requests
let inFlightSongKey = null;

// Serialize PLAYER_STATE handling so concurrent heartbeats can't race each other
let playerQueue = Promise.resolve();

// Serialize log writes so concurrent events don't overwrite log history
let logQueue = Promise.resolve();

function songKey(song) {
  return song && song.title ? `${song.title}\u0000${song.artist || ""}` : "";
}

// ════════════════════════════════════════════════════════════════════════
// NATIVE WINDOWS 11 ACRYLIC LYRICS OVERLAY (VireoOverlay.exe via Native Messaging)
// ════════════════════════════════════════════════════════════════════════
const NATIVE_OVERLAY_HOST = "com.vireo.lyrics_overlay";
let nativeOverlayPort = null;
let nativeOverlayOpen = false;

function buildNativeOverlayPayload(song, lyricsState, activeLyric) {
  if (!song || !song.title) {
    return {
      type: "lyric",
      prev: "",
      active: "Play a song to display lyrics",
      trans: "",
      next: "",
      paused: false,
      muted: true,
    };
  }

  const paused = !!song.paused;
  const key = songKey(song);
  const matches = lyricsState && lyricsState.songKey === key;

  if (!matches || lyricsState.loading) {
    return {
      type: "lyric",
      prev: "",
      active: "Searching for lyrics...",
      trans: "",
      next: "",
      paused,
      muted: true,
    };
  }
  if (lyricsState.notFound) {
    return {
      type: "lyric",
      prev: "",
      active: "Lyrics not available",
      trans: "",
      next: "",
      paused,
      muted: true,
    };
  }
  if (lyricsState.instrumental) {
    return {
      type: "lyric",
      prev: "",
      active: "♪ Instrumental ♪",
      trans: "",
      next: "",
      paused,
      muted: true,
    };
  }

  const lines = Array.isArray(lyricsState.allLines) ? lyricsState.allLines : [];
  const transLines = Array.isArray(lyricsState.translatedLines)
    ? lyricsState.translatedLines
    : [];

  if (activeLyric && lines.length > 0) {
    if (activeLyric.isIntro || activeLyric.index === -1) {
      return {
        type: "lyric",
        prev: "",
        active: "♪ · · · ♪",
        trans: "",
        next: lines[0] || "",
        paused,
        muted: true,
      };
    }
    const idx =
      typeof activeLyric.index === "number" ? activeLyric.index : 0;
    return {
      type: "lyric",
      prev: idx > 0 ? lines[idx - 1] || "" : "",
      active: activeLyric.text || lines[idx] || "",
      trans: activeLyric.translation || transLines[idx] || "",
      next: idx + 1 < lines.length ? lines[idx + 1] || "" : "",
      paused,
      muted: false,
    };
  }

  if (lines.length > 0) {
    return {
      type: "lyric",
      prev: "",
      active: lines[0],
      trans: transLines[0] || "",
      next: lines[1] || "",
      paused,
      muted: false,
    };
  }

  return {
    type: "lyric",
    prev: "",
    active: "Preparing sync...",
    trans: "",
    next: "",
    paused,
    muted: true,
  };
}

async function pushStateToNativeOverlay() {
  if (!nativeOverlayPort || !nativeOverlayOpen) return;
  try {
    const data = await chrome.storage.local.get([
      "currentSong",
      "lyricsState",
      "activeLyric",
    ]);
    if (!nativeOverlayPort || !nativeOverlayOpen) return;
    const payload = buildNativeOverlayPayload(
      data.currentSong,
      data.lyricsState,
      data.activeLyric,
    );
    nativeOverlayPort.postMessage(payload);
  } catch (_) {}
}

function closeNativeOverlay() {
  const port = nativeOverlayPort;
  nativeOverlayPort = null;
  nativeOverlayOpen = false;
  if (port) {
    try {
      port.postMessage({ type: "close" });
    } catch (_) {}
    try {
      port.disconnect();
    } catch (_) {}
  }
  chrome.runtime
    .sendMessage({ type: "PIP_STATE_CHANGED", active: false })
    .catch(() => {});
}

function openNativeOverlay() {
  if (nativeOverlayPort && nativeOverlayOpen) {
    pushStateToNativeOverlay();
    return Promise.resolve({ success: true, active: true, mode: "native" });
  }

  if (!chrome.runtime || typeof chrome.runtime.connectNative !== "function") {
    return Promise.resolve({
      success: false,
      unavailable: true,
      error: "Native Messaging API unavailable",
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const port = chrome.runtime.connectNative(NATIVE_OVERLAY_HOST);
      nativeOverlayPort = port;

      const readyTimer = setTimeout(() => {
        if (nativeOverlayPort === port && !settled) {
          nativeOverlayOpen = true;
          pushStateToNativeOverlay();
          chrome.runtime
            .sendMessage({ type: "PIP_STATE_CHANGED", active: true })
            .catch(() => {});
          finish({ success: true, active: true, mode: "native" });
        }
      }, 450);

      port.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          clearTimeout(readyTimer);
          nativeOverlayOpen = true;
          pushStateToNativeOverlay();
          chrome.runtime
            .sendMessage({ type: "PIP_STATE_CHANGED", active: true })
            .catch(() => {});
          finish({ success: true, active: true, mode: "native" });
        } else if (msg.type === "closed") {
          clearTimeout(readyTimer);
          if (nativeOverlayPort === port) {
            nativeOverlayPort = null;
            nativeOverlayOpen = false;
            chrome.runtime
              .sendMessage({ type: "PIP_STATE_CHANGED", active: false })
              .catch(() => {});
          }
        }
      });

      port.onDisconnect.addListener(() => {
        clearTimeout(readyTimer);
        const errMsg = chrome.runtime.lastError?.message || "";
        const wasOpen = nativeOverlayOpen;
        if (nativeOverlayPort === port) {
          nativeOverlayPort = null;
          nativeOverlayOpen = false;
        }
        if (!settled) {
          finish({
            success: false,
            unavailable: true,
            error: errMsg || "Native overlay host not registered.",
          });
        } else if (wasOpen) {
          chrome.runtime
            .sendMessage({ type: "PIP_STATE_CHANGED", active: false })
            .catch(() => {});
        }
      });
    } catch (err) {
      nativeOverlayPort = null;
      nativeOverlayOpen = false;
      finish({
        success: false,
        unavailable: true,
        error: err ? String(err.message || err) : "Failed to connect native overlay",
      });
    }
  });
}

// Keep VireoOverlay.exe synced automatically whenever song, lyrics, or active line updates
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !nativeOverlayOpen) return;
  if (
    "activeLyric" in changes ||
    "lyricsState" in changes ||
    "currentSong" in changes
  ) {
    pushStateToNativeOverlay();
  }
});

// Last songKey a cover lookup was attempted for — the lookup must run at most
// once per song, but also for a song that was already playing across a reload
// (songChanged never fires for it, so its cover would stay missing forever).
let lastCoverLookupKey = "";

// Album cover fallback: iTunes Search API, then Deezer — both free, no key.
// Only used when the player page itself gives no artwork (state.cover empty).
function normCoverText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
async function fetchJsonTimeout(url, ms = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function fetchCoverFromApis(title, artist, url) {
  // 0) YouTube / YT Music: the video thumbnail is the cover art for most
  // music videos, and the video id is right there in the page URL — no API
  // call needed, and it works even when the page gives us no artwork at all.
  try {
    const u = new URL(url || "");
    if (u.hostname.includes("youtube.com")) {
      const id = u.searchParams.get("v");
      if (id) return `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
    }
  } catch (_) {}
  const query = encodeURIComponent([title, artist].filter(Boolean).join(" "));
  const nt = normCoverText(title);
  const na = normCoverText(artist);
  // 1) iTunes Search API
  const itunes = await fetchJsonTimeout(
    `https://itunes.apple.com/search?term=${query}&entity=song&limit=5`,
  );
  if (itunes && Array.isArray(itunes.results)) {
    let best = null;
    let bestScore = 0;
    for (const r of itunes.results) {
      if (!r.artworkUrl100) continue;
      let score = 0;
      const rt = normCoverText(r.trackName || "");
      const ra = normCoverText(r.artistName || "");
      if (rt && nt && (rt === nt || rt.includes(nt) || nt.includes(rt))) score += 2;
      if (ra && na && (ra === na || ra.includes(na) || na.includes(ra))) score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (best && bestScore >= 2)
      return best.artworkUrl100.replace("100x100bb.jpg", "600x600bb.jpg");
  }
  // 2) Deezer Search API
  const deezer = await fetchJsonTimeout(
    `https://api.deezer.com/search?q=${query}&limit=5`,
  );
  if (deezer && Array.isArray(deezer.data)) {
    let best = null;
    let bestScore = 0;
    for (const t of deezer.data) {
      if (!t.album || !t.album.cover_xl) continue;
      let score = 0;
      const rt = normCoverText(t.title || "");
      const ra = normCoverText((t.artist && t.artist.name) || "");
      if (rt && nt && (rt === nt || rt.includes(nt) || nt.includes(rt))) score += 2;
      if (ra && na && (ra === na || ra.includes(na) || na.includes(ra))) score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }
    if (best && bestScore >= 2) return best.album.cover_xl;
  }
  return "";
}
// Non-blocking: look up the cover, then attach it to the stored song if it is still playing.
async function fillCoverFromApis(state) {
  if (!state || state.cover || !state.title) return;
  const key = songKey(state);
  const cover = await fetchCoverFromApis(state.title, state.artist || "", state.url);
  if (!cover) return;
  const data = await chrome.storage.local.get(["currentSong"]);
  if (!data.currentSong || songKey(data.currentSong) !== key) return; // song already changed
  data.currentSong.cover = cover;
  await chrome.storage.local.set({ currentSong: data.currentSong });
  chrome.runtime
    .sendMessage({ type: "SONG_UPDATED", currentSong: data.currentSong, songChanged: false })
    .catch(() => {});
}

function estimatePosition(song) {
  if (!song) return 0;
  const base = Number.isFinite(song.position) ? song.position : 0;
  if (song.paused) return base;
  const elapsed = Math.max(0, Date.now() - (song.receivedAt || Date.now()));
  return base + elapsed;
}

// Ping a tab to see if it already has a live content script. Resolves
// true only when the tab answers PING. A tab with no listener rejects at
// once; a tab with an old script (no PING case) never answers, so the
// timeout treats it as absent and the re-inject cleans it up.
async function tabHasContentScript(tabId, timeoutMs = 500) {
  try {
    const reply = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: "PING" }),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    return !!(reply && reply.ok);
  } catch (_) {
    return false;
  }
}

/**
 * Inject content.js into already-open music tabs so users don't have to manually
 * refresh YouTube / YT Music / Spotify after installing or reloading the extension.
 */
async function injectContentScriptsToOpenTabs() {
  if (!chrome.scripting || !chrome.tabs) return;
  try {
    const tabs = await chrome.tabs.query({
      url: [
        "*://*.youtube.com/*",
        "*://music.youtube.com/*",
        "*://open.spotify.com/*",
      ],
    });
    for (const tab of tabs) {
      if (!tab.id) continue;
      // Skip tabs that already have a live content script (manifest
      // injection). Blindly re-injecting stacked a second instance on
      // every service-worker start — one extra panel per inject.
      if (await tabHasContentScript(tab.id)) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"],
        });
      } catch (_) {
        // Ignore restricted or unloaded tabs
      }
    }
  } catch (err) {
    console.warn("[Background] Could not query tabs for content script injection:", err);
  }
}

async function clearSongSession({
  clearDiscord = true,
  removeSong = true,
} = {}) {
  lastCoverLookupKey = "";
  syncGeneration++;
  inFlightSongKey = null;
  syncer.stop();
  if (clearDiscord && statusClient.hasToken()) {
    await statusClient.clearStatus();
  }
  const keys = removeSong
    ? ["currentSong", "lyricsState", "activeLyric"]
    : ["lyricsState", "activeLyric"];
  await chrome.storage.local.remove(keys);
  if (removeSong) {
    chrome.runtime
      .sendMessage({ type: "SONG_UPDATED", currentSong: null })
      .catch(() => {});
  }
  chrome.runtime
    .sendMessage({ type: "LYRICS_LOADED", lyricsState: null })
    .catch(() => {});
  chrome.runtime
    .sendMessage({ type: "LYRIC_CHANGED", activeLyric: null })
    .catch(() => {});
}

async function isTabAlive(tabId) {
  if (!tabId) return true; // Don't kill session if tabId wasn't captured yet
  try {
    const tab = await chrome.tabs.get(tabId);
    return !!tab;
  } catch (_) {
    return false;
  }
}

// Watchdog: only clears when the player tab is confirmed closed.
// (Allows 30s buffer for background tab timer throttling)
setInterval(async () => {
  if (!syncer._isRunning) return;
  if (lastPlayerPing === 0 || Date.now() - lastPlayerPing < 30000) return;
  const data = await chrome.storage.local.get(["currentSong"]);
  if (!data.currentSong || !data.currentSong.tabId) return;
  if (!(await isTabAlive(data.currentSong.tabId))) {
    console.log(
      "[Background] Watchdog: player tab is confirmed gone. Clearing session.",
    );
    await clearSongSession();
  }
}, 5000);

// Initialize status client and syncer state from storage
async function init() {
  if (isInitialized) return;
  isInitialized = true;

  const data = await chrome.storage.local.get([
    "activeToken",
    "syncEnabled",
    "currentSong",
    "lyricsState",
    "settings",
  ]);
  if (data.activeToken) {
    statusClient.setToken(data.activeToken);
  }

  // Restore updateInterval setting to statusClient
  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  statusClient.setMinInterval(settings.updateInterval);
  await applyDisplayMode(settings.displayMode || "panel");

  const syncEnabled = data.syncEnabled !== false;
  const alive = data.currentSong
    ? await isTabAlive(data.currentSong.tabId)
    : false;

  if (!alive || !data.currentSong) {
    // Player tab is gone -> wipe stale session and clear Discord status
    if (statusClient.hasToken()) {
      await statusClient.clearStatus();
    }
    await chrome.storage.local.remove([
      "currentSong",
      "lyricsState",
      "activeLyric",
    ]);
  } else if (data.currentSong.paused || !syncEnabled) {
    // Tab is still open (e.g. paused), keep song & lyrics in UI, just ensure Discord status is clean
    if (statusClient.hasToken()) {
      await statusClient.clearStatus();
    }
  }

  // Ensure open media tabs have an active content script reporting state
  injectContentScriptsToOpenTabs().catch(() => {});
}

// Log formatting and management helper (serialized to avoid race conditions)
function addLog(type, message) {
  logQueue = logQueue
    .then(async () => {
      const time = new Date().toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
      const logEntry = { time, type, message };

      const data = await chrome.storage.local.get(["logs"]);
      const logs = data.logs || [];
      logs.unshift(logEntry);
      if (logs.length > 50) logs.pop();

      await chrome.storage.local.set({ logs });

      // Notify popup if open
      chrome.runtime
        .sendMessage({ type: "LOGS_UPDATED", logs })
        .catch(() => {});
    })
    .catch((err) => console.error("[Background] Failed to write log:", err));
  return logQueue;
}

// Connect listeners to DiscordStatus
statusClient.on("status-updated", async (result) => {
  if (result.success) {
    await addLog("success", `✅ Discord: ${result.text}`);
  } else {
    await addLog(
      "error",
      `❌ Error: Failed to update status: ${result.error} (${result.text})`,
    );
  }
});

statusClient.on("status-queued", async (result) => {
  await addLog("queued", `⏳ Queued: ${result.text}`);
});

statusClient.on("status-discarded", async (result) => {
  await addLog("skipped", `⏩ Skipped: ${result.text}`);
});

// Connect listeners to LyricsSyncer
syncer.on("lineChanged", async (event) => {
  const gen = syncGeneration;
  console.log("[Background] Line changed:", event.text, "index:", event.index);

  const activeLyric = {
    text: event.text,
    translation: event.translation || "",
    index: event.index,
    total: event.total,
    isSynced: event.isSynced,
    isIntro: !!event.isIntro,
  };

  await chrome.storage.local.set({ activeLyric });
  if (gen !== syncGeneration) return; // song changed meanwhile

  chrome.runtime
    .sendMessage({
      type: "LYRIC_CHANGED",
      activeLyric,
    })
    .catch(() => {});

  if (statusClient.hasToken()) {
    // Paused: the lyric still updates in the popup, but nothing goes to Discord.
    const { syncEnabled } = await chrome.storage.local.get(["syncEnabled"]);
    if (syncEnabled === false) return;
    if (event.isIntro) {
      // Song is in intro / rhythm section before first lyric:
      // Clear Discord status immediately so old song lyrics don't linger
      await statusClient.clearStatus();
    } else {
      const data = await chrome.storage.local.get(["settings", "currentSong"]);
      if (gen !== syncGeneration || !syncer._isRunning) return; // stale line, drop it
      const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
      const statusText = buildDiscordStatusText(
        activeLyric,
        data.currentSong,
        settings,
      );

      await statusClient.updateStatus(statusText, settings.emoji);
    }
  }
});

// Disconnect from active Discord session ONLY (keep local song & lyrics syncing!)
async function disconnectActive() {
  if (statusClient.hasToken()) {
    await statusClient.clearStatus(true);
  }
  statusClient.setToken(null);
  await chrome.storage.local.remove([
    "activeAccount",
    "activeToken",
    "activeUser",
  ]);
  await addLog(
    "info",
    "Discord account disconnected (local lyrics sync remains active).",
  );
}

// Search and trigger lyrics synchronization
// NOTE: Lyrics are ALWAYS fetched and synced locally regardless of Discord connection.
//       Discord status updates are gated via statusClient.hasToken().
async function triggerSongSync(song) {
  const gen = ++syncGeneration;
  const key = songKey(song);
  inFlightSongKey = key;
  const isStale = () => gen !== syncGeneration;

  try {
    // Stop syncer for previous song
    syncer.stop();

    const data = await chrome.storage.local.get(["settings", "syncEnabled"]);
    // Pausing sync only stops Discord status — lyrics keep loading & showing.
    // (The old code deleted lyricsState here, which blanked the popup.)
    if (isStale()) {
      return;
    }

    // Broadcast explicit loading state so UI shows "Mencari lirik..." instead of "Tidak ditemukan"
    const loadingState = {
      songKey: key,
      loading: true,
      notFound: false,
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: false,
      allLines: [],
    };
    await chrome.storage.local.set({ lyricsState: loadingState });
    await chrome.storage.local.remove(["activeLyric"]);
    chrome.runtime
      .sendMessage({ type: "LYRICS_LOADED", lyricsState: loadingState })
      .catch(() => {});
    chrome.runtime
      .sendMessage({ type: "LYRIC_CHANGED", activeLyric: null })
      .catch(() => {});

    const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };

    await addLog("info", `Searching lyrics: "${song.title}" - ${song.artist}`);
    const result = await fetcher.fetchLyrics(
      song.title,
      song.artist,
      (song.duration || 0) / 1000,
    );
    if (isStale()) {
      console.log(`[Background] Discarding stale lyrics for "${song.title}"`);
      return;
    }

    const hasUsableLyrics =
      result &&
      result.success &&
      (result.instrumental || result.syncedLyrics || result.plainLyrics);

    if (hasUsableLyrics) {
      const rawSynced = result.syncedLyrics || null;
      const rawPlain = result.plainLyrics || null;
      const transLang =
        settings.translationLanguage === "id" ||
        settings.translationLanguage === "en"
          ? settings.translationLanguage
          : "off";
      const transMode = settings.translationMode || "bilingual";

      let primarySynced = rawSynced;
      let primaryPlain = rawPlain;
      let translatedSynced = null;
      let translatedPlain = null;

      if (!result.instrumental) {
        try {
          if (transLang !== "off" && transMode === "replace") {
            // Replace mode: primary lyric directly becomes the Indonesian / English translation
            if (rawSynced) {
              primarySynced = await translateLRC(rawSynced, transLang);
            } else if (rawPlain) {
              primaryPlain = await translatePlain(rawPlain, transLang);
            }
          } else {
            // Bilingual / UI-only / Off: run Romanization and Translation in parallel from original script
            const romajiTask = settings.romajiTranslation
              ? rawSynced
                ? transliterateLRC(rawSynced)
                : rawPlain
                  ? transliteratePlain(rawPlain)
                  : Promise.resolve(null)
              : Promise.resolve(null);

            const translateTask =
              transLang !== "off"
                ? rawSynced
                  ? translateLRC(rawSynced, transLang)
                  : rawPlain
                    ? translatePlain(rawPlain, transLang)
                    : Promise.resolve(null)
                : Promise.resolve(null);

            const [romajiOut, transOut] = await Promise.all([
              romajiTask,
              translateTask,
            ]);

            if (romajiOut) {
              if (rawSynced) primarySynced = romajiOut;
              else if (rawPlain) primaryPlain = romajiOut;
            }
            if (transOut) {
              if (rawSynced) translatedSynced = transOut;
              else if (rawPlain) translatedPlain = transOut;
            }
          }
        } catch (err) {
          console.error(
            "[Background] Romanization / translation pipeline failed:",
            err,
          );
        }
        if (isStale()) return;

        if (transLang !== "off") {
          const langLabel =
            transLang === "id" ? "Indonesian" : "English";
          await addLog("info", `🌐 Translation active: ${langLabel}.`);
          if (isStale()) return;
        }
      }

      const lState = {
        songKey: key,
        loading: false,
        notFound: false,
        syncedLyrics: primarySynced,
        plainLyrics: primaryPlain,
        translatedLyrics: translatedSynced || translatedPlain || null,
        instrumental: !!result.instrumental,
        allLines: [],
        translatedLines: [],
      };

      // Use the freshest playback info for this song (fetch may have taken a while)
      const latest = (await chrome.storage.local.get(["currentSong"]))
        .currentSong;
      if (isStale() || !latest || songKey(latest) !== key) return;
      const paused = !!latest.paused;
      const position = estimatePosition(latest);

      if (result.instrumental) {
        lState.allLines = ["[Instrumental]"];
        await chrome.storage.local.set({ lyricsState: lState });
        chrome.runtime
          .sendMessage({ type: "LYRICS_LOADED", lyricsState: lState })
          .catch(() => {});

        await addLog("success", "🎵 Instrumental track (no lyrics).");
        if (isStale()) return;
        // Paused: never push "Instrumental" to Discord either.
        if (statusClient.hasToken() && data.syncEnabled !== false) {
          if (!paused) {
            await statusClient.updateStatus("Instrumental", settings.emoji);
          } else {
            await statusClient.clearStatus();
          }
        }
      } else if (primarySynced) {
        syncer.loadSyncedLyrics(primarySynced, translatedSynced);
        lState.allLines = syncer.getAllLines();
        lState.translatedLines = syncer.getTranslatedLines();
        lState.timedLines = syncer.getTimedLines();
        await chrome.storage.local.set({ lyricsState: lState });
        chrome.runtime
          .sendMessage({ type: "LYRICS_LOADED", lyricsState: lState })
          .catch(() => {});

        await addLog("success", "✅ Synced lyrics found.");
        if (isStale()) return;
        if (!paused) {
          syncer.start(position);
        } else {
          const previewLine = syncer.peekAt(position);
          if (previewLine) {
            await chrome.storage.local.set({ activeLyric: previewLine });
            chrome.runtime
              .sendMessage({ type: "LYRIC_CHANGED", activeLyric: previewLine })
              .catch(() => {});
          }
          if (statusClient.hasToken()) {
            await statusClient.clearStatus();
          }
        }
      } else if (primaryPlain) {
        syncer.loadPlainLyrics(primaryPlain, translatedPlain);
        lState.allLines = syncer.getAllLines();
        lState.translatedLines = syncer.getTranslatedLines();
        await chrome.storage.local.set({ lyricsState: lState });
        chrome.runtime
          .sendMessage({ type: "LYRICS_LOADED", lyricsState: lState })
          .catch(() => {});

        await addLog("success", "ℹ️ Plain text lyrics found.");
        if (isStale()) return;
        if (!paused) {
          syncer.start();
        } else {
          const previewLine = syncer.peekAt(0);
          if (previewLine) {
            await chrome.storage.local.set({ activeLyric: previewLine });
            chrome.runtime
              .sendMessage({ type: "LYRIC_CHANGED", activeLyric: previewLine })
              .catch(() => {});
          }
          if (statusClient.hasToken()) {
            await statusClient.clearStatus();
          }
        }
      }
    } else {
      await addLog("error", `❌ Lyrics not found for "${song.title}".`);
      if (isStale()) return;
      const notFoundState = {
        songKey: key,
        loading: false,
        notFound: true,
        syncedLyrics: null,
        plainLyrics: null,
        instrumental: false,
        allLines: [],
      };
      await chrome.storage.local.set({ lyricsState: notFoundState });
      await chrome.storage.local.remove(["activeLyric"]);
      chrome.runtime
        .sendMessage({ type: "LYRICS_LOADED", lyricsState: notFoundState })
        .catch(() => {});
      chrome.runtime
        .sendMessage({ type: "LYRIC_CHANGED", activeLyric: null })
        .catch(() => {});
      if (statusClient.hasToken()) {
        await statusClient.clearStatus();
      }
    }
  } finally {
    if (gen === syncGeneration && inFlightSongKey === key) {
      inFlightSongKey = null;
    }
  }
}

/**
 * Ensure lyrics are loaded and synced for the current song state.
 * Recovers cleanly if lyricsState was missing, service worker restarted, or user seeked while paused.
 */
async function ensureLyricsAndSync(state) {
  const key = songKey(state);
  if (!key) return;

  const stored = await chrome.storage.local.get([
    "lyricsState",
    "activeLyric",
    "settings",
    "syncEnabled",
  ]);
  const l = stored.lyricsState;

  // Missing lyrics, wrong song, invalid cached LRC, or orphaned loading state after SW restart -> fetch now
  if (
    !l ||
    l.songKey !== key ||
    (l.loading && inFlightSongKey !== key) ||
    (l.syncedLyrics &&
      !fetcher.isValidSyncedLRC(l.syncedLyrics, (state.duration || 0) / 1000))
  ) {
    if (inFlightSongKey !== key) {
      triggerSongSync(state).catch((err) =>
        console.error("[Background] triggerSongSync recovery failed:", err),
      );
    }
    return;
  }

  // Still fetching or already confirmed not found for this song -> nothing to restart
  if (l.loading || l.notFound) {
    return;
  }

  const position = estimatePosition(state);

  if (state.paused) {
    if (syncer._isRunning) {
      syncer.stop();
      if (statusClient.hasToken()) {
        await statusClient.clearStatus();
      }
    }
    // Keep lyric preview accurate when paused or seeking while paused
    if (l.syncedLyrics) {
      if (!syncer._isSynced || syncer._lines.length === 0) {
        syncer.loadSyncedLyrics(l.syncedLyrics, l.translatedLyrics || null);
      }
      const previewLine = syncer.peekAt(position);
      if (
        previewLine &&
        (!stored.activeLyric || stored.activeLyric.index !== previewLine.index)
      ) {
        await chrome.storage.local.set({ activeLyric: previewLine });
        chrome.runtime
          .sendMessage({ type: "LYRIC_CHANGED", activeLyric: previewLine })
          .catch(() => {});
      }
    } else if (l.plainLyrics && !stored.activeLyric) {
      if (syncer._plainLines.length === 0) {
        syncer.loadPlainLyrics(l.plainLyrics, l.translatedLyrics || null);
      }
      const previewLine = syncer.peekAt(0);
      if (previewLine) {
        await chrome.storage.local.set({ activeLyric: previewLine });
        chrome.runtime
          .sendMessage({ type: "LYRIC_CHANGED", activeLyric: previewLine })
          .catch(() => {});
      }
    }
    return;
  }

  // Song is actively playing
  if (l.instrumental) {
    if (statusClient.hasToken() && stored.syncEnabled !== false) {
      const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
      await statusClient.updateStatus("Instrumental", settings.emoji);
    }
    return;
  }

  if (!syncer._isRunning) {
    if (l.syncedLyrics) {
      syncer.loadSyncedLyrics(l.syncedLyrics, l.translatedLyrics || null);
      syncer.start(position);
    } else if (l.plainLyrics) {
      syncer.loadPlainLyrics(l.plainLyrics, l.translatedLyrics || null);
      syncer.start();
    }
  } else {
    syncer.syncPosition(position);
  }
}

// Process state updates from Content Script (serialized)
function handlePlayerState(state) {
  playerQueue = playerQueue
    .then(() => processPlayerState(state))
    .catch((err) =>
      console.error("[Background] Error handling player state:", err),
    );
  return playerQueue;
}

async function processPlayerState(state) {
  await init();

  if (!state || !state.title) return; // nothing playable detected in this tab
  state.receivedAt = Date.now();

  const data = await chrome.storage.local.get([
    "syncEnabled",
    "currentSong",
    "settings",
  ]);

  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };

  // Check if this source/domain is allowed
  const domain = state.domain || "";
  let isSourceDisabled = false;
  if (domain.includes("spotify.com") && settings.sourceSpotify === false)
    isSourceDisabled = true;
  if (
    domain.includes("music.youtube.com") &&
    settings.sourceYoutubeMusic === false
  )
    isSourceDisabled = true;
  if (
    domain.includes("youtube.com") &&
    !domain.includes("music.youtube.com") &&
    settings.sourceYoutube === false
  )
    isSourceDisabled = true;

  if (isSourceDisabled) {
    const currentSong = data.currentSong;
    if (currentSong && currentSong.domain === state.domain) {
      await clearSongSession();
    }
    return;
  }

  const prevSong = data.currentSong;

  // Tab ownership: a paused/idle tab must not hijack the session of another tab that is playing
  if (
    prevSong &&
    prevSong.tabId &&
    state.tabId &&
    prevSong.tabId !== state.tabId
  ) {
    if (state.paused) return;
    if (
      !prevSong.paused &&
      (await isTabAlive(prevSong.tabId)) &&
      Date.now() - (prevSong.receivedAt || 0) < 6000
    ) {
      return; // the owning tab is still actively playing
    }
  }

  // Don't let a heartbeat with no cover wipe a cover the API lookup found:
  // content.js sends cover:'' when the page has no art, which would erase the
  // YouTube/iTunes/Deezer cover fillCoverFromApis attached moments earlier.
  if (!state.cover && prevSong && songKey(prevSong) === songKey(state) && prevSong.cover) {
    state.cover = prevSong.cover;
  }

  // Always update current song state in storage so Now Playing & Resume Sync stay responsive
  await chrome.storage.local.set({ currentSong: state });

  // Album cover: DOM art first (state.cover); otherwise look it up by title/artist.
  // Guarded per song, and NOT gated on songChanged — a song already playing
  // across an extension reload never triggers songChanged, so without this its
  // cover would stay missing forever.
  if (!state.cover && songKey(state) !== lastCoverLookupKey) {
    lastCoverLookupKey = songKey(state);
    fillCoverFromApis(state).catch(() => {});
  }

  const songChanged = songKey(prevSong) !== songKey(state);

  chrome.runtime
    .sendMessage({
      type: "SONG_UPDATED",
      currentSong: state,
      songChanged: songChanged,
    })
    .catch(() => {});

  // The sync toggle gates Discord status only — lyrics are fetched & displayed
  // even while paused. (We NEVER gate on activeToken here either.)
  if (songChanged) {
    triggerSongSync(state).catch((err) =>
      console.error("[Background] triggerSongSync failed:", err),
    );
  } else {
    if (prevSong && prevSong.paused !== state.paused) {
      if (state.paused) {
        await addLog("info", "⏸️ Playback paused.");
        syncer.stop();
        if (statusClient.hasToken()) {
          await statusClient.clearStatus();
        }
      } else {
        await addLog("info", "▶️ Playback resumed.");
      }
    }
    await ensureLyricsAndSync(state);
  }
}

// Process messages from Popup UI
async function handleMessage(message, sender) {
  await init();

  switch (message.type) {
    case "GET_STATE": {
      const data = await chrome.storage.local.get([
        "accounts",
        "activeAccount",
        "activeToken",
        "activeUser",
        "syncEnabled",
        "currentSong",
        "lyricsState",
        "activeLyric",
        "logs",
        "settings",
      ]);

      // Self-heal the cover too: if the popup opens on a song that has no cover
      // (e.g. it started before the cover code existed), look it up now.
      if (
        data.currentSong &&
        !data.currentSong.cover &&
        songKey(data.currentSong) !== lastCoverLookupKey
      ) {
        lastCoverLookupKey = songKey(data.currentSong);
        fillCoverFromApis(data.currentSong).catch(() => {});
      }

      // Self-heal if popup opens while a song is active and lyrics were never
      // fetched or the SW slept. NOT gated on syncEnabled: pausing only stops
      // Discord status — without this, opening the popup while paused left the
      // lyrics stuck on "Mempersiapkan lirik lagu..." forever.
      if (data.currentSong) {
        if (
          (!data.lyricsState ||
            data.lyricsState.songKey !== songKey(data.currentSong) ||
            (data.lyricsState.loading &&
              inFlightSongKey !== songKey(data.currentSong))) &&
          inFlightSongKey !== songKey(data.currentSong)
        ) {
          triggerSongSync(data.currentSong).catch((err) =>
            console.error("[Background] GET_STATE auto-sync failed:", err),
          );
        } else if (
          !syncer._isRunning &&
          !data.currentSong.paused &&
          data.lyricsState &&
          !data.lyricsState.loading &&
          !data.lyricsState.notFound
        ) {
          ensureLyricsAndSync(data.currentSong).catch((err) =>
            console.error("[Background] GET_STATE wake sync failed:", err),
          );
        }
      }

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
        settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
      };
    }

    case "PING_PLAYER": {
      const data = await chrome.storage.local.get(["currentSong"]);
      if (data.currentSong && data.currentSong.tabId) {
        chrome.tabs
          .sendMessage(data.currentSong.tabId, { type: "REQUEST_PLAYER_STATE" })
          .catch(() => {
            injectContentScriptsToOpenTabs().catch(() => {});
          });
      } else {
        injectContentScriptsToOpenTabs().catch(() => {});
      }
      return { success: true };
    }

    case "MEDIA_CONTROL": {
      const data = await chrome.storage.local.get(["currentSong"]);
      if (data.currentSong && data.currentSong.tabId) {
        const controlPayload = {
          type: "MEDIA_CONTROL",
          action: message.action,
        };
        if (typeof message.positionMs === "number" && Number.isFinite(message.positionMs)) {
          controlPayload.positionMs = message.positionMs;
        }
        try {
          await chrome.tabs.sendMessage(data.currentSong.tabId, controlPayload);
        } catch (_) {
          // No content script in the tab (stale tab from before the transport
          // feature) — inject it and retry once instead of dropping the click.
          await injectContentScriptsToOpenTabs().catch(() => {});
          chrome.tabs
            .sendMessage(data.currentSong.tabId, controlPayload)
            .catch(() => {});
        }
      }
      return { success: true };
    }

    case "ADD_ACCOUNT": {
      const { name, token } = message;
      if (!name || !token)
        return { success: false, error: "Name and token are required." };

      const data = await chrome.storage.local.get(["accounts"]);
      const accounts = data.accounts || {};
      accounts[name] = token;
      await chrome.storage.local.set({ accounts });
      await addLog("info", `Account profile "${name}" added.`);
      return { success: true, accounts };
    }

    case "DELETE_ACCOUNT": {
      const { name } = message;
      const data = await chrome.storage.local.get([
        "accounts",
        "activeAccount",
      ]);
      const accounts = data.accounts || {};
      delete accounts[name];

      let disconnected = false;
      if (data.activeAccount === name) {
        await disconnectActive();
        disconnected = true;
      }

      await chrome.storage.local.set({ accounts });
      await addLog("info", `Account profile "${name}" deleted.`);
      return { success: true, accounts, disconnected };
    }

    case "CONNECT_ACCOUNT": {
      const { name } = message;
      const data = await chrome.storage.local.get(["accounts"]);
      const accounts = data.accounts || {};
      const token = accounts[name];

      if (!token)
        return { success: false, error: "Account token not found." };

      await addLog("info", `Connecting to account "${name}"...`);

      const testClient = new DiscordStatus();
      testClient.setToken(token);
      const testResult = await testClient.testConnection();

      if (testResult.success) {
        statusClient.setToken(token);
        statusClient._connected = true;

        await chrome.storage.local.set({
          activeAccount: name,
          activeToken: token,
          activeUser: {
            username: testResult.user.username,
            globalName: testResult.user.globalName,
            avatar: testResult.user.avatar,
            id: testResult.user.id,
          },
        });

        await addLog(
          "success",
          `✅ Account "${name}" connected! User: ${testResult.user.globalName || testResult.user.username}`,
        );

        // Immediately sync current lyric to Discord if a song is playing (without wiping loaded lyrics)
        const songData = await chrome.storage.local.get([
          "currentSong",
          "lyricsState",
          "activeLyric",
          "syncEnabled",
          "settings",
        ]);
        const song = songData.currentSong;
        if (song && !song.paused && songData.syncEnabled !== false) {
          const l = songData.lyricsState;
          const settings = { ...DEFAULT_SETTINGS, ...(songData.settings || {}) };
          if (l && l.songKey === songKey(song) && !l.loading && !l.notFound) {
            await ensureLyricsAndSync(song);
            if (l.instrumental) {
              statusClient
                .updateStatus("Instrumental", settings.emoji)
                .catch(() => {});
            } else if (
              songData.activeLyric &&
              !songData.activeLyric.isIntro &&
              songData.activeLyric.text
            ) {
              const statusText = buildDiscordStatusText(
                songData.activeLyric,
                song,
                settings,
              );
              statusClient
                .updateStatus(statusText, settings.emoji)
                .catch(() => {});
            }
          } else {
            triggerSongSync(song).catch((err) =>
              console.error("[Background] triggerSongSync failed:", err),
            );
          }
        }

        return { success: true, user: testResult.user };
      } else {
        await addLog(
          "error",
          `❌ Failed to connect to "${name}": ${testResult.error}`,
        );
        return { success: false, error: testResult.error };
      }
    }

    case "DISCONNECT": {
      await disconnectActive();
      return { success: true };
    }

    case "TOGGLE_SYNC": {
      const { enabled } = message;
      await chrome.storage.local.set({ syncEnabled: enabled });

      if (enabled) {
        await addLog("info", "Lyrics sync enabled.");
        const songData = await chrome.storage.local.get([
          "currentSong",
          "lyricsState",
          "activeLyric",
          "settings",
        ]);
        const song = songData.currentSong;
        if (song) {
          ensureLyricsAndSync(song).catch((err) =>
            console.error("[Background] ensureLyricsAndSync failed:", err),
          );
          // Restore the current line to Discord immediately instead of waiting
          // for the next line change (the ticker keeps running while paused,
          // so syncPosition alone would not emit anything).
          const l = songData.lyricsState;
          const settings = { ...DEFAULT_SETTINGS, ...(songData.settings || {}) };
          if (
            statusClient.hasToken() &&
            !song.paused &&
            l &&
            l.songKey === songKey(song) &&
            !l.loading &&
            !l.notFound
          ) {
            if (l.instrumental) {
              statusClient
                .updateStatus("Instrumental", settings.emoji)
                .catch(() => {});
            } else if (
              songData.activeLyric &&
              !songData.activeLyric.isIntro &&
              songData.activeLyric.text
            ) {
              statusClient
                .updateStatus(
                  buildDiscordStatusText(songData.activeLyric, song, settings),
                  settings.emoji,
                )
                .catch(() => {});
            }
          }
        }
      } else {
        // Pausing only stops Discord status — the lyric ticker and the popup
        // keep running, so the lyrics stay visible and keep advancing.
        await addLog("info", "Lyrics sync paused.");
        if (statusClient.hasToken()) {
          await statusClient.clearStatus();
        }
      }
      return { success: true };
    }

    case "CLEAR_LOGS": {
      await chrome.storage.local.set({ logs: [] });
      return { success: true };
    }

    case "UPDATE_SETTINGS": {
      const { settings } = message;
      const prevData = await chrome.storage.local.get([
        "settings",
        "currentSong",
        "lyricsState",
        "activeLyric",
        "syncEnabled",
      ]);
      const prevSettings = { ...DEFAULT_SETTINGS, ...(prevData.settings || {}) };
      const fullSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };

      await chrome.storage.local.set({ settings: fullSettings });
      if (settings && typeof settings.updateInterval === "number") {
        statusClient.setMinInterval(settings.updateInterval);
      }
      if (
        settings &&
        settings.displayMode &&
        settings.displayMode !== prevSettings.displayMode
      ) {
        await applyDisplayMode(settings.displayMode);
      }

      // If current song is from a disabled source, clear it
      let isSourceDisabled = false;
      const currentSong = prevData.currentSong;
      if (currentSong && settings) {
        const domain = currentSong.domain || "";
        if (
          domain.includes("spotify.com") &&
          fullSettings.sourceSpotify === false
        )
          isSourceDisabled = true;
        if (
          domain.includes("music.youtube.com") &&
          fullSettings.sourceYoutubeMusic === false
        )
          isSourceDisabled = true;
        if (
          domain.includes("youtube.com") &&
          !domain.includes("music.youtube.com") &&
          fullSettings.sourceYoutube === false
        )
          isSourceDisabled = true;

        if (isSourceDisabled) {
          await clearSongSession();
          await addLog(
            "info",
            "Media source disabled. Sync stopped.",
          );
        }
      }

      if (currentSong && !isSourceDisabled) {
        const romajiChanged =
          prevSettings.romajiTranslation !== fullSettings.romajiTranslation;
        const translationChanged =
          prevSettings.translationLanguage !==
            fullSettings.translationLanguage ||
          prevSettings.translationMode !== fullSettings.translationMode;
        const missingLyrics =
          !prevData.lyricsState ||
          prevData.lyricsState.songKey !== songKey(currentSong);

        if (romajiChanged || translationChanged || missingLyrics) {
          // Re-process lyrics whenever Romanization or Translation settings changed
          triggerSongSync(currentSong).catch((err) => {
            console.error("[Background] Error re-triggering sync:", err);
          });
        } else if (
          prevData.syncEnabled !== false &&
          !currentSong.paused &&
          statusClient.hasToken()
        ) {
          // Apply new emoji / showArtist setting immediately on Discord without re-fetching lyrics
          if (prevData.lyricsState.instrumental) {
            statusClient
              .updateStatus("Instrumental", fullSettings.emoji)
              .catch(() => {});
          } else if (
            prevData.activeLyric &&
            !prevData.activeLyric.isIntro &&
            prevData.activeLyric.text
          ) {
            const statusText = buildDiscordStatusText(
              prevData.activeLyric,
              currentSong,
              fullSettings,
            );
            statusClient
              .updateStatus(statusText, fullSettings.emoji)
              .catch(() => {});
          }
        }
      }

      await addLog("info", "Settings updated.");
      return { success: true };
    }

    case "OPEN_NATIVE_OVERLAY": {
      return await openNativeOverlay();
    }

    case "CLOSE_NATIVE_OVERLAY": {
      closeNativeOverlay();
      return { success: true, active: false };
    }

    case "GET_NATIVE_OVERLAY_STATUS": {
      return { active: !!(nativeOverlayPort && nativeOverlayOpen) };
    }

    default:
      return { error: "Unknown message type" };
  }
}

// Orchestrate messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "PIP_STATE_CHANGED") {
    return false;
  }

  if (message.type === "PLAYER_STATE") {
    lastPlayerPing = Date.now();
    if (sender.tab) {
      message.state.tabId = sender.tab.id;
    }
    handlePlayerState(message.state).catch((err) => {
      console.error("[Background] Error handling player state:", err);
    });
    return false; // Synchronous
  }

  if (message.type === "PLAYER_CLOSED" || message.type === "PLAYER_STOPPED") {
    const senderTabId = sender.tab ? sender.tab.id : null;
    const isClosed = message.type === "PLAYER_CLOSED";
    playerQueue = playerQueue
      .then(async () => {
        const data = await chrome.storage.local.get(["currentSong"]);
        if (!data.currentSong) return;
        if (
          senderTabId &&
          data.currentSong.tabId &&
          data.currentSong.tabId !== senderTabId
        ) {
          return; // Ignore close/stop events from non-owning tabs
        }
        console.log(
          `[Background] ${message.type} received for active player tab.`,
        );
        syncGeneration++;
        inFlightSongKey = null;
        lastCoverLookupKey = "";
        syncer.stop();
        if (statusClient.hasToken()) {
          await statusClient.clearStatus(isClosed);
        }
        await chrome.storage.local.remove([
          "currentSong",
          "lyricsState",
          "activeLyric",
        ]);
        chrome.runtime
          .sendMessage({ type: "SONG_UPDATED", currentSong: null })
          .catch(() => {});
        chrome.runtime
          .sendMessage({ type: "LYRICS_LOADED", lyricsState: null })
          .catch(() => {});
        chrome.runtime
          .sendMessage({ type: "LYRIC_CHANGED", activeLyric: null })
          .catch(() => {});
      })
      .catch((err) => {
        console.error("[Background] Error handling player close/stop:", err);
      });
    return false;
  }

  // Handle popup messages asynchronously
  handleMessage(message, sender).then(sendResponse);
  return true;
});

// Clear connection / status when playing tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const data = await chrome.storage.local.get(["currentSong"]);
  if (data.currentSong && data.currentSong.tabId === tabId) {
    await addLog("info", "Media player tab closed.");
    await clearSongSession();
  }
});

// Clear connection / status when playing tab navigates to a non-music URL
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const data = await chrome.storage.local.get(["currentSong"]);
    if (data.currentSong && data.currentSong.tabId === tabId) {
      const isMediaUrl =
        changeInfo.url.includes("spotify.com") ||
        changeInfo.url.includes("music.youtube.com") ||
        changeInfo.url.includes("youtube.com");
      if (!isMediaUrl) {
        await addLog("info", "Tab navigated away from media player.");
        await clearSongSession();
      }
    }
  }
});

// Clear Discord status when extension is disabled, suspended, or reloaded
chrome.runtime.onSuspend.addListener(() => {
  console.log(
    "[Background] Extension suspending or reloading. Clearing Discord status.",
  );
  syncer.stop();
  if (statusClient.hasToken()) {
    statusClient.clearStatus(true);
  }
});

// Clear sessions on browser startup (Reset active token on close)
chrome.runtime.onStartup.addListener(async () => {
  console.log(
    "[Background] Browser started. Checking resetSessionOnClose setting.",
  );
  const data = await chrome.storage.local.get(["settings"]);
  const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  await applyDisplayMode(settings.displayMode || "panel");
  if (settings.resetSessionOnClose) {
    await chrome.storage.local.remove([
      "activeToken",
      "activeAccount",
      "activeUser",
      "currentSong",
      "lyricsState",
      "activeLyric",
    ]);
    await addLog(
      "info",
      "Extension started. Previous session reset (Reset Session on Close enabled).",
    );
  } else {
    await addLog("info", "Extension started. Previous session restored.");
  }
  injectContentScriptsToOpenTabs().catch(() => {});
});

// Clear sessions on extension install / update and inject content scripts into open media tabs
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install" || details.reason === "update") {
    const data = await chrome.storage.local.get(["settings"]);
    const settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    if (settings.resetSessionOnClose) {
      await chrome.storage.local.remove([
        "activeToken",
        "activeAccount",
        "activeUser",
        "currentSong",
        "lyricsState",
        "activeLyric",
      ]);
      await addLog("info", "Extension installed/updated. Session reset.");
    }
  }
  injectContentScriptsToOpenTabs().catch(() => {});
});
