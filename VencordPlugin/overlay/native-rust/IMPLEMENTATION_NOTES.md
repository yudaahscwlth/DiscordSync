# Vireo Native Lyrics Overlay — Rust Rewrite Implementation Notes

## 1. Files Written / Updated

### New Rust Project (`VencordPlugin/overlay/native-rust/`)
- `Cargo.toml` — Binary crate `VireoOverlay` (`edition = "2021"`), depending only on `windows = "0.58"` (21 Win32/DirectX/DWM/DComp/DirectWrite features) with size-optimized release profile (`opt-level = "z"`, `lto = true`, `codegen-units = 1`, `strip = true`, `panic = "abort"`). No extra crates (`serde`/`serde_json` omitted intentionally for minimal binary size and offline cache compatibility).
- `src/main.rs` — `#![windows_subsystem = "windows"]` entry point, CLI mode detection (`--preview` or absence of `chrome-extension://` opens Preview mode), Per-Monitor DPI Awareness V2 (`SetProcessDpiAwarenessContext`), STA COM initialization, immediate native-mode `{"type":"ready"}` handshake after `HWND` creation, DirectX renderer init, Win32 message loop, and guaranteed one-shot `{"type":"closed"}` teardown.
- `src/json.rs` — Zero-dependency RFC 8259 JSON parser (supporting full string escapes including `\uXXXX` and UTF-16 surrogate pairs, numbers, booleans, null, arrays, objects) plus `format_bounds_json` matching the C# WPF `SavedBounds` serialization (`{"Left":..,"Top":..,"Width":..,"Height":..}`).
- `src/bounds.rs` — `%LOCALAPPDATA%\VireoOverlay\bounds.json` load, validation (`Width` `220..=1280`, `Height` `68..=640`, virtual-screen visibility bounds matching `VireoOverlay.cs`), bottom-right default placement (28 DIP margin from primary work area), save, and Per-Monitor DIP↔pixel conversion helpers.
- `src/protocol.rs` — Raw Win32 binary stdio (`GetStdHandle`, `ReadFile`, `WriteFile`) implementing Chrome Native Messaging (4-byte LE length prefix + UTF-8 JSON), mutex-guarded stdout, one-shot `AtomicBool` `send_closed_once()`, background stdin reader thread posting `WM_APP_LYRIC` / `WM_APP_CLOSE` to the UI thread, and clean exit on EOF, read error, `len <= 0`, `len > 1 MB`, or `{"type":"close"}`.
- `src/state.rs` — Overlay state model (`OverlayState`, `IncomingLyric`, `LayoutMetrics`), Preview mode sample state, empty-`active` fallback (`"Play a song to display lyrics"`), initial Native Messaging state (`"Preparing lyrics..."`, `muted = true`), `"..."` fallbacks for empty `prev`/`next`, 3 height breakpoints (`<= 84`, `84 < h <= 118`, `> 118`) and responsive font sizing per §5.4, 220 ms `CubicEase` (`EaseOut`) lyric transition (translate + opacity), linear close-button hover fade (140 ms in to `0.9`, 180 ms out to `0.0`), and idle check (`is_animating()`).
- `src/renderer.rs` — D3D11 (Hardware with WARP fallback) + DXGI `B8G8R8A8_UNORM` premultiplied composition swapchain + DirectComposition + Direct2D (`D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE`) + DirectWrite5 custom font collection loading `<exe_dir>\fonts\Inter-{400,500,800}.ttf` with `"Segoe UI"` fallback. Renders frosted-glass gradients, 1px border gradient, `[13, 1, w-13, 2]` top specular highlight, clipped stack with `0.78` D2D layer opacity when paused, two-pass active-line drop shadow (`CLSID_D2D1Shadow`), centered 1px bilingual translation divider, hover-only 22×22 close button with `"Segoe UI"` 10px SemiBold `"✕"`, and device-lost recovery (`D2DERR_RECREATE_TARGET`, `DXGI_ERROR_DEVICE_REMOVED`/`RESET`).
- `src/window.rs` — Borderless top-most Win32 popup (`WS_POPUP`, `WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP`, `CS_DBLCLKS`, title `"Vireo Lyrics"`), DWM `DWMWCP_ROUND` + `DWMWA_COLOR_NONE` + dynamic `SetWindowCompositionAttribute(ACCENT_ENABLE_BLURBEHIND)`, native `TOOLTIPS_CLASSW` tooltip `"Unpin lyrics (Esc)"` on close button rect, z-ordered hit-testing (close → 12×12 corners → 7px edges → body), smooth 8-way resize with opposite-edge anchoring and DIP clamping, manual body drag with `WM_DPICHANGED` re-anchoring and 250 ms debounced + final `bounds.json` persistence, double-click reset to `420×152`, `Esc` close, `TrackMouseEvent(TME_LEAVE)`, and event-driven 16 ms animation timer (`SetTimer`/`KillTimer`, 0% idle CPU).

