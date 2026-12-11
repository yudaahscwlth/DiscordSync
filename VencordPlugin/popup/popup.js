// Vireo Popup Handler

// Panel mode: when this page runs inside the floating in-page panel
// (iframe src popup.html?panel=1), the painted backdrop must go transparent
// so the host page shows through the glass.
const PANEL_MODE =
  new URLSearchParams(window.location.search).get("panel") === "1";
if (PANEL_MODE) document.body.classList.add("panel-mode");
// v30: the floating panel is 3 separate iframes (header / main / lyrics),
// each blurring the page behind itself. `part` says which slice this
// iframe shows; the body tag drives the per-part CSS.
const PANEL_PART = PANEL_MODE
  ? new URLSearchParams(window.location.search).get("part") || "main"
  : null;
if (PANEL_PART) document.body.setAttribute("data-panel-part", PANEL_PART);

let currentSyncEnabled = true;
let activeAccountName = null;
let activeToken = null;
let latestSong = null;
let latestLyricsState = null;
let latestActiveLyric = null;
let isPipActive = false;

// v30: tell the parent page (content script) how tall this part is, so it
// can size the iframe element to the card. The main part is capped at
// 480px — beyond that the pane scrolls inside the iframe (as in the
// browser-action popup). The header/lyrics parts are single cards with a
// natural height. A ResizeObserver catches every resize (song change, tab
// switch, lyric change).
// v32: measure the BODY, not documentElement. documentElement.scrollHeight
// is floored by the iframe viewport height, so the iframe could grow but
// never shrink (a feedback loop: the reported height kept the iframe tall,
// which kept scrollHeight tall). body.scrollHeight tracks the content
// both ways (measured 230 -> 204 -> 187 as lyrics shortened).
const PANEL_MAIN_MAX_HEIGHT = 480;
function measurePanelPartHeight() {
  if (PANEL_PART === "main") {
    const tabs = document.querySelector(".app-tabs");
    const pane = document.querySelector(".content-pane.active");
    if (tabs && pane) {
      const visible = [...pane.children].filter(
        (el) => getComputedStyle(el).display !== "none",
      );
      const last = visible[visible.length - 1];
      if (last) {
        const paneRect = pane.getBoundingClientRect();
        const lastRect = last.getBoundingClientRect();
        // Last card's bottom relative to the pane's content origin
        // (scrollTop added back so a scrolled pane still measures full).
        const paneContentH = lastRect.bottom - paneRect.top + pane.scrollTop;
        return Math.min(
          tabs.offsetHeight + paneContentH,
          PANEL_MAIN_MAX_HEIGHT,
        );
      }
      return Math.min(
        tabs.offsetHeight + pane.scrollHeight,
        PANEL_MAIN_MAX_HEIGHT,
      );
    }
  }
  return document.body.scrollHeight;
}
let lastReportedPanelHeight = 0;
function reportPanelPartHeight() {
  if (!PANEL_MODE || !PANEL_PART) return;
  const h = Math.ceil(measurePanelPartHeight());
  if (Number.isFinite(h) && h > 0 && h !== lastReportedPanelHeight) {
    lastReportedPanelHeight = h;
    window.parent.postMessage(
      { type: "PANEL_HEIGHT", part: PANEL_PART, height: h },
      "*",
    );
  }
}
if (PANEL_MODE && PANEL_PART) {
  // part=main has a 100vh body and reports height explicitly on content/tab changes;
  // observing body there would fire on every iframe height update unnecessarily.
  if (PANEL_PART !== "main") {
    new ResizeObserver(() => reportPanelPartHeight()).observe(document.body);
  }
  window.addEventListener("load", () => setTimeout(reportPanelPartHeight, 50));
}

// Parse LRC string into [{ time, text }] on the fly if timedLines wasn't cached yet
function parseTimedLinesFromLRC(lrcText) {
  if (!lrcText || typeof lrcText !== "string") return [];
  const lines = [];
  const tagRegex = /\[(\d{1,2}):(\d{2})(?:[\.:](\d{1,3}))?\]/g;
  for (const rawLine of lrcText.split("\n")) {
    const matches = [...rawLine.matchAll(tagRegex)];
    if (matches.length === 0) continue;
    const text = rawLine.replace(tagRegex, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      let ms = 0;
      if (m[3]) {
        ms = parseInt(m[3], 10);
        if (m[3].length === 1) ms *= 100;
        else if (m[3].length === 2) ms *= 10;
      }
      lines.push({ time: (min * 60 + sec) * 1000 + ms, text });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

// Compute live active lyric at the exact current playback millisecond for zero-lag UI
function computeLiveSyncedLyric(song, lyricsState) {
  if (!song || !lyricsState || !lyricsState.syncedLyrics) return null;
  if (!lyricsState.timedLines || lyricsState.timedLines.length === 0) {
    lyricsState.timedLines = parseTimedLinesFromLRC(lyricsState.syncedLyrics);
  }
  const timed = lyricsState.timedLines;
  if (!timed || timed.length === 0) return null;

  const basePos = Number.isFinite(song.position) ? song.position : 0;
  const elapsed = song.paused
    ? 0
    : Math.max(0, Date.now() - (song.receivedAt || Date.now()));
  const currentPosMs = basePos + elapsed;

  let idx = -1;
  for (let i = 0; i < timed.length; i++) {
    if (timed[i].time <= currentPosMs) {
      idx = i;
    } else {
      break;
    }
  }

  if (idx === -1) {
    return {
      text: "♪ (Intro / Musik) ♪",
      translation: "",
      index: -1,
      total: timed.length,
      isSynced: true,
      isIntro: true,
    };
  }

  return {
    text: timed[idx].text,
    translation: timed[idx].translation || "",
    index: idx,
    total: timed.length,
    isSynced: true,
    isIntro: false,
  };
}

// Tab switcher
let tabLeaveTimer = null;
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.classList.contains("active")) return;
    const targetTab = btn.getAttribute("data-tab");
    const nextPane = document.getElementById(targetTab);
    if (!nextPane) return;

    const prevPane = document.querySelector(".content-pane.active");

    if (tabLeaveTimer) {
      clearTimeout(tabLeaveTimer);
      tabLeaveTimer = null;
    }
    document.querySelectorAll(".content-pane.leaving").forEach((p) => {
      p.classList.remove("leaving");
      p.style.top = "";
    });

    // Deactivate all tabs
    document
      .querySelectorAll(".tab-btn")
      .forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    if (
      PANEL_MODE &&
      PANEL_PART === "main" &&
      prevPane &&
      prevPane !== nextPane
    ) {
      // Cross-fade outgoing pane in place so shrinking the card never flashes empty glass.
      const tabsH = document.querySelector(".app-tabs")?.offsetHeight || 0;
      prevPane.style.top = tabsH + "px";
      prevPane.classList.add("leaving");
      prevPane.classList.remove("active");
      nextPane.classList.add("active");
      tabLeaveTimer = setTimeout(() => {
        prevPane.classList.remove("leaving");
        prevPane.style.top = "";
        tabLeaveTimer = null;
      }, 220);
    } else {
      document
        .querySelectorAll(".content-pane")
        .forEach((p) => p.classList.remove("active"));
      nextPane.classList.add("active");
    }

    if (PANEL_MODE && PANEL_PART === "main") {
      const h = Math.ceil(measurePanelPartHeight());
      if (Number.isFinite(h) && h > 0) {
        lastReportedPanelHeight = h;
      }
      window.parent.postMessage(
        { type: "PANEL_TAB", tab: targetTab, height: h },
        "*",
      );
    } else {
      reportPanelPartHeight();
    }
  });
});

