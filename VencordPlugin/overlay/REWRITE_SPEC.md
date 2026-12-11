# Vireo Native Overlay — 1:1 Native Rewrite Specification (Rust / Native Win32)

Dokumen ini adalah spesifikasi lengkap untuk melakukan **rewrite 1:1** komponen native overlay **Vireo** (`VireoOverlay.exe`) agar jauh lebih ringan secara RAM, startup time, dan CPU **tanpa mengubah tampilan UI, animasi, interaksi, maupun protokol komunikasi ekstensi sedikit pun**.

---

## 1. Scope Pekerjaan (WAJIB DIPATUHI)

### ✅ Yang BOLEH & HARUS di-rewrite
- **`overlay/VireoOverlay.exe`** — saat ini ditulis dengan C# + WPF (.NET Framework 4.x) di `overlay/VireoOverlay.cs` (~30–55 MB RAM, ~300–600 ms startup).
- **`overlay/build.ps1`** (dan `overlay/rebuild.bat` jika perlu) — agar menghasilkan output binary tepat di `overlay/VireoOverlay.exe`.
- Source baru (misalnya `overlay/native-rust/` untuk Rust atau `overlay/VireoOverlay.cpp` untuk C++), dan setelah verifikasi 1:1 lolos, `overlay/VireoOverlay.cs` bisa dihapus agar repo bersih.

### ❌ Yang TIDAK BOLEH diubah
- **Seluruh file Chrome Extension**:
  - `manifest.json`
  - `background.js`
  - `content.js`
  - `popup/popup.html`, `popup/popup.css`, `popup/popup.js`
  - `services/*.js`
  - `icons/*`
  - *Alasan*: Chrome Extension MV3 wajib berjalan di JavaScript. Bottleneck extension ada pada proses Chromium & CSS/SVG rendering, bukan kecepatan JS (JS CPU sudah `< 0.3%` setelah audit v39). Rewrite ke WASM tidak menurunkan RAM Chromium.
- **Native Messaging registration & manifest**:
  - `overlay/register-overlay.ps1`
  - `overlay/com.vireo.lyrics_overlay.json` (tetap menunjuk ke `overlay\VireoOverlay.exe` dengan host name `com.vireo.lyrics_overlay`).
- **Font bundle**:
  - `overlay/fonts/Inter-400.ttf`
  - `overlay/fonts/Inter-500.ttf`
  - `overlay/fonts/Inter-800.ttf`
  - *(Catatan: `Inter-700.ttf` sudah dihapus karena bobot 700 tidak pernah dipakai.)*

---

## 2. Kondisi Environment & Pilihan Toolchain (Terverifikasi di PC Ini)

- **OS**: Windows 11 x64
- **Visual Studio 2022 Community (MSVC `14.44.35207`)**: **Sudah terpasang**
  - Compiler: `C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe`
  - Env script: `C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat`
