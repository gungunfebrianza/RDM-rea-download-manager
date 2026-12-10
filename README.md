<div align="center">

# Rea Download Manager

**A fast, modern, open-source desktop download manager built with Electron & Node.js — featuring an adaptive 32-connection engine, DNS over HTTPS, queues & scheduler, video/stream downloading, and a Chrome/Edge MV3 extension.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](package.json)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](package.json)
[![Chrome MV3](https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge%20MV3-4285F4?logo=googlechrome&logoColor=white)](#chrome--edge-extension-setup)
[![Tests](https://img.shields.io/badge/Tests-156%20passing-3dd68c)](#development--testing)

<br />

<img src="docs/blog/img/1-main.png" alt="Rea Download Manager main interface with live 8-connection segment map" width="960" />

</div>

---

## Why Rea Download Manager is Cool

Most modern download managers are either closed-source, bloated with ads/telemetry, or stuck in 2005 UI design. **Rea DM** combines classic power-user download acceleration with modern engineering, strict security, and zero bloat:

- **Adaptive Work-Stealing Multi-Connection Engine (Up to 32 Connections)**
  When one connection finishes its byte range, it automatically splits and steals the second half of the largest active range — keeping every socket saturated right up to the final byte. Includes HTTP/2 multiplexing, bounded `Range` pre-splitting, progressive connection ramp-up, automatic HTTP `429`/`Retry-After` backoff, monotonic stall/straggler hedging, and coalesced `writev` writes directly to `<name>.rdmpart` (**no slow post-download file merge**).
- **Built-In DNS over HTTPS (DoH) with Happy Eyeballs & Edge Round-Robin**
  Ships with an RFC 8484 DNS-over-HTTPS resolver (Cloudflare, Google, Quad9, or custom DoH endpoint) featuring IPv4/IPv6 Happy Eyeballs racing, CDN edge IP round-robin across connections, and clear TLS certificate-mismatch diagnostics — preventing ISP DNS hijacking and captive-portal surprises without touching your OS network settings.
- **Crash-Safe Resume, WAF Fallback & Expired-Link Recovery**
  Downloads periodically `fsync` to disk and save atomic JSON checkpoints with rolling `.bak` backups — the list only claims bytes proven to be on disk. If a signed download link expires mid-transfer (`401`/`403`/`404`/`410`), update the URL in **Properties → Save & Resume** or trigger **Refresh in browser** directly through the paired extension. If a CDN/WAF blocks non-browser clients with HTTP `403`, Rea DM detects the protection and offers one-click **Download via Browser** through your paired extension.
- **Native Video, Playlist & Subtitle Fusion (YouTube, HLS `.m3u8`, DASH `.mpd`)**
  Integrates with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and `ffmpeg` (auto-detected on `PATH` or installed in one click from **Options → Video**). Supports full playlists, real HLS `#EXT-X-STREAM-INF` / DASH `<Representation>` quality selection, and automatic **Media + Subtitle Fusion** (downloads sniffed `.vtt`/`.srt` tracks and muxes them cleanly with `ffmpeg`).
- **Smart Queues, Gentle Mode, Auto-Extract & Lifetime Stats**
  Create unlimited queues with per-queue concurrency, priority levels (`High` / `Normal` / `Low`), manual queue reordering (`Move to top / up / down`), one-time or recurring weekday schedules, scheduled & temporary **Gentle Mode** speed throttling, **Session & Lifetime Download Stats** (bandwidth totals, peak/average speeds, and category breakdown), auto-extraction for archives, template save paths (`{site}`, `{date}`, `{ext}`), and post-queue power actions (**Exit**, **Sleep**, or **Shut down** with a 60-second cancel countdown).
- **Everyday Power-User Polish**
  - **Automatic Checksum Harvesting & Verification** — verifies `Repr-Digest`/`Digest`/`Content-MD5` server headers AND automatically harvests nearby `SHA-256`/`MD5` hashes from release pages when you click a download link in Chrome, showing an instant `✓` / `!` badge.
  - **Live Disk Free Space Check**, **Mirror Duplicate Detection**, and **Actionable Duplicate Warnings** (*Open existing*, *Resume existing*, *Reveal in list*) before you even click Start.
  - **Zero-Framework, Virtualized UI** — smooth with thousands of downloads, Dark / Light / System themes, Compact / Comfortable / Spacious density, live speed sparkline, resizable Details pane, interactive segment-map hover tooltips, `Ctrl+V` anywhere, and drag-and-drop links or `.txt` URL lists.
- **Security-First by Design**
  - Strict renderer CSP, `contextIsolation`, `sandbox: true`, and zero `innerHTML` for untrusted data.
  - Saved cookies and Basic Auth logins are encrypted at rest with OS-level encryption (`safeStorage` / Windows DPAPI) and automatically scrubbed after completion.
  - Local capture server binds strictly to `127.0.0.1`, validates `Host` against DNS rebinding, accepts only extension origins, shares a verified contract (`src/shared/bridge-contract.js`), and takes downloads only from **paired** browsers (you press **Allow** in the app or type its 6-digit code into the popup; only a hash of the token is stored).

---

## UI Tour

| Download File Info & Disk Check | Queues & Scheduler |
| :---: | :---: |
| <img src="docs/blog/img/5-fileinfo.png" alt="Download file info dialog" width="460" /> | <img src="docs/blog/img/3-scheduler.png" alt="Queues and scheduler dialog" width="460" /> |
| **Batch Link Picker ("Download all links")** | **Options & Preferences** |
| <img src="docs/blog/img/4-links.png" alt="Download all links picker dialog" width="460" /> | <img src="docs/blog/img/2-options.png" alt="Options dialog" width="460" /> |

---

## Chrome / Edge Extension Setup

Rea DM includes a lightweight **Manifest V3** browser extension in the [`extension/`](extension) folder that works in **Google Chrome**, **Microsoft Edge**, **Brave**, **Vivaldi**, and other Chromium-based browsers.

### Step-by-Step Installation

1. **Start Rea Download Manager** so its local capture server is listening on `127.0.0.1:47831`.
2. **Locate the `extension` folder:**
   - **Easiest way:** Open Rea DM → **Options** → **Browser capture** → click **Open extension folder**.
   - **From source:** It is the [`extension/`](extension) folder in the root of this repository.
3. **Open Chrome Extensions:**
   - In Chrome, navigate to `chrome://extensions` *(in Edge, go to `edge://extensions`)*.
4. **Enable Developer Mode:**
   - Toggle **Developer mode** ON in the top-right corner of the extensions page.
5. **Load the Extension:**
   - Click **Load unpacked** in the top-left corner and select the `extension` folder.
6. **Pin & Verify:**
   - Click the puzzle icon in your browser toolbar and pin **Rea Download Manager**.
   - Start Rea DM, click the Rea DM icon and press **Pair with the app**. Rea DM opens a *Pair a browser* window. Either:
     - press **Allow** there if it shows the same four-letter check word as the popup, or
     - type its 6-digit code into the popup.
     The popup then says **`Connected to Rea DM`**.
   - Paired browsers are listed (and can be removed) in **Options → Browser capture**, with when the extension was last heard from and a diagnostics line: whether the server is listening, the extension version the app ships, and how the last pairing ended.

#### If pairing does not work
- **The popup explains every failure.** For example: *Start Rea DM first* (the app is closed), *Wrong code* (with the tries left under the code box), *expired*, *refused in Rea DM* or *too many wrong codes*. After any of those, press **Pair with the app** again for a new code.
- **The request waits for you.** Clicking the app window closes the toolbar popup. The pairing request is kept, so open the popup again and the code box is still there. Pressing **Allow** in the app finishes the pairing even with the popup closed.
- **Five wrong codes, or two minutes, end a request.** The app window closes its dialog at the same moment and says why.
- **No popup opens when you click the icon?** Right-click the Rea DM icon and choose **Open Rea DM in a tab**: it is the same page.
- **Diagnostics:** popup → *Settings* → *Diagnostics* shows the state, both versions, the port, the last answer from the app and the last error. **Copy diagnostics** puts them on the clipboard for a bug report. The app's log (*Options → General → Show log file*) records each pairing request and how it ended.
- **Old extension copy:** if the app ships a newer extension than the one Chrome runs (for example, after installing a new `.deb`), the popup says so. Reload the extension on `chrome://extensions`.

> **Tip:** If you changed the app's port in **Options → Browser capture**, press **Find the app** in the popup (it checks ports 47831–47840), or type the port under **Settings**.

**Firefox (128+):** run `npm run build:extension` and load `dist/extension-firefox/manifest.json` from `about:debugging` → *This Firefox* → *Load Temporary Add-on*. Firefox asks for site access separately: allow it in `about:addons`.

### What the Extension Does
- **Smart Download Takeover (`onCreated` + `onDeterminingFilename` + MIME Fallback):** Intercepts matching file types — including dynamic/redirected URLs whose filename arrives via `Content-Disposition`, MIME-only responses, and `POST → 302/303 GET` redirects — handing them to Rea DM with cookies, referer, browser client hints, and any nearby `SHA-256`/`MD5` checksum harvested from the page. Optionally (Settings → "Pass site sign-ins", off by default with a per-site allowlist and one-click *Clear now*), also forwards `Bearer`/`Basic` login headers in memory only.
- **Snooze Capture, Per-Tab Pause & Incognito Privacy:** Pause capture for `15m`, `1h`, or just the current tab right from the popup; incognito downloads automatically hide `referer`/`pageUrl` and prompt before saving.
- **Auto-Gentle Mode During Calls & Video Playback:** Optionally detects active meeting tabs (Google Meet, Zoom, Teams, Discord, Slack) or audible video tabs and automatically throttles Rea DM until your call or video finishes.
- **Live SSE Sync & Rich Popup Controls:** Connects over localhost Server-Sent Events (`GET /events`, with long-poll fallback) to show live active downloads, ETA, checksum badges (`✓`/`!`), status filter pills (`All`/`Active`/`Failed`/`Done`), **Pause all / Resume all**, **Gentle Mode** throttle, **Quick-Add URL**, **Open Rea DM**, inline remove, and optional in-page completion toasts with *Open* / *Folder* actions.
- **Floating "Download video" Button (Shadow DOM & Playlist Aware):** Works on standard `<video>` players and inside open Shadow DOMs, supports configurable corner placement (`top-right` / `top-left` / `bottom-right`), per-site quick hide (`×`), playlist-aware labels, and quick quality/audio/variant menus.
- **Real HLS / DASH Variant Parser & Subtitle Fusion:** Parses `#EXT-X-STREAM-INF` and DASH `<Representation>` manifests for real resolutions/bitrates, sniffs `.vtt`/`.srt` subtitles, and lets you check subtitle tracks to download and auto-mux into the video with `ffmpeg`.
- **Upgraded Link Picker & Grab All Tabs:** *Pick links…* (`Alt+Shift+L`) includes an **Image Gallery** thumbnail grid with min-width filter and full-resolution (`srcset` / `data-src`) extraction, power filters (`-exclude`, `*wildcard*`, `/regex/`), Shift+click range selection, Invert selection, and direct **Add to queue / Start now** controls. *Grab all tabs…* collects media and downloadable links across highlighted or open window tabs.
- **Unified Site Profiles (Export / Import JSON):** Configure per-site queue, video quality, max connections, max concurrent files, extra capture extensions, and skip lists from either the popup or **Options → Browser capture**, and export/import them as JSON.
- **Zero-Friction Recovery:** Expired downloads (`401`/`403`/`404`/`410`) support guided *Get a fresh link* / batch page refresh; WAF-blocked downloads can be sent back to Chrome in one click via **Download via Browser** from Rea DM.
- **Right-Click Context Menus & Shortcuts:** *Download link*, *Download link… (choose where)*, *Download this video or audio*, *Download image*, *Download the video on this page*, *Pick links to download…*, plus customizable shortcuts (`Alt+Shift+V`, `Alt+Shift+L`, `Alt+Shift+D`, configurable via the Settings **Customize shortcuts…** button).

---

## Quick Start

### Run from Source

Requires **Node.js 22.12+** (Electron 45's minimum). Node 24 is recommended: it is what Electron 45 runs the app on, and `.nvmrc` pins it (`nvm use`).

```bash
git clone https://github.com/gungunfebrianza/RDM-rea-download-manager.git
cd RDM-rea-download-manager
npm install   # also downloads the Electron binary (scripts/postinstall.js)
npm start
```

### Linux setup

`npm install` prints any of these steps that your machine still needs.

- **Chromium sandbox (Ubuntu 23.10+ and others that restrict user namespaces).** Electron refuses to start until its sandbox helper is owned by root with the setuid bit. Do this once after each `npm install`:
  ```bash
  sudo chown root:root node_modules/electron/dist/chrome-sandbox
  sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
  ```
  The `.deb` package does this for you at install time.
- **Clipboard monitor.** On Linux the clipboard is read by a helper program, so a hung clipboard can never freeze the app. Install `xclip` (X11) or `wl-clipboard` (Wayland): `sudo apt install xclip wl-clipboard`. Without one the monitor stays off, and the app tells you so.

### Build a Linux `.deb`

```bash
npm run dist:linux
```

Outputs `dist/Rea-Download-Manager-<version>-<arch>.deb`. Install it with `sudo apt install ./dist/Rea-Download-Manager-*.deb`; it sets up the sandbox helper and an AppArmor profile, and recommends `xclip` or `wl-clipboard`.

### Build Windows Installer & Portable `.exe`

```bash
npm run dist
```

Outputs to `dist/`:
- `Rea-Download-Manager-Setup-<version>.exe` — per-user NSIS installer
- `Rea-Download-Manager-Portable-<version>.exe` — standalone portable executable (stores data in `Rea DM Data/` beside the `.exe`)

> **Portable / Custom Data Folder:** Set `REA_DM_DATA=<folder>` to store settings, download history, and video tools in any custom directory.

> **Log file:** Warnings and errors (a stalled main process, with whether the app was busy or starved by an overloaded machine or a low priority; each pairing request and how it ended; a missing clipboard helper, a crashed window) are written to `logs/main.log` in the data folder. Open it from **Options → General → Show log file** or the tray menu. It is capped at 1 MB plus one older copy.

---

## Keyboard Shortcuts & Search Power Tips

| Shortcut / Token | Action |
| --- | --- |
| `Ctrl+N` | Add a new URL |
| `Ctrl+V` | Paste URL(s) anywhere in the main window to add immediately |
| `Ctrl+I` | Import a `.txt` / `.lst` / `.csv` URL list |
| `Ctrl+F` | Focus search bar |
| `Ctrl+A` | Select all visible downloads |
| `Delete` | Delete selected downloads (optionally removing completed files from disk) |
| `Enter` / Double-click | Open completed file or start paused download |
| `ext:zip` / `site:github.com` / `status:error` | Filter downloads using structured search tokens |
| Drag & Drop | Drop browser links or `.txt` URL lists directly onto the window |

---

## Development & Testing

```bash
npm test          # runs the engine, extension bridge, queue, limiter, DoH, media, leak, speed, perf, stress & safety tests
npm run test:dom  # real-Chromium DOM verification for extension popup, Shadow DOM video button, checksum harvest & picker
npm run check     # code rules: no silently swallowed errors, test servers on port 0, no unawaited return in try
npm run e2e       # the real app + Chrome with the extension (Linux without a desktop: xvfb-run -a npm run e2e)
                  # covers wrong codes, a popup closed mid-pairing, Allow in the app, removing the pairing,
                  # the app closing and the toolbar popup. With your own Rea DM on port 47831 it skips only
                  # the "find the app on another port" part.
npm run dist:dir  # build unpacked Windows app into dist/win-unpacked
npm run dist:linux:dir  # build unpacked Linux app into dist/linux-*-unpacked
npm run build:extension # verify bridge contract, redraw extension icons, and build dist/extension-firefox
```

### Project Layout

```text
src/core/        Segmented download engine, HTTP/DoH resolver, token-bucket limiter,
                 crash-safe persistence, yt-dlp/ffmpeg media & subtitle muxer, queues & rules
src/shared/      Single source-of-truth Desktop <-> Extension bridge contract & site profiles
src/main/        Electron main process: window, tray, IPC, loopback capture & SSE server,
                 clipboard monitor, DPAPI vault, power actions
src/renderer/    Zero-framework UI (plain HTML/CSS/JS, strict CSP, virtualized table)
extension/       Chrome, Edge & Firefox Manifest V3 extension
test/            Automated node:test suites against local HTTP/DNS test servers
scripts/         Extension builder, code checker, real-DOM & E2E verification harnesses
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the testing rules CI enforces.

---

## License

MIT License (see [`package.json`](package.json)).