// Eye Toggle for Token visibility
const tokenInput = document.getElementById("acc-token");
const toggleEye = document.getElementById("btn-toggle-token-visibility");
toggleEye.addEventListener("click", () => {
  if (tokenInput.type === "password") {
    tokenInput.type = "text";
    toggleEye.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M53.92,34.62A8,8,0,1,0,42.08,45.38L61.32,66.55C25,88.84,9.38,123.2,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208a127.11,127.11,0,0,0,52.07-10.83l22,24.21a8,8,0,1,0,11.84-10.76Zm47.33,75.84,41.67,45.85a32,32,0,0,1-41.67-45.85ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.16,133.16,0,0,1,25,128c4.69-8.79,19.66-33.39,47.35-49.38l18,19.75a48,48,0,0,0,63.66,70l14.73,16.2A112,112,0,0,1,128,192Zm6-95.43a8,8,0,0,1,3-15.72,48.16,48.16,0,0,1,38.77,42.64,8,8,0,0,1-7.22,8.71,6.39,6.39,0,0,1-.75,0,8,8,0,0,1-8-7.26A32.09,32.09,0,0,0,134,96.57Zm113.28,34.69c-.42.94-10.55,23.37-33.36,43.8a8,8,0,1,1-10.67-11.92A132.77,132.77,0,0,0,231.05,128a133.15,133.15,0,0,0-23.12-30.77C185.67,75.19,158.78,64,128,64a118.37,118.37,0,0,0-19.36,1.57A8,8,0,1,1,106,49.79,134,134,0,0,1,128,48c34.88,0,66.57,13.26,91.66,38.35,18.83,18.83,27.3,37.62,27.65,38.41A8,8,0,0,1,247.31,131.26Z"/></svg>';
  } else {
    tokenInput.type = "password";
    toggleEye.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M247.31,124.76c-.35-.79-8.82-19.58-27.65-38.41C194.57,61.26,162.88,48,128,48S61.43,61.26,36.34,86.35C17.51,105.18,9,124,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208s66.57-13.26,91.66-38.34c18.83-18.83,27.3-37.61,27.65-38.4A8,8,0,0,0,247.31,124.76ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.47,133.47,0,0,1,25,128,133.33,133.33,0,0,1,48.07,97.25C70.33,75.19,97.22,64,128,64s57.67,11.19,79.93,33.25A133.46,133.46,0,0,1,231.05,128C223.84,141.46,192.43,192,128,192Zm0-112a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z"/></svg>';
  }
});

// Guide Box Toggle & Copy Snippet
const guideBox = document.getElementById("token-guide-box");
document
  .getElementById("link-token-instructions")
  .addEventListener("click", (e) => {
    e.preventDefault();
    guideBox.style.display = "block";
    reportPanelPartHeight();
    // Scroll ONLY the inner tab pane (never scrollIntoView, which also scrolls
    // the overflow:hidden iframe document/body and pushes .app-tabs off the top).
    const pane = guideBox.closest(".content-pane");
    if (pane) {
      requestAnimationFrame(() => {
        const top =
          guideBox.getBoundingClientRect().top -
          pane.getBoundingClientRect().top +
          pane.scrollTop;
        pane.scrollTo({ top: Math.max(0, top - 8), behavior: "smooth" });
      });
    }
  });
document.getElementById("btn-close-guide").addEventListener("click", () => {
  guideBox.style.display = "none";
  reportPanelPartHeight();
});
const copySnippetBtn = document.getElementById("btn-copy-token-code");
if (copySnippetBtn) {
  copySnippetBtn.addEventListener("click", async () => {
    const codeEl = document.getElementById("token-console-snippet");
    const labelEl = document.getElementById("copy-token-code-label");
    if (!codeEl) return;
    const text = codeEl.textContent.trim();
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand("copy");
      ta.remove();
    }
    if (copied) {
      copySnippetBtn.classList.add("copied");
      if (labelEl) labelEl.textContent = "Copied!";
      setTimeout(() => {
        copySnippetBtn.classList.remove("copied");
        if (labelEl) labelEl.textContent = "Copy Code";
      }, 1500);
    }
  });
}

// Render Log List
function renderLogs(logs) {
  const container = document.getElementById("log-console");
  container.innerHTML = "";

  if (!logs || logs.length === 0) {
    container.innerHTML =
      '<div class="log-item info"><span class="log-time">--:--:--</span><span class="log-text">No activity logs.</span></div>';
    return;
  }

  logs.forEach((log) => {
    const el = document.createElement("div");
    el.className = `log-item ${log.type || "info"}`;

    const timeSpan = document.createElement("span");
    timeSpan.className = "log-time";
    timeSpan.textContent = log.time || "00:00:00";

    const textSpan = document.createElement("span");
    textSpan.className = "log-text";
    textSpan.textContent = log.message || "";

    el.appendChild(timeSpan);
    el.appendChild(textSpan);
    container.appendChild(el);
  });

  // Scroll position is left natural so it stays in place when updated
}

// Render Saved Profiles
function renderSavedProfiles(accounts, activeAccount) {
  const container = document.getElementById("saved-profiles-list");
  container.innerHTML = "";

  const accountNames = Object.keys(accounts);

  if (accountNames.length === 0) {
    container.innerHTML = '<p class="empty-list-text">No saved accounts.</p>';
    reportPanelPartHeight();
    return;
  }

  accountNames.forEach((name) => {
    const isCurrent = name === activeAccount;

    const el = document.createElement("div");
    el.className = "profile-list-item";

    const info = document.createElement("div");
    info.className = "item-info";

    const nameEl = document.createElement("span");
    nameEl.className = "item-name";
    nameEl.textContent = name;

    const statusEl = document.createElement("span");
    statusEl.className = `item-status ${isCurrent ? "active-label" : ""}`;
    statusEl.textContent = isCurrent ? "Connected" : "Saved";

    info.appendChild(nameEl);
    info.appendChild(statusEl);

    const actions = document.createElement("div");
    actions.className = "item-actions";

    const connectBtn = document.createElement("button");
    if (isCurrent) {
      connectBtn.className = "disconnect-action-btn";
      connectBtn.textContent = "Disconnect";
      connectBtn.addEventListener("click", disconnectAccountSession);
    } else {
      connectBtn.className = "connect-action-btn";
      connectBtn.textContent = "Connect";
      connectBtn.addEventListener("click", () => connectAccount(name));
    }

    const deleteBtn = document.createElement("button");
    deleteBtn.className = "delete-action-btn";
    deleteBtn.textContent = "Delete";
    deleteBtn.addEventListener("click", () => deleteAccount(name));

    actions.appendChild(connectBtn);
    actions.appendChild(deleteBtn);

    el.appendChild(info);
    el.appendChild(actions);
    container.appendChild(el);
  });
  reportPanelPartHeight();
}