- **Windows 11 SDK**: **Sudah terpasang** (`10.0.26100.0` dan `10.0.19041.0` di `C:\Program Files (x86)\Windows Kits\10\`)
- **Rust (`rustc` / `cargo`)**: **Belum terpasang** saat audit ini dibuat.

### Opsi Implementasi
1. **Opsi 1 — Rust (Target utama permintaan user)**:
   - Install Rust terlebih dahulu (`winget install Rustlang.Rustup` atau `rustup-init.exe`). Karena MSVC 2022 + Windows 11 SDK sudah terpasang, tidak perlu install VS Build Tools lagi.
   - Stack: Win32 (`windows` crate) + Direct2D (`ID2D1DeviceContext` / DirectComposition + DXGI premultiplied alpha swapchain) + DirectWrite (`IDWriteFactory` + custom font file loader untuk `fonts/Inter-*.ttf`) + DWM (`dwmapi` + `user32` `SetWindowCompositionAttribute`).
   - Target build: `cargo build --release` dengan `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `strip = true`, `panic = "abort"`, dan `#![windows_subsystem = "windows"]` agar tidak memunculkan jendela console.
   - Target resource: **~4–12 MB RAM**, **~20–50 ms startup**, **~0.0% idle CPU**.
2. **Opsi 2 — Native C++20 (Alternatif 0-install dengan performa identik)**:
   - Langsung compile dengan MSVC 2022 + Windows SDK 10.0.26100 yang sudah ada (0 crate eksternal, binary ~60–120 KB, RAM/startup/CPU identik dengan Rust).

---

## 3. Referensi Implementasi Eksisting

Baca **`overlay/VireoOverlay.cs`** secara penuh sebagai *source of truth* 1:1 (888 baris), dan cek integrasinya di **`background.js`** bagian:
- `NATIVE_OVERLAY_HOST = "com.vireo.lyrics_overlay"`
- `buildNativeOverlayPayload(...)`
- `openNativeOverlay()` / `closeNativeOverlay()` / `pushStateToNativeOverlay()`

---

## 4. Spesifikasi Protokol & Perilaku (1:1 Wajib Persis)

### 4.1 CLI Arguments & Launch Mode
- Cek `args`:
  - `explicitPreview`: ada arg berawalan `--preview` (case-insensitive).
  - `hasChromeOriginArg`: ada arg berawalan `chrome-extension://` (case-insensitive).
  - `previewMode = explicitPreview || !hasChromeOriginArg` (jadi double-click `VireoOverlay.exe` langsung membuka preview).
- **Preview mode**:
  - Tidak membaca stdin, tidak menulis stdout.
  - Langsung tampilkan sample state (tanpa animasi):
    - `prev`: `"But her boyfriend's like her dad, just like a dad"`
    - `active`: `"And all those flames that burned before him"`
    - `trans`: `""`
    - `next`: `"Now he's gotta firefight, got cool the bad"`
    - `paused`: `false`
    - `muted`: `false`
- **Native Messaging mode (`!previewMode`)**:
  - State awal sebelum pesan pertama datang: `active = "Preparing lyrics..."`, `muted = true`, `prev/trans/next` tersembunyi.
  - Jalankan background thread pembaca `stdin`.
  - Segera kirim `{"type":"ready"}` ke `stdout` (penting: `background.js` menunggu max 450 ms untuk pesan `ready`).
  - Saat window ditutup (`WM_CLOSE` / `WM_DESTROY`), kirim `{"type":"closed"}` ke `stdout`.
  - Saat `stdin` EOF / error / disconnect / panjang pesan `<= 0` atau `> 1048576` (1 MB), tutup window dengan bersih dan exit proses.

### 4.2 Chrome Native Messaging Framing (Binary Stdio)
- **KRITIS di Windows**: Pastikan handle `stdin` dan `stdout` dibaca/ditulis dalam **raw binary mode** (tanpa translasi `\n` <-> `\r\n`, misalnya langsung `GetStdHandle(STD_INPUT_HANDLE)` / `ReadFile` / `WriteFile` atau Rust `io::stdin()`/`io::stdout()` raw bytes).
- Format frame: `[4-byte little-endian uint32 length][UTF-8 JSON payload]`.
- Pastikan tidak ada log debug apa pun yang tercetak ke `stdout`!
- **Inbound JSON dari `background.js`**:
  1. Tutup overlay:
     ```json
     {"type":"close"}
     ```
  2. Update lirik:
     ```json
     {
       "type": "lyric",
       "prev": "previous line or empty",
       "active": "active line",
       "trans": "translation line or empty",
       "next": "next line or empty",
       "paused": false,
       "muted": false
     }
     ```
     - Jika `active` kosong/null -> fallback `"Play a song to display lyrics"`.
     - Jika `prev` kosong -> teks display `"..."` (hanya muncul di mode tinggi full saat `!muted`).
     - Jika `next` kosong -> teks display `"..."` (hanya muncul di mode tinggi full saat `!muted`).
- **Outbound JSON ke `background.js`**:
  - `{"type":"ready"}`
  - `{"type":"closed"}`

### 4.3 Persistensi Posisi & Ukuran (`bounds.json`)
- Lokasi: `%LOCALAPPDATA%\VireoOverlay\bounds.json` (buat folder jika belum ada).
- Format JSON (harus kompatibel dengan file lama yang dibuat versi C#):
  ```json
  {"Left":1472,"Top":860,"Width":420,"Height":152}
  ```
  *(Nilai dalam logical pixels / DIPs, dibulatkan ke bilangan bulat).*
- Default jika file belum ada atau rusak:
  - `Width = 420`, `Height = 152`
  - `Left = max(24, WorkArea.Right - Width - 28)`
  - `Top = max(24, WorkArea.Bottom - Height - 28)`
- Validasi saat load:
  - `Width` valid jika `[220, 1280]`
  - `Height` valid jika `[68, 640]`
  - `Left` valid jika `[VirtualScreenLeft - Width + 60, VirtualScreenRight - 60]`
  - `Top` valid jika `[VirtualScreenTop, VirtualScreenBottom - 40]`
- Simpan saat: selesai drag, selesai resize, double-click reset (`420x152`), dan saat window ditutup. *(Improvement aman: debounce simpan saat drag dibanding C# yang menulis file di setiap pixel `LocationChanged`.)*

---

## 5. Spesifikasi Visual, DWM, & Layout (1:1 Pixel-Accurate)

### 5.1 Window Style & DWM Blur (CRITICAL)
- **Window flags**:
  - Borderless (`WS_POPUP`), Always-on-Top (`WS_EX_TOPMOST`), tidak tampil di Taskbar (`WS_EX_TOOLWINDOW`), Per-Monitor DPI Aware V2 (`SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)`).
  - Title: `"Vireo Lyrics"`.
  - Batas ukuran (DIPs): `MinWidth = 220`, `MinHeight = 68`, `MaxWidth = 1280`, `MaxHeight = 640`.
- **Transparent compositing**:
  - Gunakan **DirectComposition + DXGI swapchain (`DXGI_ALPHA_MODE_PREMULTIPLIED`) + Direct2D** dengan `WS_EX_NOREDIRECTIONBITMAP` (atau arsitektur premultiplied-alpha D2D yang kompatibel penuh dengan DWM blur behind).
  - *Catatan penting*: Test pastikan `SetWindowCompositionAttribute(ACCENT_ENABLE_BLURBEHIND)` bekerja mulus dengan transparansi D2D dan tidak menghasilkan background hitam/opaque atau kotak sudut saat di-drag/resize.
- **DWM Attributes (WAJIB SAMA PERSIS dengan C#)**:
  - `DwmSetWindowAttribute(hwnd, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, &2 /* DWMWCP_ROUND */, 4)` -> sudut membulat 8px native Windows 11 (memotong blur dan konten tanpa artefak sudut kotak).
  - `DwmSetWindowAttribute(hwnd, 34 /* DWMWA_BORDER_COLOR */, &0xFFFFFFFE /* DWMWA_COLOR_NONE */, 4)` -> hilangkan border aksen Windows 11.
  - `SetWindowCompositionAttribute(hwnd, WCA_ACCENT_POLICY = 19)` dengan:
    ```c
    struct AccentPolicy {
        int AccentState;    // 3 = ACCENT_ENABLE_BLURBEHIND
        uint AccentFlags;   // 0
        uint GradientColor; // 0
        uint AnimationId;   // 0
    };
    ```
  - **LARANGAN**: Jangan ganti ke `DWMSBT_TRANSIENTWINDOW` (blur hilang saat unfocused) atau `ACCENT_ENABLE_ACRYLICBLURBEHIND` (Win11 24H2/25H2 meng-clamp luminositas 85% dan patah-patah saat drag).

### 5.2 Glass Surface & Border
- **Background fill**: Linear gradient vertikal (atas -> bawah), rounded rect radius `8px`:
  - Stop 0.0: `ARGB(0x2A, 0xFF, 0xFF, 0xFF)` (~16.5% putih)
  - Stop 1.0: `ARGB(0x1C, 0xFF, 0xFF, 0xFF)` (~11.0% putih)
- **Outer border (`1px`)**: Linear gradient vertikal, rounded rect radius `8px`:
  - Stop 0.0: `ARGB(0x6B, 0xFF, 0xFF, 0xFF)` (42% putih)
  - Stop 1.0: `ARGB(0x3D, 0xFF, 0xFF, 0xFF)` (24% putih)
- **Top inner specular highlight**: Garis tinggi `1px` di tepi atas, margin kiri & kanan `12px`, linear gradient horizontal:
  - Stop 0.0: `ARGB(0x00, 0xFF, 0xFF, 0xFF)`
  - Stop 0.5: `ARGB(0x47, 0xFF, 0xFF, 0xFF)`
  - Stop 1.0: `ARGB(0x00, 0xFF, 0xFF, 0xFF)`

### 5.3 Typography & Bundled Fonts
- Load font dari `<exe_dir>\fonts\` menggunakan DirectWrite custom font collection/set (`Inter-400.ttf`, `Inter-500.ttf`, `Inter-800.ttf`). Fallback ke `"Segoe UI"` jika folder/file tidak ada.
- Semua teks lirik: rata tengah (`DWRITE_TEXT_ALIGNMENT_CENTER`), ClearType / grayscale AA berkualitas tinggi di atas premultiplied alpha.
- **Tumpukan lirik (vertically centered di dalam window)**:
  1. **`prev`**:
     - Font: Inter `400` (Normal), warna `ARGB(0x80, 0xFF, 0xFF, 0xFF)` × opacity `0.78` (~`rgba(255,255,255,0.39)`).
     - Single line (`NoWrap`) dengan trimming ellipsis (`...`).
     - Margin bawah: `12px`.
  2. **`active`**:
     - Jika `!muted`: Inter `800` (ExtraBold), warna `#FFFFFFFF`.
     - Jika `muted`: Inter `500` (Medium), warna `ARGB(0xA6, 0xFF, 0xFF, 0xFF)`.
     - Word wrap, `LineHeight = round(activeSize * 1.44)`.
     - Drop shadow: hitam (`#000000`), opacity `0.45`, blur radius `10`, offset Y `+1px` (direction 270°).
  3. **`trans` (dibungkus container border-top)**:
     - Font: Inter `500` (Medium), warna `ARGB(0xB8, 0xFF, 0xFF, 0xFF)`, word wrap, `LineHeight = round(transSize * 1.4)`.
     - Container wrapper: lebar mengikuti teks (centered horizontally), margin `(18, 6, 18, 0)`, padding atas `5px`, garis border atas `1px solid ARGB(0x29, 0xFF, 0xFF, 0xFF)`.
     - Disembunyikan jika `trans` kosong.
  4. **`next`**:
     - Sama persis dengan `prev`, tapi margin atas `12px` (bukan bawah).
- **Paused state**: Jika `paused == true`, seluruh stack lirik dirender dengan opacity `0.78` (else `1.0`).

### 5.4 Responsive Sizing & 3 Breakpoint Tinggi
Hitung ukuran font (dalam DIPs) dari lebar `w` dan tinggi `h` window:
- `activeSize = clamp(min(w * 0.043, h * 0.12), 14.0, 26.0)`
- `subSize = clamp(min(w * 0.029, h * 0.082), 11.0, 15.0)`
- `transSize = clamp(min(w * 0.031, h * 0.092), 11.0, 16.0)`

Visibilitas & padding stack berdasarkan tinggi `h` (DIPs):
| Kondisi Tinggi | `prev` | `active` | `trans` | `next` | Padding Stack `(L, T, R, B)` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `h <= 84` | Hidden | Visible | Hidden | Hidden | `(18, 4, 18, 4)` |
| `84 < h <= 118` | Hidden | Visible | Jika `!trans.is_empty()` | Jika `trans.is_empty() && hasNextValue` | `(20, 8, 20, 8)` |
| `h > 118` | Jika `hasPrevValue \|\| !isMuted` | Visible | Jika `!trans.is_empty()` | Jika `hasNextValue \|\| !isMuted` | `(24, 14, 24, 14)` |

### 5.5 Animasi (Event-Driven, 0% CPU saat Idle)
- **Transisi lirik baru** (hanya jika `animate && hadPrev && activeChanged`):
  - Durasi `220 ms`, easing **Cubic Ease Out** (`1 - (1 - t)^3`).
  - `active`: `translateY: +5.0 -> 0.0 px`, `opacity: 0.28 -> 1.0`.
  - `trans` (jika tampil): `translateY: +4.0 -> 0.0 px`, `opacity: 0.20 -> 1.0`.
- **Hover tombol close (`✕`)**:
  - Posisi: pojok kanan atas, `22×22 px` lingkaran (`radius 11`), margin kanan `8px`, atas `8px`.
  - Fill: `ARGB(0x45, 0x00, 0x00, 0x00)`, border `1px ARGB(0x4D, 0xFF, 0xFF, 0xFF)`, ikon `✕` warna `ARGB(0xE6, 0xFF, 0xFF, 0xFF)` `10px` SemiBold, cursor `IDC_HAND`, tooltip `"Unpin lyrics (Esc)"`.
  - Mouse enter window: fade opacity `-> 0.9` dalam `140 ms`.
  - Mouse leave window (`WM_MOUSELEAVE` via `TrackMouseEvent`): fade opacity `-> 0.0` dalam `180 ms`.
- **Penting untuk hemat CPU**: Timer animasi (mis. ~60fps / 16ms) **hanya berjalan saat ada animasi aktif** (transisi lirik 220ms atau fade tombol close 140–180ms). Begitu animasi selesai, matikan timer -> **0% CPU saat idle**.

### 5.6 Interaksi Mouse & Keyboard
- **Resize 8 arah** (prioritas di bawah tombol `✕`):
  - 4 tepi: ketebalan `7px` (`Left`/`Right` -> `IDC_SIZEWE`, `Top`/`Bottom` -> `IDC_SIZENS`).
  - 4 sudut: `12×12 px` (`TopLeft`/`BottomRight` -> `IDC_SIZENWSE`, `TopRight`/`BottomLeft` -> `IDC_SIZENESW`).
  - Smooth resize memakai `GetCursorPos` + DPI conversion, clamp ke `[MinWidth..MaxWidth]` & `[MinHeight..MaxHeight]`, jaga tepi berlawanan tetap diam saat resize dari kiri/atas.
- **Drag body**: Klik kiri & geser di area selain resize handle dan tombol `✕` memindahkan window secara halus (`WM_NCLBUTTONDOWN` / `HTCAPTION` atau manual capture).
- **Double-click body**: Reset ukuran window ke `420×152` (DIPs) dan simpan `bounds.json`.
- **Keyboard**: Tekan `Esc` menutup window.

---

## 6. Checklist Verifikasi Wajib Sebelum Selesai

1. **Build Script**:
   - `overlay/build.ps1` (dan `overlay/rebuild.bat`) mem-build `overlay/VireoOverlay.exe` dengan exit code 0 dan otomatis menutup `VireoOverlay.exe` yang sedang berjalan sebelum overwrite.
2. **Preview Visual 1:1**:
   - Jalankan `overlay/VireoOverlay.exe --preview`.
   - Pastikan: blur tetap aktif saat window tidak fokus, sudut 8px mulus tanpa artefak kotak, font `Inter` 400/500/800 ter-load (bukan Segoe UI), drop shadow lirik aktif muncul, tombol `✕` fade in/out saat hover, drag halus, resize 8 arah mulus, 3 breakpoint tinggi (`<=84`, `<=118`, `>118`) bekerja, double-click reset ke `420×152`, `Esc` menutup window, dan `%LOCALAPPDATA%\VireoOverlay\bounds.json` tersimpan dengan format `Left/Top/Width/Height`.
3. **Automated Native Messaging Protocol Test**:
   - Jalankan `VireoOverlay.exe chrome-extension://belddichcmkhhghkoigahpplggeceibh/` dari test harness:
     - Verifikasi terima frame `{"type":"ready"}` dalam `< 100 ms`.
     - Kirim frame `lyric` (normal, bilingual dengan `trans`, `paused: true`, `muted: true`).
     - Kirim frame `{"type":"close"}` dan verifikasi terima `{"type":"closed"}` lalu proses exit dengan code 0.
     - Test tutup `stdin` mendadak -> proses harus keluar bersih (tidak menjadi zombie process).
4. **Benchmark Resource**:
   - Cek Working Set RAM & CPU di Task Manager / PowerShell `Get-Process VireoOverlay`:
     - Target RAM: **< 15 MB** (turun dari ~30–55 MB versi WPF).
     - Target CPU idle: **0.0%**.
5. **Kompatibilitas Ekstensi**:
   - Reload ekstensi Vireo di Chrome/Brave -> klik tombol Pin -> pastikan lirik langsung tersinkronisasi tanpa mengubah `background.js` atau `register-overlay.ps1`.