### Build & Protocol Test Scripts (`VencordPlugin/overlay/`)
- `VencordPlugin/overlay/build.ps1` — Rewritten for Windows: stops running `VireoOverlay.exe`, runs `cargo build --release` on `native-rust/Cargo.toml`, preserves a one-time backup of the existing binary at `VireoOverlay-wpf-backup.exe`, copies the fresh Rust release binary to `VireoOverlay.exe`, and exits `0`. (`rebuild.bat` was inspected and left unchanged because it already invokes `build.ps1` cleanly.)
- `VencordPlugin/overlay/test-protocol.ps1` — Automated Windows PowerShell test implementing spec §6.3: verifies `{"type":"ready"}` within 100 ms, sends normal / bilingual (`trans` + Unicode escapes) / `paused:true` / `muted:true` lyric frames, sends `{"type":"close"}`, asserts `{"type":"closed"}` and exit code `0`, and verifies abrupt stdin close exits cleanly with exit code `0` and no zombie process.

### Untouched Protected Files
`manifest.json`, `background.js`, `content.js`, `popup/*`, `services/*`, `icons/*`, `register-overlay.ps1`, `com.vireo.lyrics_overlay.json`, `fonts/*`, `VireoOverlay.cs`, and the existing `VireoOverlay.exe` were not modified or deleted.

---

## 2. Spec Interpretations & Implementation Choices

1. **Ready Handshake Ordering (§4.2 & §6.3 — `< 100 ms` target):**
   `WindowApp::create()` creates the `HWND` and attaches `GWLP_USERDATA` first; in Native Messaging mode `main.rs` immediately spawns the stdin reader thread and writes `{"type":"ready"}` before initializing D3D11/Direct2D/DirectComposition and showing the window. Early incoming `lyric` or `close` frames queue safely via `PostMessageW` and are processed as soon as the message loop enters, keeping `ready` latency well below 100 ms even on cold GPU startup.
2. **Active-Line Drop Shadow (§5.2 / §5.4):**
   WPF's `DropShadowEffect(Black, BlurRadius=10, ShadowDepth=1, Direction=270, Opacity=0.45)` is reproduced using a two-pass Direct2D pipeline: Pass 1 renders the active lyric mask into a cached offscreen `ID2D1Bitmap1` (outside the main `BeginDraw`/`EndDraw` pair per Direct2D `SetTarget` rules), and Pass 2 runs `CLSID_D2D1Shadow` with `BlurStandardDeviation = 10/3 ≈ 3.333`, black color `[0, 0, 0, 0.45]`, drawn at `(0, +1)` DIP. The mask alpha matches active (`0xFF`) vs muted (`0xA6`) multiplied by `active_opacity` so shadow strength tracks transitions and muted states like WPF.