// Dashboard status-pill avatar: the real Discord avatar when connected,
// initials from the account name when the user has no avatar, a note when logged out.
// (The old hardcoded "RY" was just Askelad's initials as a placeholder.)
function renderDiscordAvatar(activeUser) {
  const el = document.getElementById("disc-avatar");
  if (!el) return;
  if (activeUser && activeUser.avatar) {
    el.innerHTML = "";
    const img = document.createElement("img");
    img.src = `https://cdn.discordapp.com/avatars/${activeUser.id}/${activeUser.avatar}.png?size=128`;
    img.alt = "";
    img.addEventListener(
      "error",
      () => {
        el.textContent = "\u266a";
      },
      { once: true },
    );
    el.appendChild(img);
  } else if (activeUser) {
    const name = activeUser.globalName || activeUser.username || "";
    const initials =
      name
        .replace(/[^A-Za-z0-9 ]/g, "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0].toUpperCase())
        .join("") || "\u266a";
    el.textContent = initials;
  } else {
    el.textContent = "\u266a";
  }
}

// Render Active Profile Display
function renderActiveProfile(activeAccount, activeUser) {
  renderDiscordAvatar(activeUser);
  const details = document.getElementById("active-profile-details");
  const avatarPlaceholder = details.querySelector(
    ".profile-avatar-placeholder",
  );
  const nameEl = details.querySelector(".profile-name");
  const statusEl = details.querySelector(".profile-status");
  const disconnectBtn = document.getElementById("btn-disconnect");

  if (activeAccount && activeUser) {
    avatarPlaceholder.innerHTML = "";
    if (activeUser.avatar) {
      const img = document.createElement("img");
      img.src = `https://cdn.discordapp.com/avatars/${activeUser.id}/${activeUser.avatar}.png?size=256`;
      img.className = "profile-avatar";
      img.addEventListener(
        "error",
        () => {
          img.src = "https://cdn.discordapp.com/embed/avatars/0.png";
        },
        { once: true },
      );
      avatarPlaceholder.appendChild(img);
    } else {
      avatarPlaceholder.innerHTML =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M230.92,212c-15.23-26.33-38.7-45.21-66.09-54.16a72,72,0,1,0-73.66,0C63.78,166.78,40.31,185.66,25.08,212a8,8,0,1,0,13.85,8c18.84-32.56,52.14-52,89.07-52s70.23,19.44,89.07,52a8,8,0,1,0,13.85-8ZM72,96a56,56,0,1,1,56,56A56.06,56.06,0,0,1,72,96Z"/></svg>';
    }

    nameEl.textContent = activeUser.globalName || activeUser.username;
    statusEl.textContent = `Profile: ${activeAccount}`;
    if (disconnectBtn) disconnectBtn.style.display = "block";

    // Set Discord status indicator to online
    setIndicator("discord", true);
  } else {
    avatarPlaceholder.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" class="ph-svg"><path d="M140,180a12,12,0,1,1-12-12A12,12,0,0,1,140,180ZM128,72c-22.06,0-40,16.15-40,36v4a8,8,0,0,0,16,0v-4c0-11,10.77-20,24-20s24,9,24,20-10.77,20-24,20a8,8,0,0,0-8,8v8a8,8,0,0,0,16,0v-.72c18.24-3.35,32-17.9,32-35.28C168,88.15,150.06,72,128,72Zm104,56A104,104,0,1,1,128,24,104.11,104.11,0,0,1,232,128Zm-16,0a88,88,0,1,0-88,88A88.1,88.1,0,0,0,216,128Z"/></svg>';
    nameEl.textContent = "Not Connected";
    statusEl.textContent = "Connect a Discord token to get started";
    if (disconnectBtn) disconnectBtn.style.display = "none";

    // Set Discord status indicator to offline
    setIndicator("discord", false);
  }
}

// Set Indicator Dot state
function setIndicator(type, isOnline) {
  const dot = document.querySelector(`#indicator-${type} .indicator-dot`);
  if (dot) {
    if (isOnline) {
      dot.classList.remove("offline");
      dot.classList.add("online");
    } else {
      dot.classList.remove("online");
      dot.classList.add("offline");
    }
  }
}

// Premium organic multi-harmonic fluid wave progress bar
// - Non-repeating 3-harmonic superposition with irrational frequency/speed ratios (no stiff conveyor-belt loop)
// - Energized played side vs calmer unplayed side, organic breathing modulation, smooth play/pause settling,
//   and elastic ripple wave radiating from the knob when scrubbing/clicking
const WAVE_START_X = 10;
const WAVE_WIDTH = 360;
const WAVE_MID_Y = 21;
const WAVE_MAX_AMP = 5.4;

let waveTime = 0;
let waveEnergy = 0.34; // smoothly eases between 1.0 (playing) and 0.34 (resting/paused)
let wavePct = 0;
let waveAnimId = null;
let waveLastFrameTs = 0;
let isScrubbingWave = false;
let pendingSeekUntil = 0;
let pendingSeekTargetMs = 0;
let pendingSeekAt = 0;

// Elastic scrub ripple state (radiates naturally outward from the knob on click/drag)
let scrubRippleAmp = 0;
let scrubRipplePhase = 0;
let scrubRippleOriginX = WAVE_START_X;
let lastScrubX = WAVE_START_X;

function computeWaveY(x, knobX) {
  const rel = x - WAVE_START_X;
  const t = waveTime;

  // 1. Three incommensurate harmonics (irrational ratios => never looks like a repeating template!)
  //    - Primary graceful carrier drifting gently forward
  //    - Secondary slower counter-swell making peaks naturally grow, merge, and soften
  //    - Tertiary delicate acoustic shimmer for lively texture
  const h1 = Math.sin(rel * 0.136 - t * 2.15 + 0.45 * Math.sin(t * 0.67));
  const h2 = Math.sin(rel * 0.084 + t * 1.31 + 1.1);
  const h3 = Math.sin(rel * 0.219 - t * 3.47 + 2.3);

  // Subtle organic breathing modulation (varies smoothly over time & space)
  const breath =
    0.84 + 0.16 * Math.sin(t * 0.89 + rel * 0.017) * Math.cos(t * 0.53);
  const rawWave = (0.6 * h1 + 0.27 * h2 + 0.13 * h3) * breath;

  // 2. Spatial energy envelope:
  //    - Played red side (x <= knobX): full expressive wave (1.0x)
  //    - Unplayed gray side (x > knobX): calmer resting ripple (0.52x), blended smoothly across the knob
  const playedEnvelope = 0.52 + 0.48 / (1 + Math.exp((x - knobX) / 16));

  // Soft edge taper (first/last 10px) so wave endpoints settle gracefully without harsh cutoffs
  const edgeFade = Math.min(1, rel / 10, (WAVE_WIDTH - rel) / 10);
  const smoothEdge = 0.35 + 0.65 * edgeFade;

  // 3. Tactile elastic ripple radiating outward from the knob when clicked/dragged
  let ripple = 0;
  if (scrubRippleAmp > 0.01) {
    const dist = Math.abs(x - scrubRippleOriginX);
    const falloff = Math.exp(-dist / 58);
    ripple =
      scrubRippleAmp * falloff * Math.sin(dist * 0.19 - scrubRipplePhase);
  }

  const amp = WAVE_MAX_AMP * waveEnergy * playedEnvelope * smoothEdge;
  return WAVE_MID_Y - (amp * rawWave + ripple);
}

function buildWavePathD(knobX) {
  const step = 3;
  const endX = WAVE_START_X + WAVE_WIDTH;
  let d = "";
  for (let x = WAVE_START_X; x <= endX; x += step) {
    const y = computeWaveY(x, knobX);
    d += (x === WAVE_START_X ? "M" : "L") + x + " " + y.toFixed(2) + " ";
  }
  return d;
}

function renderWaveFrame() {
  const pathEl = document.getElementById("progress-wave-path");
  const fill = document.getElementById("progress-fill");
  const knob = document.getElementById("progress-knob");
  if (!pathEl || !fill || !knob) return;

  const clamped = Math.max(
    0,
    Math.min(1, Number.isFinite(wavePct) ? wavePct : 0),
  );
  const knobX = WAVE_START_X + clamped * WAVE_WIDTH;

  pathEl.setAttribute("d", buildWavePathD(knobX));

  const knobY = computeWaveY(knobX, knobX);
  fill.setAttribute("width", clamped <= 0 ? "0" : knobX.toFixed(2));
  knob.setAttribute("cx", knobX.toFixed(2));
  knob.setAttribute("cy", knobY.toFixed(2));
}

function isWavePlaying() {
  return !!(
    latestSong &&
    latestSong.title &&
    !latestSong.paused &&
    Number.isFinite(latestSong.duration) &&
    latestSong.duration > 0
  );
}

function canRunWaveLoop() {
  if (PANEL_MODE && PANEL_PART !== "main") return false;
  if (document.visibilityState === "hidden") return false;
  if (
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return false;
  return true;
}

function shouldKeepWaveLoopRunning() {
  if (!canRunWaveLoop()) return false;
  const playing = isWavePlaying();
  const targetEnergy = playing ? 1.0 : 0.34;
  return (
    playing ||
    isScrubbingWave ||
    Math.abs(waveEnergy - targetEnergy) > 0.005 ||
    scrubRippleAmp > 0.015
  );
}

function waveAnimationLoop(ts) {
  if (!shouldKeepWaveLoopRunning()) {
    waveAnimId = null;
    waveLastFrameTs = 0;
    return;
  }

  let dtSec = 0.016;
  if (waveLastFrameTs > 0) {
    dtSec = Math.min(0.08, Math.max(0.001, (ts - waveLastFrameTs) / 1000));
  }
  waveLastFrameTs = ts;

  const playing = isWavePlaying();
  const targetEnergy = playing ? 1.0 : 0.34;

  // Smooth exponential easing between playing & paused energy
  const easeRate = playing ? 5.5 : 4.2;
  waveEnergy += (targetEnergy - waveEnergy) * (1 - Math.exp(-easeRate * dtSec));

  // Advance fluid wave clock smoothly proportional to energy (decelerates naturally to rest on pause)
  const flowFactor = Math.max(0, (waveEnergy - 0.34) / 0.66);
  waveTime += dtSec * (0.12 + 0.88 * flowFactor);

  // Decay & propagate elastic scrub ripple
  if (scrubRippleAmp > 0.01) {
    scrubRipplePhase += dtSec * 14;
    scrubRippleAmp *= Math.exp(-5.2 * dtSec);
    if (scrubRippleAmp <= 0.01) scrubRippleAmp = 0;
  }

  // Smoothly interpolate knob position between 150ms ticks while playing & not dragging
  if (!isScrubbingWave && playing && latestSong && latestSong.duration > 0) {
    let pos;
    if (Date.now() < pendingSeekUntil) {
      const elapsedSinceSeek = Math.max(0, Date.now() - pendingSeekAt);
      pos = Math.min(
        pendingSeekTargetMs + elapsedSinceSeek,
        latestSong.duration,
      );
    } else {
      const base = Number.isFinite(latestSong.position)
        ? latestSong.position
        : 0;
      const elapsedLive = Math.max(
        0,
        Date.now() - (latestSong.receivedAt || Date.now()),
      );
      pos = Math.min(base + elapsedLive, latestSong.duration);
    }
    wavePct = pos / latestSong.duration;
  }

  renderWaveFrame();
  waveAnimId = requestAnimationFrame(waveAnimationLoop);
}

function syncWaveAnimationState() {
  if (shouldKeepWaveLoopRunning()) {
    if (!waveAnimId) {
      waveLastFrameTs = 0;
      waveAnimId = requestAnimationFrame(waveAnimationLoop);
    }
  } else if (waveAnimId) {
    cancelAnimationFrame(waveAnimId);
    waveAnimId = null;
    waveLastFrameTs = 0;
  }
}

document.addEventListener("visibilitychange", syncWaveAnimationState);

function triggerScrubRipple(pct, impulseStrength) {
  const x = WAVE_START_X + Math.max(0, Math.min(1, pct)) * WAVE_WIDTH;
  scrubRippleOriginX = x;
  scrubRippleAmp = Math.min(2.6, Math.max(scrubRippleAmp, impulseStrength));
  syncWaveAnimationState();
}

function setWaveProgress(pct) {
  wavePct = Math.max(0, Math.min(1, Number.isFinite(pct) ? pct : 0));
  renderWaveFrame();
}

function fmtProgressTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  return (
    String(Math.floor(total / 60)).padStart(2, "0") +
    ":" +
    String(total % 60).padStart(2, "0")
  );
}
function updateProgress(song) {
  const track = document.querySelector(".progress-track");
  const fill = document.getElementById("progress-fill");
  const elapsedEl = document.getElementById("progress-elapsed");
  const remainingEl = document.getElementById("progress-remaining");
  if (!fill || !elapsedEl || !remainingEl) return;

  const hasValidDuration = !!(
    song &&
    song.title &&
    Number.isFinite(song.duration) &&
    song.duration > 0
  );
  if (track) track.classList.toggle("is-disabled", !hasValidDuration);

  if (isScrubbingWave) {
    syncWaveAnimationState();
    return;
  }

  if (!hasValidDuration) {
    setWaveProgress(0);
    elapsedEl.textContent = "00:00";
    remainingEl.textContent = "-00:00";
    syncWaveAnimationState();
    return;
  }

  // Right after user releases a seek, ignore stale pre-seek heartbeats until player confirms
  if (Date.now() < pendingSeekUntil) {
    if (Math.abs((song.position || 0) - pendingSeekTargetMs) <= 3000) {
      pendingSeekUntil = 0;
    } else {
      syncWaveAnimationState();
      return;
    }
  }

  const base = Number.isFinite(song.position) ? song.position : 0;
  const elapsedLive = song.paused
    ? 0
    : Math.max(0, Date.now() - (song.receivedAt || Date.now()));
  const pos = Math.min(base + elapsedLive, song.duration);
  setWaveProgress(pos / song.duration);
  elapsedEl.textContent = fmtProgressTime(pos);
  remainingEl.textContent = "-" + fmtProgressTime(song.duration - pos);
  syncWaveAnimationState();
}

// Interactive click & drag seeking along the wave progress bar
(function initWaveScrubbing() {
  const track = document.querySelector(".progress-track");
  if (!track) return;

  function getPctFromPointer(e) {
    const svg = track.querySelector(".progress-wave-svg");
    if (!svg) return 0;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return 0;
    const startPx = rect.left + (WAVE_START_X / 380) * rect.width;
    const spanPx = (WAVE_WIDTH / 380) * rect.width;
    return Math.max(0, Math.min(1, (e.clientX - startPx) / spanPx));
  }

  function previewScrub(pct) {
    const nextX = WAVE_START_X + pct * WAVE_WIDTH;
    const delta = Math.abs(nextX - lastScrubX);
    lastScrubX = nextX;
    if (delta > 1.5) {
      triggerScrubRipple(pct, Math.min(2.4, 0.8 + delta * 0.08));
    }
    setWaveProgress(pct);
    if (!latestSong || !latestSong.duration) return;
    const previewMs = pct * latestSong.duration;
    const elapsedEl = document.getElementById("progress-elapsed");
    const remainingEl = document.getElementById("progress-remaining");
    if (elapsedEl) elapsedEl.textContent = fmtProgressTime(previewMs);
    if (remainingEl)
      remainingEl.textContent =
        "-" + fmtProgressTime(latestSong.duration - previewMs);
  }

  function commitSeek(pct) {
    if (!latestSong || !latestSong.duration) return;
    const targetMs = Math.round(pct * latestSong.duration);
    const now = Date.now();
    latestSong.position = targetMs;
    latestSong.receivedAt = now;
    pendingSeekTargetMs = targetMs;
    pendingSeekAt = now;
    pendingSeekUntil = now + 900;
    triggerScrubRipple(pct, 2.2);
    previewScrub(pct);

    chrome.runtime.sendMessage(
      { type: "MEDIA_CONTROL", action: "seek", positionMs: targetMs },
      () => {
        void chrome.runtime.lastError;
      },
    );
  }

  track.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (
      !latestSong ||
      !latestSong.title ||
      !Number.isFinite(latestSong.duration) ||
      latestSong.duration <= 0
    )
      return;
    isScrubbingWave = true;
    track.classList.add("is-scrubbing");
    try {
      track.setPointerCapture(e.pointerId);
    } catch (_) {}
    const pct = getPctFromPointer(e);
    lastScrubX = WAVE_START_X + pct * WAVE_WIDTH;
    triggerScrubRipple(pct, 1.8);
    previewScrub(pct);
    e.preventDefault();
  });

  track.addEventListener("pointermove", (e) => {
    if (!isScrubbingWave) return;
    previewScrub(getPctFromPointer(e));
  });

  const finishScrub = (e) => {
    if (!isScrubbingWave) return;
    const finalPct = getPctFromPointer(e);
    isScrubbingWave = false;
    track.classList.remove("is-scrubbing");
    try {
      track.releasePointerCapture(e.pointerId);
    } catch (_) {}
    commitSeek(finalPct);
  };

  track.addEventListener("pointerup", finishScrub);
  track.addEventListener("pointercancel", (e) => {
    if (!isScrubbingWave) return;
    isScrubbingWave = false;
    track.classList.remove("is-scrubbing");
    try {
      track.releasePointerCapture(e.pointerId);
    } catch (_) {}
    updateProgress(latestSong);
  });
})();

