<div align="center">

# Rea Download Manager

**A fast, modern, open-source desktop download manager built with Electron & Node.js — featuring an adaptive 32-connection engine, DNS over HTTPS, queues & scheduler, video/stream downloading, and a Chrome/Edge MV3 extension.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](package.json)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](package.json)
[![Chrome MV3](https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge%20MV3-4285F4?logo=googlechrome&logoColor=white)](#chrome--edge-extension-setup)
[![Tests](https://img.shields.io/badge/Tests-82%20passing-3dd68c)](#development--testing)

<br />

<img src="docs/blog/img/1-main.png" alt="Rea Download Manager main interface with live 8-connection segment map" width="960" />

</div>

---

## Why Rea Download Manager is Cool

Most modern download managers are either closed-source, bloated with ads/telemetry, or stuck in 2005 UI design. **Rea DM** combines classic power-user download acceleration with modern engineering, strict security, and zero bloat:

- **Adaptive Work-Stealing Multi-Connection Engine (Up to 32 Connections)**
  When one connection finishes its byte range, it automatically splits and steals the second half of the largest active range — keeping every socket saturated right up to the final byte. Data is coalesced in memory buffers and written directly to its exact offset in `<name>.rdmpart` via `writev`, so there is **no slow post-download file merge** when the transfer finishes.
- **Built-In DNS over HTTPS (DoH)**
  Ships with an RFC 8484 DNS-over-HTTPS resolver (Cloudflare, Google, Quad9, or custom DoH endpoint) plus clear TLS certificate-mismatch diagnostics — preventing ISP DNS hijacking and captive-portal surprises without touching your OS network settings.
- **Crash-Safe Resume & Expired-Link Recovery**
  Downloads periodically `fsync` to disk and save atomic JSON checkpoints with rolling `.bak` backups — the list only claims bytes proven to be on disk. If a signed download link expires mid-transfer (`401`/`403`/`404`/`410`), update the URL in **Properties → Save & Resume** and pick up right where you left off.
- **Native Video & Stream Support (YouTube, HLS `.m3u8`, DASH `.mpd`)**
  Integrates with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and `ffmpeg` (auto-detected on `PATH` or installed in one click from **Options → Video**). Pick your preferred resolution or audio-only track, remember your favorite quality automatically, and queue/pause/resume video jobs just like normal files.
- **Smart Queues, Priority & Power Scheduler**
  Create unlimited queues with per-queue concurrency, priority levels (`High` / `Normal` / `Low`), manual queue reordering (`Move to top / up / down`), one-time or recurring weekday schedules, and post-queue power actions (**Exit**, **Sleep**, or **Shut down** with a 60-second cancel countdown).
- **Everyday Power-User Polish**
  - **Built-in Checksum Verifier** (streamed `SHA-256`, `MD5`, `SHA-1` with paste-to-verify Match/Mismatch badge).
  - **Live Disk Free Space Check** and **Actionable Duplicate Warnings** (*Open existing*, *Resume existing*, *Reveal in list*) before you even click Start.
  - **Zero-Framework, Virtualized UI** — smooth with thousands of downloads, Dark / Light / System themes, Compact / Comfortable / Spacious density, resizable Details pane, interactive segment-map hover tooltips, `Ctrl+V` anywhere, and drag-and-drop links or `.txt` URL lists.
- **Security-First by Design**
  - Strict renderer CSP, `contextIsolation`, `sandbox: true`, and zero `innerHTML` for untrusted data.
  - Saved cookies and Basic Auth logins are encrypted at rest with OS-level encryption (`safeStorage` / Windows DPAPI) and automatically scrubbed after completion.
  - Local capture server binds strictly to `127.0.0.1`, validates `Host` against DNS rebinding, accepts only extension origins, and takes downloads only from **paired** browsers (you press **Allow** in the app or type its 6-digit code into the popup; only a hash of the token is stored).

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
- **Automatic Download Takeover:** Intercepts matching file types (configurable extensions, minimum size, and skip list) and hands them to Rea DM with your browser cookies and referer. Optionally (popup → Settings → "Pass site sign-ins", off by default) also the site's login header (`Bearer`/`Basic`), kept in memory only and never sent on to another site after a redirect.
- **A notice in the page for every hand-off:** *Sent to Rea DM · Undo* (Undo gives the download back to the browser), *Already downloaded · Open / Download again / Use browser*, or why a file stayed in the browser (made by the page itself, came from a form, under the minimum size).
- **Modifier clicks:** `Alt`+click a link keeps that download in the browser; `Shift`+click asks where Rea DM should save it. *Ask where to save each one* in the popup does that for every download.
- **Progress back in the browser:** the toolbar icon shows the connection state, the number of active downloads and a progress ring; the popup's **Downloads** tab lists them with pause, resume, open, show in folder and *go to the page it came from*.
- **Starts the app for you:** when Rea DM is closed, the extension opens it through its `rea-dm://` link and retries (turn off in the popup's Settings).
- **Fresh links for expired downloads:** a download that failed with 401/403/404/410 shows *Get a fresh link* in the popup: the extension reopens its page, and the next download you start there resumes the same file in Rea DM.
- **Pick links:** *Pick links on this page…* (popup, right-click or `Alt+Shift+L`) opens an in-page list with type filters, a search box and select all/none; over 1,000 links it asks once more. At most 10,000 links.
- **Site rules:** from the popup, choose per site whether sends start right away or go to a queue, and which video quality to preselect.
- **Keyboard shortcuts:** `Alt+Shift+V` sends the video on the page, `Alt+Shift+L` picks links, `Alt+Shift+D` opens the popup (change them at `chrome://extensions/shortcuts`).
- **Version check:** the popup says whether the app or the extension needs updating when they no longer match, and when the app ships a newer copy of the extension than the one loaded.
- **One connection state:** the extension's background worker owns the connection state (offline, unpaired, pairing, ready, needs an update). The popup only draws it, and changes as they happen: an open popup sees the app close, or the pairing removed in the app, without being reopened. Errors between the app and the extension carry codes (`src/main/errors.js`, mirrored in `extension/background.js`; a test keeps the two lists equal).
- **Floating "Download video" Button:** Appears cleanly inside an isolated Shadow DOM when hovering over playing videos (works in fullscreen too).
- **Stream Sniffer Popup:** Detects HLS (`.m3u8`), DASH (`.mpd`), and direct media streams playing on the active tab and lists them with one-click download buttons.
- **One-Click "Skip capture on this site":** Toggle site exclusions right from the toolbar popup (with Undo), and see or remove skipped sites under *Settings*.
- **Right-Click Context Menus:** *Download link*, *Download link… (choose where)*, *Download this video or audio*, *Download image*, *Download the video on this page*, and *Pick links to download…* (full page or highlighted selection, with per-host cookies).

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
npm run check     # code rules: no silently swallowed errors, test servers on port 0, no unawaited return in try
npm run e2e       # the real app + Chrome with the extension (Linux without a desktop: xvfb-run -a npm run e2e)
                  # covers wrong codes, a popup closed mid-pairing, Allow in the app, removing the pairing,
                  # the app closing and the toolbar popup. With your own Rea DM on port 47831 it skips only
                  # the "find the app on another port" part.
npm run dist:dir  # build unpacked Windows app into dist/win-unpacked
npm run dist:linux:dir  # build unpacked Linux app into dist/linux-*-unpacked
npm run build:extension # redraw extension icons and build dist/extension-firefox
```

### Project Layout

```text
src/core/        Segmented download engine, HTTP/DoH resolver, token-bucket limiter,
                 crash-safe persistence, yt-dlp/ffmpeg media runner, queues & rules
src/main/        Electron main process: window, tray, IPC, loopback capture server,
                 clipboard monitor, DPAPI vault, power actions
src/renderer/    Zero-framework UI (plain HTML/CSS/JS, strict CSP, virtualized table)
extension/       Chrome, Edge & Firefox Manifest V3 extension
test/            Automated node:test suites against local HTTP/DNS test servers
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the testing rules CI enforces.

---

## License

MIT License (see [`package.json`](package.json)).