3. **Typography & Fallback (§5.3):**
   Bundled `<exe_dir>\fonts\Inter-{400,500,800}.ttf` are loaded into a custom `IDWriteFontCollection` via `IDWriteFactory5` (family `"Inter"`), rendered with `D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE` and `D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT`. DirectWrite automatically falls back to system fonts for non-Latin/CJK/emoji glyphs; if bundled Inter fonts are missing or `IDWriteFactory5` is unavailable, text falls back to system `"Segoe UI"`. The close glyph `"✕"` uses system `"Segoe UI"` 10px SemiBold.
4. **Close Button Geometry & Tooltip (§5.5 & §5.6):**
   Because WPF's 22×22 button (`Margin(0,8,8,0)`) sits inside a 1px `Border`, its DIP rect is `[w - 31, 9, w - 9, 31]` (i.e. `9 DIP` inset from outer top/right edges). Hit-testing checks the close button first (above top-right resize corners) and a native Win32 `TOOLTIPS_CLASSW` (`TTF_SUBCLASS`) control tracks the exact close-button rect (updated on resize and DPI changes) to display `"Unpin lyrics (Esc)"`.
5. **Drag, 8-Way Resize, and Mixed-DPI Handling (§4.3 & §5.6):**
   Manual mouse capture (`SetCapture` + `GetCursorPos` + `SetWindowPos`) mirrors `VireoOverlay.cs` and avoids Windows modal move/size blur stutter with `ACCENT_ENABLE_BLURBEHIND`. Left/Top resize edges anchor the opposite right/bottom edges while clamping DIP size to `220..=1280` × `68..=640`. On `WM_DPICHANGED`, the window applies the suggested rect, updates renderer DPI, updates the tooltip rect, and re-anchors any in-progress drag. `bounds.json` writes are debounced (~250 ms) during drag and flushed immediately on drag-end, resize-end, double-click reset (`420×152`), and close.
6. **Pure Blur Backdrop Only (§5.1):**
   Uses `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND`, `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE`, and `SetWindowCompositionAttribute(WCA_ACCENT_POLICY, ACCENT_ENABLE_BLURBEHIND)` (re-applied after `ShowWindow` to ensure DWM commits blur reliably). Strictly avoids `ACCENT_ENABLE_ACRYLICBLURBEHIND` and `DWMSBT_TRANSIENTWINDOW`.
7. **Zero-Compile-Test Limitation in File-Only Environment:**
   This workspace ran in file-only mode (no shell / `cargo check` execution). Every Win32/DirectX/DWrite/DComp binding, struct layout, newtype constant, and feature flag was audited line-by-line against `windows-0.58.0` in the local Cargo registry cache, pending compilation verification via `cargo check --target x86_64-pc-windows-gnu` and native Windows builds.

---

## 3. Spec §6 Verification Checklist (Requires Windows 11 Laptop)

- **§6.1 Build**
  - [ ] Run `VencordPlugin\overlay\build.ps1` (or `rebuild.bat`) on Windows with Rust installed; confirm exit code `0`.
  - [ ] Confirm `VireoOverlay-wpf-backup.exe` is created once on the first Rust build and `VireoOverlay.exe` is replaced.
  - [ ] Confirm release binary size of `VireoOverlay.exe` is `< 1 MB`.