// Transport icons as inline SVG so play/pause are optically centred and
// symmetric (the ▶/⏸ text glyphs rendered at different sizes and offsets).
const ICON_PLAY =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8.5 5.6v12.8c0 .9 1 1.45 1.78.97l9.5-6.4a1.1 1.1 0 0 0 0-1.9l-9.5-6.4c-.78-.48-1.78.07-1.78.97z"/></svg>';
const ICON_PAUSE =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>';

function formatSourceLabel(domain) {
  const d = String(domain || "").toLowerCase();
  if (d.includes("music.youtube.com")) return "YOUTUBE MUSIC";
  if (d.includes("spotify.com")) return "SPOTIFY";
  if (d.includes("youtube.com")) return "YOUTUBE";
  return d.replace(/^www\./, "").toUpperCase() || "MEDIA";
}

// Update Now Playing UI card
function updateNowPlaying(song) {
  const playPauseBtn = document.getElementById("btn-play-pause");
  const prevBtn = document.getElementById("btn-prev");
  const nextBtn = document.getElementById("btn-next");
  const coverContainer = document.getElementById("cover-container");
  const coverImg = document.getElementById("track-cover");
  const title = document.getElementById("track-title");
  const artist = document.getElementById("track-artist");
  const source = document.getElementById("track-source-label");
  const toggleBtn = document.getElementById("btn-toggle-sync-active");
  const pinBtn = document.getElementById("btn-pin-lyrics");

  if (song && song.title) {
    title.textContent = song.title;
    artist.textContent = song.artist || "Unknown Artist";
    // Album cover: show the real art when we have it, the glass-note tile otherwise.
    if (song.cover) {
      if (coverImg.getAttribute("src") !== song.cover)
        coverImg.src = song.cover;
      coverContainer.classList.add("has-cover");
    } else {
      coverContainer.classList.remove("has-cover");
      coverImg.removeAttribute("src");
    }
    source.textContent = formatSourceLabel(song.domain);

    setIndicator("media", !song.paused);

    // Enable sync & pin controls whenever a track is detected
    toggleBtn.disabled = false;
    if (playPauseBtn) {
      playPauseBtn.disabled = false;
      playPauseBtn.innerHTML = song.paused ? ICON_PLAY : ICON_PAUSE;
    }
    if (prevBtn) prevBtn.disabled = false;
    if (nextBtn) nextBtn.disabled = false;
    if (pinBtn) pinBtn.disabled = !song.tabId;
    updateSyncButtonState();
    if (!PANEL_MODE || PANEL_PART === "header") {
      refreshPipStatus(song.tabId);
    }
  } else {
    coverContainer.classList.remove("has-cover");
    coverImg.removeAttribute("src");
    title.textContent = "No music detected";
    artist.textContent = "Play a song on Spotify Web, YT Music, or YouTube";
    source.textContent = "NO SONG";
    setIndicator("media", false);
    toggleBtn.disabled = true;
    if (playPauseBtn) {
      playPauseBtn.disabled = true;
      playPauseBtn.innerHTML = ICON_PAUSE;
    }
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    isPipActive = false;
    if (pinBtn) pinBtn.disabled = true;
    updatePinButtonState();
  }
  if (!PANEL_MODE || PANEL_PART === "main") {
    updateProgress(song);
  }
  capLyricsCardHeight();
  if (PANEL_PART !== "lyrics") {
    reportPanelPartHeight();
  }
}

