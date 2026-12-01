# Rea Download Manager

A desktop download manager (Electron + Node.js) with multi-connection downloads,
resume, queues with a scheduler, categories, batch downloads, clipboard
monitoring, and a Chrome/Edge extension that hands browser downloads to the app.

## Run

```bash
npm install
npm start          # launch the app
npm test           # engine, queue, limiter, media and capture-server tests
npm run dist       # Windows installer + portable .exe in dist/
```

`npm run dist` writes `dist/Rea-Download-Manager-Setup-<version>.exe` (installer,
per-user, choose folder) and `dist/Rea-Download-Manager-Portable-<version>.exe`
(no install; keeps its data in a `Rea DM Data` folder next to the .exe). The
builds are not code-signed, so Windows SmartScreen asks for confirmation on first run.

Set `REA_DM_DATA=<folder>` to keep settings and the download list in a custom
folder (portable mode). Otherwise they live in Electron's `userData` folder.

## Features

| Area | What it does |
| --- | --- |
| Engine | Up to 32 connections per file. When a connection finishes its range it takes over the second half of the largest range still in progress, so every connection stays busy to the end. Writes go straight to the right offset in `<name>.rdmpart`; the file is renamed when complete. |
| Resume | Ranges are saved to `downloads.json`; stopped or interrupted downloads continue where they left off, also after a restart. Servers without range support fall back to a single connection. |
| Reliability | Redirects, `Content-Disposition` names (incl. `filename*=`), retries with backoff per connection, no retry on 4xx, size check before rename, unique names (`file (1).zip`). |
| Queues | Any number of queues, N files at a time, retry failed files once per run, start/stop times, weekdays or a one-time date, then do nothing / exit / sleep / shut down (with a 60 s cancel countdown). |
| Speed | Global speed limiter with quick presets, per-file limits, buffered writes, fair queued limiting and adaptive range splitting. |
| Organizing | Categories by extension and optional site patterns, each with its own folder. Sidebar filters, search, sortable columns. |
| Adding | Add one or many URLs (with optional login), “Download file info” dialog with size/resume check, wildcard batch (`img*.jpg`, 1–100, zero padding, or letters), passive clipboard detection, import/export text lists. |
| Details | Per-connection map of the file and a table of each connection's start, progress and state. |
| Scale & UX | Virtualized history, indexed queues/search, batched actions with Undo, failed-download recovery, keyboard navigation, accessible dialogs, responsive layouts, light/dark/system themes and density choices. |
| Video | YouTube and other video sites, HLS (`.m3u8`) and DASH (`.mpd`) streams through [yt-dlp](https://github.com/yt-dlp/yt-dlp), with ffmpeg joining video and audio. Quality picker, queueing, stop/resume. yt-dlp and ffmpeg are found on PATH or installed from Options → Video. DRM-protected services are not supported. |
| Browser | MV3 extension: "Download video" button on videos, a list of detected streams in the toolbar popup, takes over downloads of chosen file types, “Download with Rea DM” on links and media, “Download all links” picker with per-site cookies. |

## Browser extension

1. Start the app.
2. Open `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**.
3. **Load unpacked** → select the `extension` folder (Options → Browser capture → *Open extension folder*).

The app listens on `127.0.0.1:47831` only. It accepts requests from extension
origins (`chrome-extension://`, `moz-extension://`) and rejects requests from web
pages, which always carry an `http(s)` `Origin`.

## Layout

```
src/core/      download engine, http helpers, limiter, categories/batch rules, manager (list, queues, scheduler)
src/main/      Electron main process: window, tray, IPC, capture server, clipboard monitor, power actions
src/renderer/  UI (plain HTML/CSS/JS, strict CSP, no innerHTML for remote data)
extension/     Chrome/Edge MV3 extension
test/          node:test suites against a local HTTP server
```