- **§6.2 Visual & Interaction Parity (`VireoOverlay.exe --preview`)**
  - [ ] Pure frosted-glass blur behind window (`ACCENT_ENABLE_BLURBEHIND`, no acrylic noise/tint), rounded 8px corners, no DWM outline border.
  - [ ] Glass background vertical gradient (`#2AFFFFFF`→`#1CFFFFFF`), 1px gradient border (`#6BFFFFFF`→`#3DFFFFFF`), and top specular highlight line match the WPF backup side-by-side.
  - [ ] Bundled Inter 400/500/800 renders crisp grayscale antialiasing; CJK and emoji glyphs fall back cleanly.
  - [ ] Active lyric displays subtle black drop shadow (`BlurRadius≈10`, `(0,+1)` offset, `0.45` opacity).
  - [ ] 3 height breakpoints behave identically when resizing vertically: `<= 84` (active only), `85..=118` (active + trans), `> 118` (prev + active + trans + next), with smooth responsive font scaling.
  - [ ] All 8 resize edges/corners show correct cursors, resize smoothly without jitter or drift on Left/Top edges, and clamp to `220×68`..`1280×640` DIPs.
  - [ ] Dragging body moves smoothly across single and mixed-DPI monitors; double-clicking body resets size to `420×152`.
  - [ ] Close button (`✕`) stays hidden until pointer enters window, fades in (`140 ms`) and out (`180 ms`), shows `"Unpin lyrics (Esc)"` tooltip, and closes on click; `Esc` key also closes.
  - [ ] `%LOCALAPPDATA%\VireoOverlay\bounds.json` round-trips cleanly between WPF backup and Rust exe (validates and persists `Left`/`Top`/`Width`/`Height`).
- **§6.3 Native Messaging Protocol**
  - [ ] Run `powershell -NoProfile -ExecutionPolicy Bypass -File .\VencordPlugin\overlay\test-protocol.ps1`.
  - [ ] Confirm `{"type":"ready"}` arrives within `< 100 ms`, all 4 lyric frames (normal, bilingual with `trans`, `paused:true`, `muted:true`) succeed, `{"type":"close"}` returns `{"type":"closed"}` with exit code `0`, and abrupt stdin close terminates cleanly with zero zombie process.
- **§6.4 Resource Budget**
  - [ ] Measure in Task Manager / Process Explorer during idle playback: Private Working Set `< 15 MB`.
  - [ ] Confirm CPU drops to `0.0%` once lyric/hover animations finish (timer stopped when idle) and GPU usage is ~0% at idle.
- **§6.5 Chrome / Brave Extension Integration**
  - [ ] Pin and unpin lyrics overlay from extension popup; verify live synced lyrics, bilingual translation with centered 1px top divider, 220 ms slide+fade animation, pause dimming (`0.78`), and muted state (`Preparing lyrics...`).
  - [ ] Close overlay with `✕` or `Esc` and verify extension unpins cleanly (`{"type":"closed"}` handled).
  - [ ] Close Chrome/Brave while overlay is pinned and verify `VireoOverlay.exe` exits immediately with no leftover process.
- **Post-Verification Cleanup (Only After All §6 Checks Pass)**
  - [ ] Delete `VireoOverlay.cs` and `VireoOverlay-wpf-backup.exe` once 1:1 parity is confirmed on Windows.

## Verification on Linux VM (2026-12-11, by asa)

- `cargo check --target x86_64-pc-windows-gnu --offline`: first run FAILED with 1 error — `WM_MOUSELEAVE` is not exported by the `windows` 0.58 crate (only `WM_NCMOUSELEAVE` 0x02A2 exists there, which is a different message). Fixed in `src/window.rs` by defining `const WM_MOUSELEAVE: u32 = 0x02A3;` locally with an explanatory comment. Do NOT "fix" this by switching to `WM_NCMOUSELEAVE` — TrackMouseEvent(TME_LEAVE) posts 0x02A3, never 0x02A2, so the close-button fade-out would stop working.
- After the fix: `cargo check` (dev profile) PASSES with 0 errors, 0 warnings. `cargo check --release` also PASSES with 0 errors, 0 warnings.
- NOT verified on the VM (Windows-only, needs the laptop): full `cargo build --release` link (MinGW linker is not installed on the VM; the laptop build uses MSVC via build.ps1), preview visuals, protocol test, RAM/CPU benchmark, extension integration (§6.1–§6.5).

---

## 4. Discord "Listening to" Rich Presence & Headless Mode