// Update Pin Lyrics Button label and active state
// Pin button is icon-only now (Askelad, 2026-12-03 — "hapus teks pin, jadi
// hanya icon pin aja"). The title tooltip still says what it does.
function updatePinButtonState() {
  const pinBtn = document.getElementById("btn-pin-lyrics");
  if (!pinBtn) return;

  if (isPipActive) {
    pinBtn.classList.add("pinned");
    pinBtn.title = "Close floating lyrics window";
  } else {
    pinBtn.classList.remove("pinned");
    pinBtn.title = "Pin floating lyrics on top of other apps (Always on Top)";
  }
}

function refreshPipStatus(tabId) {
  chrome.runtime.sendMessage(
    { type: "GET_NATIVE_OVERLAY_STATUS" },
    (nativeRes) => {
      if (!chrome.runtime.lastError && nativeRes && nativeRes.active) {
        isPipActive = true;
        updatePinButtonState();
        return;
      }
      if (!tabId) {
        isPipActive = false;
        updatePinButtonState();
        return;
      }
      chrome.tabs.sendMessage(tabId, { type: "GET_PIP_STATUS" }, (res) => {
        if (chrome.runtime.lastError || !res) {
          isPipActive = false;
        } else {
          isPipActive = !!res.active;
        }
        updatePinButtonState();
      });
    },
  );
}

// Update Sync Button label and styling
function updateSyncButtonState() {
  const btn = document.getElementById("btn-toggle-sync-active");
  if (currentSyncEnabled) {
    btn.textContent = "Pause Sync";
    btn.className = "action-btn pause-btn";
  } else {
    btn.textContent = "Resume Sync";
    btn.className = "action-btn pause-btn paused";
  }
}

// Cap the lyrics card so its bottom never passes the pane's bottom margin
// (16px). Measured live — the now-playing card's height varies with the song
// title — so the cap stays correct whatever is above it. Skipped while the
// dashboard is hidden (zero rects would compute a wrong cap). The 140px
// floor is the card's own minimum: 108px lines area + padding (the Discord
// pill is gone, so there is no pill height in it anymore).
function capLyricsCardHeight() {
  const card = document.querySelector(".lyrics-card");
  const pane = document.getElementById("tab-dashboard");
  if (!card || !pane) return;
  // v30: in the lyrics iframe the card is at its natural height (the iframe
  // resizes to it), so there is nothing to cap. In the other parts the card
  // is hidden — a zero rect would compute a wrong cap.
  if (PANEL_PART === "lyrics") {
    card.style.maxHeight = "";
    return;
  }
  if (!card.offsetParent) return;
  const paneRect = pane.getBoundingClientRect();
  if (paneRect.height === 0) return;
  const bottomMargin = 16;
  const max = Math.floor(
    paneRect.bottom - card.getBoundingClientRect().top - bottomMargin,
  );
  card.style.maxHeight = Math.max(140, max) + "px";
}

// When the lyrics card is capped and the lines scroll inside it, keep the
// active line visible (scrolls the inner container only, never the pane).
function keepActiveLyricVisible() {
  const container = document.querySelector(".lyrics-scroll-container");
  const activeBox = document.getElementById("lyric-active-box");
  if (!container || !activeBox) return;
  if (container.scrollHeight <= container.clientHeight) return;
  container.scrollTop = Math.max(0, activeBox.offsetTop - 8);
}

// Dynamic Island-style resize animation for the lyrics card.
//
// When the lyric lines change, the card's height can jump (1-line vs 2-line
// current lyric, translation appearing/disappearing) — an instant jump reads
// as a blink. Instead, animate the height with a springy ease (FLIP: measure
// the height before and after the content update, then transition the
// explicit height). Re-running mid-flight is safe: the current interpolated
// height becomes the new start, and the stale transitionend handler is
// removed first. Respects prefers-reduced-motion.
let lyricsCardAnimEndHandler = null;
function animateLyricsCardHeight(mutate) {
  const card = document.querySelector(".lyrics-card");
  if (!card) {
    mutate();
    return;
  }
  // v32: in the panel's lyrics iframe the FLIP animation clips the content
  // (overflow:hidden while the card grows to a taller lyric) and makes the
  // iframe resize in steps — it reads as a cut-off line + blink on every
  // lyric change. The iframe already resizes to the card, so skip the
  // animation there: mutate directly and report the new height at once
  // (do not rely only on the ResizeObserver — it is the only other
  // reporter for lyric-driven height changes).
  if (PANEL_PART === "lyrics") {
    mutate();
    reportPanelPartHeight();
    return;
  }
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    mutate();
    return;
  }
  capLyricsCardHeight();
  const startHeight = card.offsetHeight;
  mutate();
  const endHeight = card.offsetHeight;
  if (startHeight === endHeight) return;
  if (lyricsCardAnimEndHandler)
    card.removeEventListener("transitionend", lyricsCardAnimEndHandler);
  card.style.height = startHeight + "px";
  card.style.overflow = "hidden";
  void card.offsetHeight;
  card.style.transition = "height 380ms cubic-bezier(0.34, 1.3, 0.64, 1)";
  card.style.height = endHeight + "px";
  const onEnd = (event) => {
    if (event && event.propertyName !== "height") return;
    card.style.height = "";
    card.style.transition = "";
    card.style.overflow = "";
    card.removeEventListener("transitionend", onEnd);
    if (lyricsCardAnimEndHandler === onEnd) lyricsCardAnimEndHandler = null;
  };
  lyricsCardAnimEndHandler = onEnd;
  card.addEventListener("transitionend", onEnd);
  // Fallback in case transitionend never fires (tab hidden, etc.).
  setTimeout(() => {
    if (lyricsCardAnimEndHandler === onEnd) onEnd({ propertyName: "height" });
  }, 500);
}

function setTextIfChanged(el, value) {
  if (!el) return false;
  const next = value == null ? "" : String(value);
  if (el.textContent === next) return false;
  el.textContent = next;
  return true;
}

function updateLyricsUI(activeLyric, lyricsState) {
  if (PANEL_MODE && PANEL_PART !== "lyrics") return;
  animateLyricsCardHeight(() => updateLyricsUIInner(activeLyric, lyricsState));
}

