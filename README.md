<div align="center">

# Rea Download Manager

**A fast, modern, zero-dependency open-source desktop download manager built with Electron & Node.js — featuring an adaptive 32-connection HTTP/2 & HTTP/3 engine, HTTP/SOCKS5 proxies, DNS over HTTPS, Metalink & multi-mirror failover, queues & scheduler, rich video/stream downloading, Command Palette (`Ctrl+K`), and a Chrome/Edge/Firefox MV3 extension.**

[![Version](https://img.shields.io/badge/Version-0.5.0-2f80ed)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](package.json)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](package.json)
[![Extension](https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge%20%2F%20Firefox%20MV3-4285F4?logo=googlechrome&logoColor=white)](#chrome--edge-extension-setup)
[![Tests](https://img.shields.io/badge/Tests-187%20passing-3dd68c)](#development--testing)

<br />

<img src="docs/blog/img/1-main.png" alt="Rea Download Manager main interface with live 8-connection segment map" width="960" />

</div>

---

## Why Rea Download Manager is Cool

Most modern download managers are either closed-source, bloated with ads/telemetry, or stuck in 2005 UI design. **Rea DM** combines classic power-user download acceleration with modern engineering, strict security, and **zero runtime npm dependencies**:

- **High-Throughput Adaptive Multi-Connection Engine (Up to 32 Connections)**
  - **HTTP/2 Connection Pooling & Large Windows:** 4 MB stream / 16 MB session flow-control windows, up to 8 parallel H2 sessions per origin, plus optional **Chromium Network Stack** (`electron.net`) for **HTTP/3 (QUIC)** and native browser TLS fingerprints.
  - **ETA-Weighted Work Stealing & AIMD Ramp-Up:** Splits ranges by remaining ETA, ramps concurrency via throughput-gradient AIMD, reuses HTTP/1.1 keep-alive sockets across bounded segments, reuses File Info probes (saving a full RTT), and hedges slow tail stragglers automatically.
  - **Zero-Merge Fast Disk I/O:** Uses Windows NTFS sparse preallocation (`fsutil`), ping-pong double-buffered slab `writev` directly to `<name>.rdmpart`, off-main-thread Worker checksum hashing, and lightweight `active.json` checkpoints (**no slow post-download merge** and no UI stutter).
- **Built-In Proxies & DNS over HTTPS (DoH)**
  - **Pure Node.js HTTP / HTTPS `CONNECT` & SOCKS5 Proxies:** Supports authentication, remote DNS resolution (`ATYP=0x03`), system env proxies (`HTTP_PROXY`/`HTTPS_PROXY`), `NO_PROXY` bypass lists, and per-site proxy overrides.
  - **Persistent HTTP/2 DoH with RFC 8305 Happy Eyeballs & Edge Round-Robin:** Supports Cloudflare, Google, Quad9, custom RFC 8484 DoH endpoints, or cached System DNS with stale-while-revalidate, IPv4/IPv6 interleaving, CDN edge IP rotation, and actionable TLS diagnostics.
- **Crash-Safe Resume, Multi-Mirror Failover, WAF Fallback & Expired-Link Recovery**
  - **RFC 5854 Metalink (`.meta4`/`.metalink`) & Multi-Mirror Failover:** Automatically fails over to backup mirrors mid-download when a host stalls or returns errors.
  - **Crash-Safe Checkpoints:** Periodic `fsync`/`fdatasync`, mid-transfer free-space guard, and atomic JSON writes with rolling `.bak` backups — the list only claims bytes proven to be on disk.
  - **Expired-Link & WAF Recovery:** Update expired URLs (`401`/`403`/`404`/`410`) in **Properties → Save & Resume**, trigger **Refresh in browser**, or hand WAF-blocked `403` files back to Chrome in one click via **Download via Browser**.
- **Power-User Download, Import, Archive & Automation Suite**
  - **Multi-Format Importers:** Import **cURL** commands, **HAR** browser captures, **IDM `.ef2`** lists, **Metalink `.meta4`**, plain URL lists (`.txt`/`.lst`/`.csv`), and **GNU/BSD checksum sidecars** (`SHA256SUMS`, `MD5SUMS`, etc.) — via `Ctrl+I` or drag-and-drop.
  - **Multi-Range Batch Expansion & Smart Routing Rules:** Expand `[01-10:2]`, `[a-z]`, and `{en,de}` batch patterns; auto-route downloads by site, extension, MIME, regex, or file size into categories, folders (`{site}`, `{date}`, `{ext}`), queues, and **Tags**.
  - **Full Archive Extraction & Post-Download Hooks:** Safe traversal-checked auto-extraction for `.zip`, `.tar*`, `.7z`, `.rar`, and `.zst` (via `tar` / `7z` / `unrar`, with optional password & delete-after-extract), plus optional **Antivirus CLI scan** (Windows Defender / ClamAV), **Completion Webhooks** (`HTTP POST`), and **Post-Download Shell Commands** (`{file}`, `{dir}`, `{category}`, `{sha256}`).
  - **Queues, Bandwidth Profiles, Duplicate Policy & Backups:** Unlimited queues with per-queue concurrency and **per-queue speed caps**, one-click **Bandwidth Profiles** (*Unlimited*, *Work / Calls*, *Gaming*, *Night*), **Gentle Mode** temporary throttling, configurable **Duplicate Policy** (*Ask*, *Rename*, *Skip*, *Resume*), **CSV/JSON History Export**, **Settings & Queue Backup/Restore**, **Session & Lifetime Stats**, and post-queue power actions (**Exit**, **Sleep**, **Shut down**).
- **Rich Video, Playlist & Subtitle Downloader (YouTube, HLS `.m3u8`, DASH `.mpd`)**
  - Integrates with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and `ffmpeg` (auto-detected on `PATH` or installed in one click from **Options → Video**).
  - Live thumbnail & channel preview, full playlist picker, real HLS `#EXT-X-STREAM-INF` / `#EXT-X-MEDIA` & DASH `<Representation>` parsing, **Media + Subtitle Fusion**, plus collapsible **Advanced Media Options** (audio transcode to MP3/FLAC/Opus/M4A, codec preference H.264/VP9/AV1, embed subtitles/metadata/thumbnail/chapters, **SponsorBlock**, **Clip ranges**, and **Live from start**).
- **Fast, Accessible, Zero-Framework UI**
  - **Command Palette (`Ctrl+K` / `Cmd+K`):** Instant fuzzy jump to any action, bandwidth profile, queue, category, theme, setting tab, or download.
  - **Tabbed Details Inspector:** **Overview** (inline editable `#tags`, mirrors, AV badge, checksum verifier), **Connections** (interactive segment map with legend + speed sparkline with dashed limit cap), and **Headers & Log** (`HTTP/2`/`HTTP/3` badge, redirect chain, server response headers, and per-download retry timeline).
  - **Power Search & Bulk Bar:** Supports `"quoted phrases"`, `-negation` (`-status:completed`, `-ext:tmp`), `tag:`, `added:today`/`week`/`month`, live filter suggestions, GPU-composited progress bars, virtualized table rendering, Dark/Light/System themes, and full keyboard/ARIA accessibility.
- **Security-First by Design**
  - Strict renderer CSP, `contextIsolation`, `sandbox: true`, and zero `innerHTML` for untrusted data.
  - Saved cookies and Basic Auth logins are encrypted at rest with OS-level encryption (`safeStorage` / Windows DPAPI) and automatically scrubbed after completion.
  - Local capture server binds strictly to `127.0.0.1`, validates `Host` against DNS rebinding, accepts only extension origins, shares a verified contract (`src/shared/bridge-contract.js`), and takes downloads only from **paired** browsers (hashed tokens only).

---

## UI Tour

| Download File Info & Disk Check | Queues & Scheduler |
| :---: | :---: |
| <img src="docs/blog/img/5-fileinfo.png" alt="Download file info dialog" width="460" /> | <img src="docs/blog/img/3-scheduler.png" alt="Queues and scheduler dialog" width="460" /> |
| **Batch Link Picker ("Download all links")** | **Options & Preferences** |
| <img src="docs/blog/img/4-links.png" alt="Download all links picker dialog" width="460" /> | <img src="docs/blog/img/2-options.png" alt="Options dialog" width="460" /> |

---

## Chrome / Edge Extension Setup

Rea DM includes a lightweight **Manifest V3** browser extension in the [`extension/`](extension) folder that works in **Google Chrome**, **Microsoft Edge**, **Brave**, **Vivaldi**, and other Chromium-based browsers (plus **Firefox 128+**).

### Step-by-Step Installation (and Updating)

1. **Start Rea Download Manager** so its local capture server is listening on `127.0.0.1:47831`.
2. **Locate the `extension` folder:**
   - **Easiest way:** Open Rea DM → **Options** → **Browser capture** → click **Open extension folder**.
   - **From source:** It is the [`extension/`](extension) folder in the root of this repository.
3. **Open Extensions in your browser:**
   - Chrome: `chrome://extensions` · Edge: `edge://extensions` · Brave: `brave://extensions`.
4. **Enable Developer Mode** (top-right toggle).
5. **Load or Update the Extension:**
   - **First time:** Click **Load unpacked** and select the `extension` folder.
   - **Updating from an older version (e.g. `0.4.0` → `0.5.0`):** If loaded from the same folder, click the **Reload (↻)** button on **Rea Download Manager — Capture**. If you installed a new portable/installed build in a different folder, remove the old copy and **Load unpacked** from the new build's `extension` folder (**Options → Browser capture → Open extension folder**). Your pairing token persists across reloads!
6. **Optional — Silent App Launch (Native Messaging):**
   - In Rea DM → **Options → Browser capture**, click **Install Native Messaging Host**. When installed, clicking a download while Rea DM is closed launches the app silently without a browser `rea-dm://` protocol prompt.
7. **Pin & Pair:**
   - Pin **Rea Download Manager**, click its toolbar icon, and press **Pair with the app**. Press **Allow** in Rea DM (matching the 4-letter check word) or enter the 6-digit code in the popup.

#### If pairing does not work
- **The popup explains every failure** (*Start Rea DM first*, *Wrong code* with remaining tries, *expired*, *refused in Rea DM*, *too many wrong codes*).
- **The request waits for you:** Clicking the app window closes the popup, but the pairing request stays open; pressing **Allow** in the app finishes pairing even with the popup closed.
- **No popup opens?** Right-click the Rea DM icon and choose **Open Rea DM in a tab**.
- **Diagnostics:** Popup → *Settings* → *Diagnostics* shows versions, port, last response, and **Copy diagnostics**.
- **Outdated extension notice:** If Rea DM ships a newer extension version than your browser is running, both the popup and **Options → Browser capture** notify you to reload it.

> **Tip:** If you changed the app's port in **Options → Browser capture**, press **Find the app** in the popup (checks ports 47831–47840), or type the port under **Settings**.

**Firefox (128+):** run `npm run build:extension` and load `dist/extension-firefox/manifest.json` from `about:debugging` → *This Firefox* → *Load Temporary Add-on*. Allow site access in `about:addons`.

### What the Extension Does
- **Smart Download Takeover (`onCreated` + `onDeterminingFilename` + MIME Fallback):** Intercepts matching file types — including `Content-Disposition` redirects, MIME-only responses, and `POST → 302/303 GET` redirects — preserving `Shift`-skip, tab context, per-profile/Incognito/Firefox Container `cookieStoreId` cookies, referer, browser client hints, and nearby `SHA-256`/`SHA-512`/`MD5` checksums harvested from the page.
- **Silent Native Messaging Launch & Offline Gating:** Launches Rea DM silently when a Native Messaging host is installed (falling back to `rea-dm://open`), using cached capture rules so ignored file types never wake the app unnecessarily.
- **Snooze Capture, Per-Tab Pause & Incognito Privacy:** Pause capture for `15m`, `1h`, or just the current tab; incognito downloads hide `referer`/`pageUrl` and prompt before saving.
- **Auto-Gentle Mode During Calls & Video Playback:** Optionally detects active meeting tabs (Google Meet, Zoom, Teams, Discord, Slack) or audible video tabs and throttles Rea DM until they finish.
- **Live SSE Sync & Smooth Diffed Popup:** Connects over localhost Server-Sent Events (`GET /events`, with exponential backoff & long-poll fallback) to update active download rows in place with ETA, checksum badges (`✓`/`!`), status filter pills, **Pause all / Resume all**, **Gentle Mode**, **Quick-Add URL**, **Open Rea DM**, and optional in-page completion toasts.
- **Floating "Download video" Button (Shadow DOM & Playlist Aware):** Works on standard `<video>` players and inside open Shadow DOMs with cached scanning, configurable corner placement, per-site quick hide (`×`), playlist-aware labels, and quick quality/audio/variant menus.
- **Upgraded HLS / DASH Parser & Subtitle Fusion:** Parses `#EXT-X-STREAM-INF`, `#EXT-X-MEDIA` audio/subtitle renditions, `CODECS`/`FRAME-RATE`, DASH `<AdaptationSet>` inheritance, and DRM warnings; sniffs `.vtt`/`.srt` subtitles for automatic `ffmpeg` muxing.
- **Upgraded Link Picker & Grab All Tabs:** *Pick links…* (`Alt+Shift+L`) includes an **Image Gallery** thumbnail grid with min-width filter, Shadow DOM & sniffed stream inclusion, debounced power filters (`-exclude`, `*wildcard*`, `/regex/`), Shift+click range selection, **Copy URLs**, and direct **Add to queue / Start now** controls.
- **Unified Site Profiles (Export / Import JSON):** Configure per-site queue, category, video quality, max connections, max concurrent files, extra capture extensions, and skip lists, with JSON export/import.
- **Zero-Friction Recovery & Shortcuts:** Guided *Get a fresh link* / batch refresh for expired downloads, one-click **Download via Browser** for WAF-blocked files, right-click context menus, and customizable shortcuts (`Alt+Shift+V`, `Alt+Shift+L`, `Alt+Shift+D`).

---

## Quick Start

### Run from Source

Requires **Node.js 22.12+** (Node 24 recommended; `.nvmrc` pins it).

```bash
git clone https://github.com/gungunfebrianza/RDM-rea-download-manager.git
cd RDM-rea-download-manager
npm install   # also downloads the Electron binary (scripts/postinstall.js)
npm start
```

### Linux setup

`npm install` prints any of these steps that your machine still needs.

- **Chromium sandbox (Ubuntu 23.10+ and others that restrict user namespaces):**
  ```bash
  sudo chown root:root node_modules/electron/dist/chrome-sandbox
  sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
  ```
  The `.deb` package does this automatically at install time.
- **Clipboard monitor:** Install `xclip` (X11) or `wl-clipboard` (Wayland): `sudo apt install xclip wl-clipboard`.

### Build a Linux `.deb`

```bash
npm run dist:linux
```

Outputs `dist/Rea-Download-Manager-<version>-<arch>.deb`. Install with `sudo apt install ./dist/Rea-Download-Manager-*.deb`.

### Build Windows Installer & Portable `.exe`

```bash
npm run dist
```

Outputs to `dist/`:
- `Rea-Download-Manager-Setup-<version>.exe` — per-user NSIS installer
- `Rea-Download-Manager-Portable-<version>.exe` — standalone portable executable (stores data in `Rea DM Data/` beside the `.exe`)

> **Portable / Custom Data Folder:** Set `REA_DM_DATA=<folder>` to store settings, download history, and video tools in any custom directory.

> **Log file:** Warnings and errors are written to `logs/main.log` in the data folder (capped at 1 MB + 1 backup). Open it via **Options → General → Show log file** or the tray menu.

---

## Keyboard Shortcuts & Search Power Tips

| Shortcut / Token | Action |
| --- | --- |
| `Ctrl/Cmd + K` | **Command Palette** — fuzzy search actions, bandwidth profiles, settings, queues, themes & downloads |
| `Ctrl/Cmd + N` | Add a new URL (single or multi-line) |
| `Ctrl/Cmd + V` | Paste URL(s) anywhere in the main window to add immediately |
| `Ctrl/Cmd + I` | Import URLs, **cURL**, **HAR**, **Metalink (`.meta4`)**, or **IDM `.ef2`** files |
| `Ctrl/Cmd + F` | Focus search bar with live filter suggestions |
| `Ctrl/Cmd + A` | Select all visible downloads |
| `Ctrl/Cmd + B` / `Ctrl/Cmd + D` | Toggle sidebar / Toggle tabbed details inspector |
| `Ctrl/Cmd + L` | Toggle global speed limiter |
| `Ctrl/Cmd + Shift + S` | Open Session & Lifetime Download Statistics |
| `Ctrl/Cmd + Shift + C` | Copy selected download URL(s) |
| `Alt + Enter` / `F2` | Open Properties / Quick-rename selected download |
| `Delete` | Delete selected downloads (with Undo toast when files stay on disk) |
| `Enter` / Double-click | Open completed file, or Start/Pause all selected downloads |
| `ext:` · `site:` · `tag:` · `status:` · `size:>100mb` · `added:today` | Structured search filters |
| `"exact phrase"` · `-status:completed` · `-ext:tmp` | Quoted phrase & negation filters |
| Drag & Drop | Drop browser links, `.txt`, `.har`, `.meta4`, or `.ef2` files; drag rows to reorder queues or assign categories |

---

## Development & Testing

```bash
npm test                # runs 187 automated tests (engine, HTTP/2, DoH, proxy, Metalink, importers, bridge, queues, UI/a11y, stress & safety)
npm run test:dom        # real-Chromium DOM verification for extension popup, Shadow DOM video button, checksum harvest & picker
npm run check           # code rules: no silently swallowed errors, test servers on port 0, no unawaited return in try
npm run e2e             # real app + Chrome with extension (Linux headless: xvfb-run -a npm run e2e)
npm run dist            # build Windows NSIS installer & Portable .exe into dist/
npm run dist:dir        # build unpacked Windows app into dist/win-unpacked
npm run dist:linux      # build Linux .deb package into dist/
npm run build:extension # verify bridge contract, redraw extension icons, and build dist/extension-firefox
```

### Project Layout

```text
src/core/        Segmented HTTP/2 & HTTP/3 download engine, DoH resolver, HTTP/SOCKS5 proxy,
                 Metalink & multi-mirror failover, cURL/HAR/EF2/checksum importers, worker hashing,
                 token-bucket limiter, crash-safe persistence, yt-dlp/ffmpeg muxer, queues & rules
src/shared/      Single source-of-truth Desktop <-> Extension bridge contract & site profiles
src/main/        Electron main process: window, tray, IPC, loopback capture & SSE server,
                 Native Messaging host installer, clipboard monitor, DPAPI vault, power actions
src/renderer/    Zero-framework UI (plain HTML/CSS/JS, strict CSP, Command Palette, tabbed inspector)
extension/       Chrome, Edge & Firefox Manifest V3 extension
test/            187 automated node:test suites against local HTTP/SOCKS5/DNS test servers
scripts/         Extension builder, code checker, real-DOM & E2E verification harnesses
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the testing rules CI enforces.

---

## License

MIT License (see [`package.json`](package.json)).