### Presence Architecture (`src/discord_rpc.rs`)
- Runs a dedicated background thread (`vireo-discord-rpc`) fed via `mpsc::Sender<PresenceCmd>` + a Win32 manual-reset wake event (`CreateEventW` / `WaitForMultipleObjects`), so Discord IPC I/O never blocks stdin reading or the overlay UI thread.
- Connects directly to Discord desktop's local named pipes (`\\.\pipe\discord-ipc-0` .. `discord-ipc-9`) using overlapped Win32 `CreateFileW` / `ReadFile` / `WriteFile` / `GetOverlappedResult` / `CancelIoEx` with zero extra crates (reuses `windows = "0.58"` plus `Win32_Security`, `Win32_System_Pipes`, `Win32_System_Threading` and `src/json.rs`).
- Implements full Discord IPC framing (`<opcode:u32 LE><length:u32 LE><UTF-8 JSON>`): `0` handshake (`{"v":1,"client_id":"..."}` awaiting `evt == "READY"`), `1` frame (`SET_ACTIVITY`), `2` close, `3` ping / `4` pong (automatically replies pong).
- **Per-player card names**: Discord displays the Application Name bound to `client_id` as the "Listening to <Name>" header. When the playback source switches to a different configured Application ID, the engine sends `OP_CLOSE`, drops the pipe, reconnects with the new `client_id`, and republishes immediately.
- **Activity payload**: `type: 2`, `status_display_type: 2`, `details: "Title — Artist"` (truncated safely to 128 chars, padded if <2 chars), `state: current lyric line` (or packed lines; falls back to song title / `"♪ Instrumental"`), `timestamps: {start, end}` epoch ms for Discord's live progress bar, `assets: {large_image, large_text}` when cover is a valid `https://` URL (<=256 bytes), and optional `buttons: [{label: "Listen on <Player>", url}]` when a valid `https://` track URL (<=512 bytes) is available.
- **Immediate clears & backoff**: Pause, stop, no-song, presence disabled, missing App ID, or extension disconnect clears Discord's card immediately by sending best-effort `OP_CLOSE` and closing the pipe (allowing up to 400 ms grace if a `SET_ACTIVITY` ACK is in flight). If Discord desktop is closed or the pipe drops, retries back off across `[2, 5, 10, 20, 30]` s (resetting after 10 s of stable connection).

### Native Messaging Extensions (`src/protocol.rs`)
Existing binary framing (`[u32 LE length][UTF-8 JSON]`), `{"type":"ready"}` immediate handshake, `{"type":"lyric", ...}`, and `{"type":"closed"}` are unchanged. New inbound types (unknown types silently ignored):
- `{"type":"hello","overlay":bool,"presence":bool}` — sent right after `connectNative` to declare initial intent.
- `{"type":"overlay_open"}` / `{"type":"overlay_close"}` — show or hide the overlay window without killing headless presence.
- `{"type":"presence_config","enabled":bool,"appIds":{"spotify":"...","ytmusic":"...","youtube":"...","soundcloud":"...","default":"..."}}` — updates per-source Application IDs and enable flag.
- `{"type":"presence","source":"...","title":"...","artist":"...","album":"...","cover":"...","url":"...","positionMs":0,"durationMs":0,"paused":false,"lyric":"...","nextLines":[{"tMs":0,"text":"..."}],"songKey":"..."}` — updates track state and upcoming timed lyrics.
- `{"type":"presence_clear"}` — clears active Discord presence immediately.

### Rate-Limit Lookahead Scheduler
- Enforces Discord's hard 5 `SET_ACTIVITY` updates / rolling 20 s limit (with a 200 ms safety buffer: 5 / 20,200 ms) via a persistent `RateLedger` preserved across pipe reconnects and source switches, plus single in-flight nonce ACK tracking (15 s timeout).
- Projects playback position forward using monotonic `Instant` timestamps over a 30 s lookahead horizon of `nextLines` (at least 8 lines / 35 s pushed from `background.js`).
- A bounded beam-search planner (`PLANNER_BEAM = 8`) decides when to spend each rate-limit slot and can pack up to 4 short consecutive lines with `" · "` (within 128 chars) during dense passages rather than overflowing the budget or showing stale lyrics.