// Update Lyrics visualization
function updateLyricsUIInner(activeLyric, lyricsState) {
  const prevEl = document.getElementById("lyric-prev");
  const currentEl = document.getElementById("lyric-current");
  const transEl = document.getElementById("lyric-translation");
  const nextEl = document.getElementById("lyric-next");
  const badge = document.getElementById("lyrics-sync-type");
  const syncLabel = document.getElementById("discord-sync-label");
  // The Discord status pill was removed (Askelad, 2026-12-03 — "hapus aja pill
  // discord agar lebih lega"), so there is no preview element anymore. The
  // assignments below write to a dummy instead of throwing.
  const preview = document.getElementById("discord-status-preview") || {};

  let emoji = document.getElementById("setting-emoji").value;
  if (emoji === "custom") {
    emoji = document.getElementById("setting-emoji-custom").value.trim();
  }
  const emojiPrefix = emoji ? `${emoji} ` : "";
  const showArtist = document.getElementById("setting-show-artist").checked;
  const translationLang =
    document.getElementById("setting-translation-lang")?.value || "off";
  const translationMode =
    document.getElementById("setting-translation-mode")?.value || "bilingual";
  const songArtist = document.getElementById("track-artist").textContent;
  const songTitle = document.getElementById("track-title").textContent;
  const hasSong = songTitle && songTitle !== "No music detected";

  if (syncLabel) {
    if (!currentSyncEnabled) {
      setTextIfChanged(syncLabel, "SYNC PAUSED");
    } else if (activeToken) {
      setTextIfChanged(syncLabel, "SYNCING TO DISCORD");
    } else {
      setTextIfChanged(syncLabel, "STATUS PREVIEW (DISCORD OFFLINE)");
    }
  }

  if (lyricsState) {
    if (lyricsState.loading) {
      setTextIfChanged(badge, "Searching...");
      if (badge.className !== "badge") badge.className = "badge";

      setTextIfChanged(prevEl, "...");
      setTextIfChanged(currentEl, "Searching for lyrics...");
      setTextIfChanged(transEl, "");
      setTextIfChanged(nextEl, "...");
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}Fetching lyrics...`;
      return;
    }

    if (lyricsState.notFound) {
      setTextIfChanged(badge, "Not Found");
      if (badge.className !== "badge") badge.className = "badge";

      setTextIfChanged(prevEl, "...");
      setTextIfChanged(currentEl, "Lyrics not available for this song");
      setTextIfChanged(transEl, "");
      setTextIfChanged(nextEl, "...");
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}Lyrics not found`;
      return;
    }

    if (lyricsState.instrumental) {
      setTextIfChanged(badge, "Instrumental");
      if (badge.className !== "badge synced") badge.className = "badge synced";

      setTextIfChanged(prevEl, "...");
      setTextIfChanged(currentEl, "[Instrumental Track - No Lyrics]");
      setTextIfChanged(transEl, "");
      setTextIfChanged(nextEl, "...");
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}Instrumental`;
      return;
    }

    const isSynced = activeLyric
      ? activeLyric.isSynced
      : lyricsState.syncedLyrics
        ? true
        : false;
    const nextBadgeClass = `badge ${isSynced ? "synced" : ""}`;
    setTextIfChanged(badge, isSynced ? "Synced LRC" : "Plain Text");
    if (badge.className !== nextBadgeClass) badge.className = nextBadgeClass;

    if (
      activeLyric &&
      lyricsState.allLines &&
      lyricsState.allLines.length > 0
    ) {
      const { index, text, total, isIntro } = activeLyric;
      if (isIntro || index === -1) {
        setTextIfChanged(currentEl, "♪ (Intro / Music) ♪");
        setTextIfChanged(transEl, "");
        setTextIfChanged(prevEl, "...");
        setTextIfChanged(nextEl, lyricsState.allLines[0] || "...");
        preview.textContent = !currentSyncEnabled
          ? "Sync paused"
          : activeToken
            ? "Waiting for first verse (status clear)"
            : `${emojiPrefix}Waiting for first verse...`;
        return;
      }

      const activeTrans =
        activeLyric.translation ||
        (lyricsState.translatedLines && lyricsState.translatedLines[index]) ||
        "";

      const changed =
        setTextIfChanged(currentEl, text) |
        setTextIfChanged(transEl, activeTrans) |
        setTextIfChanged(
          prevEl,
          index > 0 ? lyricsState.allLines[index - 1] : "...",
        ) |
        setTextIfChanged(
          nextEl,
          index < total - 1 ? lyricsState.allLines[index + 1] : "...",
        );
      if (changed) keepActiveLyricVisible();

      if (!currentSyncEnabled) {
        preview.textContent = "Sync paused";
        return;
      }

      let previewText = text;
      if (
        translationLang !== "off" &&
        translationMode === "bilingual" &&
        activeTrans
      ) {
        previewText = `${text} (${activeTrans})`;
      }
      if (
        showArtist &&
        hasSong &&
        songArtist &&
        songArtist !== "Unknown Artist" &&
        songArtist !== "Play a song on Spotify Web, YT Music, or YouTube"
      ) {
        const withArtist = `${previewText} - ${songArtist}`;
        if (withArtist.length <= 128 || previewText.length > 120) {
          previewText = withArtist;
        }
      }
      preview.textContent = `${emojiPrefix}${previewText}`;
    } else if (lyricsState.allLines && lyricsState.allLines.length > 0) {
      // Lyrics loaded, show first line while waiting for playback timestamp
      const firstTrans =
        (lyricsState.translatedLines && lyricsState.translatedLines[0]) || "";
      const changed =
        setTextIfChanged(prevEl, "...") |
        setTextIfChanged(currentEl, lyricsState.allLines[0]) |
        setTextIfChanged(transEl, firstTrans) |
        setTextIfChanged(nextEl, lyricsState.allLines[1] || "...");
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}${lyricsState.allLines[0]}`;
      if (changed) keepActiveLyricVisible();
    } else {
      setTextIfChanged(prevEl, "...");
      setTextIfChanged(currentEl, "Preparing sync...");
      setTextIfChanged(transEl, "");
      setTextIfChanged(nextEl, "...");
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}Syncing...`;
    }
  } else {
    setTextIfChanged(badge, hasSong ? "Loading..." : "None");
    if (badge.className !== "badge") badge.className = "badge";

    setTextIfChanged(prevEl, "...");
    setTextIfChanged(
      currentEl,
      hasSong
        ? "Preparing lyrics..."
        : "Lyrics will appear here when a song plays",
    );
    setTextIfChanged(transEl, "");
    setTextIfChanged(nextEl, "...");

    if (hasSong) {
      preview.textContent = !currentSyncEnabled
        ? "Sync paused"
        : `${emojiPrefix}Preparing sync...`;
    } else {
      preview.textContent = `${emojiPrefix}Waiting for music...`;
    }
  }
}

// Load state from background script
async function loadState() {
  chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
    if (chrome.runtime.lastError || !response) {
      console.error("Error loading state:", chrome.runtime.lastError);
      return;
    }

    currentSyncEnabled = response.syncEnabled;
    activeAccountName = response.activeAccount;
    activeToken = response.activeToken;

    // Checkboxes & buttons sync
    document.getElementById("setting-sync-toggle").checked = currentSyncEnabled;

    // Load settings values
    const settings = response.settings;
    document.getElementById("setting-interval").value =
      settings.updateInterval.toString();
    document.getElementById("setting-show-artist").checked =
      settings.showArtist;
    document.getElementById("setting-session-reset").checked =
      settings.resetSessionOnClose !== false;
    document.getElementById("setting-romaji-toggle").checked =
      settings.romajiTranslation !== false;
    document.getElementById("setting-translation-lang").value =
      settings.translationLanguage || "off";
    document.getElementById("setting-translation-mode").value =
      settings.translationMode || "bilingual";
    document.getElementById("setting-display-mode").value =
      settings.displayMode || "panel";
    updateTranslationModeVisibility();
    // Load emoji settings
    const currentEmoji = settings.emoji ?? "🎵";
    const select = document.getElementById("setting-emoji");
    const customInput = document.getElementById("setting-emoji-custom");
    const predefinedOptions = ["", "🎵", "🎶", "🎤", "🎧", "💿", "✨"];
    if (predefinedOptions.includes(currentEmoji)) {
      select.value = currentEmoji;
      customInput.style.display = "none";
      customInput.value = "";
    } else {
      select.value = "custom";
      customInput.style.display = "block";
      customInput.value = currentEmoji || "";
    }

    // Load media sources checkboxes
    document.getElementById("setting-source-spotify").checked =
      settings.sourceSpotify;
    document.getElementById("setting-source-ytmusic").checked =
      settings.sourceYoutubeMusic;
    document.getElementById("setting-source-youtube").checked =
      settings.sourceYoutube;

    latestSong = response.currentSong || null;
    latestLyricsState = response.lyricsState || null;
    latestActiveLyric = response.activeLyric || null;

    if (latestSong && latestLyricsState && latestLyricsState.syncedLyrics) {
      const liveLyric = computeLiveSyncedLyric(latestSong, latestLyricsState);
      if (liveLyric) latestActiveLyric = liveLyric;
    }

    renderSavedProfiles(response.accounts, response.activeAccount);
    renderActiveProfile(response.activeAccount, response.activeUser);
    updateNowPlaying(latestSong);
    updateLyricsUI(latestActiveLyric, latestLyricsState);
    renderLogs(response.logs);
  });
}

// Send connection request
async function connectAccount(name) {
  // Set connecting status visually
  document
    .querySelectorAll(".connect-action-btn")
    .forEach((b) => (b.disabled = true));

  chrome.runtime.sendMessage({ type: "CONNECT_ACCOUNT", name }, (response) => {
    document
      .querySelectorAll(".connect-action-btn")
      .forEach((b) => (b.disabled = false));
    if (response && response.success) {
      loadState();
    } else {
      alert(
        `Connection failed: ${response ? response.error : "Timeout/Error"}`,
      );
      loadState();
    }
  });
}

// Custom Confirmation Dialog Function
function showCustomConfirm(title, message) {
  return new Promise((resolve) => {
    const modal = document.getElementById("custom-confirm-modal");
    const titleEl = document.getElementById("confirm-title");
    const messageEl = document.getElementById("confirm-message");
    const btnCancel = document.getElementById("btn-confirm-cancel");
    const btnOk = document.getElementById("btn-confirm-ok");

    titleEl.textContent = title;
    messageEl.textContent = message;
    modal.style.display = "flex";

    function cleanUp(result) {
      modal.style.display = "none";
      btnCancel.removeEventListener("click", onCancel);
      btnOk.removeEventListener("click", onOk);
      resolve(result);
    }

    function onCancel() {
      cleanUp(false);
    }

    function onOk() {
      cleanUp(true);
    }

    btnCancel.addEventListener("click", onCancel);
    btnOk.addEventListener("click", onOk);
  });
}

// Delete Profile Account
async function deleteAccount(name) {
  const confirmed = await showCustomConfirm(
    "Delete Profile",
    `Are you sure you want to delete the profile "${name}"?`,
  );
  if (confirmed) {
    chrome.runtime.sendMessage({ type: "DELETE_ACCOUNT", name }, (response) => {
      if (response && response.success) {
        loadState();
      }
    });
  }
}

// Form Add Account Submission
document.getElementById("form-add-account").addEventListener("submit", (e) => {
  e.preventDefault();

  const name = document.getElementById("acc-name").value.trim();
  const token = document.getElementById("acc-token").value.trim();

  if (!name || !token) return;

  chrome.runtime.sendMessage(
    { type: "ADD_ACCOUNT", name, token },
    (response) => {
      if (response && response.success) {
        // Clear inputs
        document.getElementById("acc-name").value = "";
        document.getElementById("acc-token").value = "";

        loadState();

        // Auto switch focus to profiles list by triggering click simulation if wanted,
        // but just loading state will display it. We can show an alert or just rely on log.
      } else {
        alert(`Error: ${response.error}`);
      }
    },
  );
});

// Disconnect session helper
async function disconnectAccountSession() {
  const confirmed = await showCustomConfirm(
    "Disconnect",
    "Are you sure you want to disconnect your Discord status?",
  );
  if (confirmed) {
    chrome.runtime.sendMessage({ type: "DISCONNECT" }, (response) => {
      if (response && response.success) {
        loadState();
      }
    });
  }
}

// Disconnect active session
document
  .getElementById("btn-disconnect")
  .addEventListener("click", disconnectAccountSession);

// Toggle Sync from Dashboard button
document
  .getElementById("btn-toggle-sync-active")
  .addEventListener("click", () => {
    const newEnabled = !currentSyncEnabled;
    chrome.runtime.sendMessage(
      { type: "TOGGLE_SYNC", enabled: newEnabled },
      (response) => {
        if (response && response.success) {
          currentSyncEnabled = newEnabled;
          document.getElementById("setting-sync-toggle").checked = newEnabled;
          updateSyncButtonState();
          loadState();
        }
      },
    );
  });

// Toggle Sync from Settings checkbox
document
  .getElementById("setting-sync-toggle")
  .addEventListener("change", (e) => {
    const enabled = e.target.checked;
    chrome.runtime.sendMessage({ type: "TOGGLE_SYNC", enabled }, (response) => {
      if (response && response.success) {
        currentSyncEnabled = enabled;
        updateSyncButtonState();
        loadState();
      }
    });
  });

function updateTranslationModeVisibility() {
  const langSelect = document.getElementById("setting-translation-lang");
  const modeRow = document.getElementById("row-translation-mode");
  if (!langSelect || !modeRow) return;
  modeRow.style.display = langSelect.value !== "off" ? "flex" : "none";
}

// Save settings to background helper
function saveSettings() {
  const updateInterval = parseInt(
    document.getElementById("setting-interval").value,
    10,
  );
  const showArtist = document.getElementById("setting-show-artist").checked;
  const resetSessionOnClose = document.getElementById(
    "setting-session-reset",
  ).checked;
  const romajiTranslation = document.getElementById(
    "setting-romaji-toggle",
  ).checked;
  const translationLanguage =
    document.getElementById("setting-translation-lang").value || "off";
  const translationMode =
    document.getElementById("setting-translation-mode").value || "bilingual";
  let emoji = document.getElementById("setting-emoji").value;
  if (emoji === "custom") {
    emoji = document.getElementById("setting-emoji-custom").value.trim();
  }
  const sourceSpotify = document.getElementById(
    "setting-source-spotify",
  ).checked;
  const sourceYoutubeMusic = document.getElementById(
    "setting-source-ytmusic",
  ).checked;
  const sourceYoutube = document.getElementById(
    "setting-source-youtube",
  ).checked;
  const displayMode =
    document.getElementById("setting-display-mode")?.value || "panel";

  const settings = {
    updateInterval,
    showArtist,
    resetSessionOnClose,
    romajiTranslation,
    translationLanguage,
    translationMode,
    emoji,
    sourceSpotify,
    sourceYoutubeMusic,
    sourceYoutube,
    displayMode,
  };

  chrome.runtime.sendMessage(
    { type: "UPDATE_SETTINGS", settings },
    (response) => {
      if (chrome.runtime.lastError || !response || !response.success) {
        console.error("Error saving settings:", chrome.runtime.lastError);
      } else {
        // Refresh the lyrics UI to update status preview instantly
        chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
          if (response) {
            latestSong = response.currentSong || null;
            latestLyricsState = response.lyricsState || null;
            latestActiveLyric = response.activeLyric || null;
            if (
              latestSong &&
              latestLyricsState &&
              latestLyricsState.syncedLyrics
            ) {
              const liveLyric = computeLiveSyncedLyric(
                latestSong,
                latestLyricsState,
              );
              if (liveLyric) latestActiveLyric = liveLyric;
            }
            updateLyricsUI(latestActiveLyric, latestLyricsState);
          }
        });
      }
    },
  );
  // v32 audit: a setting change can show/hide a row (custom emoji input,
  // translation options), changing the main part's height. The main part's
  // body is 100vh, so its ResizeObserver never fires on content changes —
  // report explicitly, or the iframe keeps the old height.
  reportPanelPartHeight();
}

// Add event listeners for settings inputs
document
  .getElementById("setting-interval")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-show-artist")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-session-reset")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-romaji-toggle")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-translation-lang")
  .addEventListener("change", () => {
    updateTranslationModeVisibility();
    saveSettings();
  });
document
  .getElementById("setting-translation-mode")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-display-mode")
  .addEventListener("change", saveSettings);
document.getElementById("setting-emoji").addEventListener("change", (e) => {
  const customInput = document.getElementById("setting-emoji-custom");
  if (e.target.value === "custom") {
    customInput.style.display = "block";
    customInput.focus();
  } else {
    customInput.style.display = "none";
    saveSettings();
  }
});
document
  .getElementById("setting-emoji-custom")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-emoji-custom")
  .addEventListener("blur", saveSettings);
document
  .getElementById("setting-source-spotify")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-source-ytmusic")
  .addEventListener("change", saveSettings);
document
  .getElementById("setting-source-youtube")
  .addEventListener("change", saveSettings);

// Pin / Unpin Always-on-Top Floating Lyrics Box
// Broken cover URL -> first retry the smaller YouTube thumbnail
// (maxresdefault 404s on some videos), then fall back to the glass-note tile.
const coverImgEl = document.getElementById("track-cover");
if (coverImgEl) {
  coverImgEl.addEventListener("error", () => {
    const src = coverImgEl.getAttribute("src") || "";
    if (src.includes("maxresdefault")) {
      coverImgEl.src = src.replace("maxresdefault", "hqdefault");
      return;
    }
    document.getElementById("cover-container")?.classList.remove("has-cover");
  });
}

// Transport controls — real playback control via the player tab (background routes it).
function sendMediaControl(action) {
  chrome.runtime.sendMessage({ type: "MEDIA_CONTROL", action }, () => {
    void chrome.runtime.lastError;
  });
}
const prevBtnEl = document.getElementById("btn-prev");
if (prevBtnEl)
  prevBtnEl.addEventListener("click", () => sendMediaControl("previous"));
const playPauseBtnEl = document.getElementById("btn-play-pause");
if (playPauseBtnEl)
  playPauseBtnEl.addEventListener("click", () => sendMediaControl("toggle"));
const nextBtnEl = document.getElementById("btn-next");
if (nextBtnEl)
  nextBtnEl.addEventListener("click", () => sendMediaControl("next"));

const pinLyricsBtn = document.getElementById("btn-pin-lyrics");
if (pinLyricsBtn) {
  pinLyricsBtn.addEventListener("click", () => {
    const tabId = latestSong && latestSong.tabId ? latestSong.tabId : null;

    if (isPipActive) {
      chrome.runtime.sendMessage({ type: "CLOSE_NATIVE_OVERLAY" }, () => {
        void chrome.runtime.lastError;
      });
      if (tabId) {
        chrome.tabs.sendMessage(tabId, { type: "CLOSE_PIP_LYRICS" }, () => {
          void chrome.runtime.lastError;
        });
      }
      isPipActive = false;
      updatePinButtonState();
      return;
    }

    const openBrowserPiPFallback = () => {
      if (!tabId) return;

      const handleOpenResult = async (res) => {
        if (res && res.success) {
          isPipActive = true;
          updatePinButtonState();
          window.close();
          return;
        }
        if (res && res.needsGesture) {
          try {
            const tab = await chrome.tabs.update(tabId, { active: true });
            if (tab && tab.windowId) {
              await chrome.windows.update(tab.windowId, { focused: true });
            }
          } catch (_) {}
          window.close();
          return;
        }
        if (res && res.error) {
          alert(res.error);
        }
      };

      chrome.tabs.sendMessage(
        tabId,
        { type: "OPEN_PIP_LYRICS" },
        async (res) => {
          if (chrome.runtime.lastError) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId },
                files: ["content.js"],
              });
              chrome.tabs.sendMessage(
                tabId,
                { type: "OPEN_PIP_LYRICS" },
                (retryRes) => {
                  void chrome.runtime.lastError;
                  handleOpenResult(retryRes);
                },
              );
            } catch (err) {
              console.error("Failed to inject content script for PiP:", err);
            }
            return;
          }
          handleOpenResult(res);
        },
      );
    };

    // Try native Windows 11 Acrylic overlay (VireoOverlay.exe) first; fallback to Document PiP if unregistered
    chrome.runtime.sendMessage({ type: "OPEN_NATIVE_OVERLAY" }, (nativeRes) => {
      if (!chrome.runtime.lastError && nativeRes && nativeRes.success) {
        isPipActive = true;
        updatePinButtonState();
        if (!window.location.search.includes("panel=1")) {
          window.close();
        }
        return;
      }
      openBrowserPiPFallback();
    });
  });
}

// Clear logs console
document.getElementById("btn-clear-logs").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "CLEAR_LOGS" }, (response) => {
    if (response && response.success) {
      document.getElementById("log-console").innerHTML =
        '<div class="log-item info"><span class="log-time">--:--:--</span><span class="log-text">Activity log cleared.</span></div>';
    }
  });
});

// Listen to runtime messages for real-time UI updates
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case "LOGS_UPDATED":
      renderLogs(message.logs);
      break;
    case "PIP_STATE_CHANGED":
      isPipActive = !!message.active;
      updatePinButtonState();
      break;
    case "SONG_UPDATED":
      latestSong = message.currentSong || null;
      updateNowPlaying(latestSong);
      if (!message.currentSong || message.songChanged) {
        chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
          if (response) {
            latestSong = response.currentSong || null;
            latestLyricsState = response.lyricsState || null;
            latestActiveLyric = response.activeLyric || null;
            if (
              latestSong &&
              latestLyricsState &&
              latestLyricsState.syncedLyrics
            ) {
              const liveLyric = computeLiveSyncedLyric(
                latestSong,
                latestLyricsState,
              );
              if (liveLyric) latestActiveLyric = liveLyric;
            }
            updateLyricsUI(latestActiveLyric, latestLyricsState);
          }
        });
      } else if (
        latestSong &&
        latestLyricsState &&
        latestLyricsState.syncedLyrics
      ) {
        const liveLyric = computeLiveSyncedLyric(latestSong, latestLyricsState);
        if (
          liveLyric &&
          (!latestActiveLyric ||
            latestActiveLyric.index !== liveLyric.index ||
            latestActiveLyric.text !== liveLyric.text ||
            latestActiveLyric.translation !== liveLyric.translation ||
            latestActiveLyric.isIntro !== liveLyric.isIntro)
        ) {
          latestActiveLyric = liveLyric;
          updateLyricsUI(latestActiveLyric, latestLyricsState);
        }
      }
      break;
    case "LYRICS_LOADED":
      latestLyricsState = message.lyricsState || null;
      if (latestSong && latestLyricsState && latestLyricsState.syncedLyrics) {
        latestActiveLyric = computeLiveSyncedLyric(
          latestSong,
          latestLyricsState,
        );
      }
      updateLyricsUI(latestActiveLyric, latestLyricsState);
      break;
    case "LYRIC_CHANGED": {
      const incoming = message.activeLyric || null;
      if (!latestLyricsState) {
        latestActiveLyric = incoming;
        chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
          if (response) {
            latestSong = response.currentSong || null;
            latestLyricsState = response.lyricsState || null;
            latestActiveLyric = response.activeLyric || null;
            if (
              latestSong &&
              latestLyricsState &&
              latestLyricsState.syncedLyrics
            ) {
              const liveLyric = computeLiveSyncedLyric(
                latestSong,
                latestLyricsState,
              );
              if (liveLyric) latestActiveLyric = liveLyric;
            }
            updateLyricsUI(latestActiveLyric, latestLyricsState);
          }
        });
      } else if (latestSong && latestLyricsState.syncedLyrics) {
        // Prefer local millisecond calculation so a delayed service-worker event
        // never reverts the displayed line backward by 1 line for 150ms.
        const liveLyric =
          computeLiveSyncedLyric(latestSong, latestLyricsState) || incoming;
        if (
          liveLyric &&
          (!latestActiveLyric ||
            latestActiveLyric.index !== liveLyric.index ||
            latestActiveLyric.text !== liveLyric.text ||
            latestActiveLyric.translation !== liveLyric.translation ||
            latestActiveLyric.isIntro !== liveLyric.isIntro)
        ) {
          latestActiveLyric = liveLyric;
          updateLyricsUI(latestActiveLyric, latestLyricsState);
        }
      } else {
        latestActiveLyric = incoming;
        updateLyricsUI(latestActiveLyric, latestLyricsState);
      }
      break;
    }
  }
});

// Smooth 150ms foreground ticker so synced lyrics advance on the exact millisecond while Popup is open
setInterval(() => {
  if (!PANEL_MODE || PANEL_PART === "main") {
    updateProgress(latestSong);
  }
  if (PANEL_MODE && PANEL_PART !== "lyrics") return;
  // The ticker advances the displayed lyric even while Discord sync is paused.
  if (!latestSong || latestSong.paused) return;
  if (!latestLyricsState || !latestLyricsState.syncedLyrics) return;

  const liveLyric = computeLiveSyncedLyric(latestSong, latestLyricsState);
  if (!liveLyric) return;

  if (
    !latestActiveLyric ||
    latestActiveLyric.index !== liveLyric.index ||
    latestActiveLyric.text !== liveLyric.text
  ) {
    latestActiveLyric = liveLyric;
    updateLyricsUI(latestActiveLyric, latestLyricsState);
  }
}, 150);

// Request immediate fresh player position & load initial state on open
document.addEventListener("DOMContentLoaded", () => {
  chrome.runtime.sendMessage({ type: "PING_PLAYER" }, () => {
    void chrome.runtime.lastError;
  });
  loadState();
});