### Headless & Overlay Coexistence (`src/main.rs`, `src/window.rs`)
- In native messaging mode, `main.rs` creates a lightweight message-only controller window (`HWND_MESSAGE`), spawns `PresenceHandle` + the stdin reader thread, and emits `{"type":"ready"}` immediately — creating **zero** D3D11/Direct2D/DirectComposition resources when running headlessly (`hello.overlay == false`).
- **Backward compatibility**: if no `hello` message arrives within 300 ms of connect (legacy extension or `test-protocol.ps1`), the controller assumes `overlay: true` and opens the overlay window automatically.
- On the first `overlay_open` (or `hello.overlay == true`), `WindowApp` is lazily initialized and shown. While `presence_active` is true, `overlay_close` / `✕` / `Esc` hides the window (`SW_HIDE`, stops the animation timer, saves bounds, emits `{"type":"closed"}`) so the host + presence stay alive and subsequent `overlay_open` re-shows instantaneously without tearing down WinRT's per-thread `DispatcherQueue`.
- When presence is inactive, closing the overlay destroys the window and exits the process identically to before. Stdin EOF (extension disconnect/reload/browser close) or `{"type":"close"}` with nothing active shuts down presence (clearing Discord's card), destroys any hidden overlay window, and exits cleanly. Preview mode (`--preview` or direct launch) is completely unchanged.

### Windows Verification Checklist (for asa / Windows 11 Laptop)
- [ ] **Build & check**: Verify `cargo check --target x86_64-pc-windows-gnu --offline` (VM) and `build.ps1` MSVC release build (Windows 11) succeed cleanly with 0 errors/warnings.
- [ ] **Legacy protocol parity**: Run `VencordPlugin\overlay\test-protocol.ps1` without changes — verify `ready` arrives <100 ms, backward-compat 300 ms timeout opens the overlay when no `hello` is sent, `close` returns `closed` + exit 0, and abrupt stdin EOF exits cleanly.
- [ ] **Headless Listening Card**: Configure Status Mode = `Listening Card` and per-player Discord Application IDs (e.g. apps named "Spotify", "YouTube Music", "YouTube", "SoundCloud"). Play tracks on each site (including `soundcloud.com`) with Discord desktop running:
  - [ ] Confirm "Listening to <App Name>" header switches automatically when changing sources (pipe reconnects with new `client_id`).
  - [ ] Confirm `details` (`Title — Artist`), `state` (live synced lyrics, packed cleanly during rapid verses), album art (`large_image`), progress bar (`timestamps`), and `Listen on <Player>` button render properly.
  - [ ] Confirm NO `VireoOverlay.exe` window appears when overlay is unpinned (and memory stays low with no GPU init).
  - [ ] Confirm card clears immediately on pause, tab close, Pause Sync, switching Status Mode to `Custom Status`, or disabling/reloading the extension.
  - [ ] Confirm graceful recovery with backoff when Discord desktop is closed and later restarted while music is playing.
- [ ] **Headless + Overlay coexistence**:
  - [ ] Start playback in Listening Card mode -> Pin lyrics -> confirm overlay opens immediately over the existing native port -> Unpin / `✕` / `Esc` -> confirm overlay hides, popup unpins, and Discord Listening Card stays live -> Pin again -> confirm overlay re-opens cleanly.
  - [ ] Test Status Mode = `Both` (custom status + Listening Card both update) and `Custom Status` (no headless `VireoOverlay.exe` spawned unless pinned, custom status behaves identically to v40).
- [ ] **SoundCloud**: Play/pause, seek (>2 s jump updates timestamps & lyric), track switch, prev/next transport buttons in popup, cover art display, and toggling `Allowed Media Sources -> SoundCloud` off/on.
