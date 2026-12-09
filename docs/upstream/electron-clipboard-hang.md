# Draft: Electron issue, clipboard read blocks the main process on Linux X11

Status: **not filed.** The hang is intermittent: on 2026-12-09 a repro run
returned in 4 ms (`clipboard.has` 5 ms). File this only once a run reproduces it,
and attach that run's output. Without a reliable repro, maintainers cannot act on it.

---

**Title:** `clipboard.readText()` can block the main process indefinitely on Linux X11 (ARM64, NVIDIA)

**Electron version:** 45.2.1
**OS:** Ubuntu 24.04.4 LTS, aarch64, kernel 6.17 (NVIDIA), GNOME on Xorg
**GPU / driver:** NVIDIA GB10, 580.159.03

### What happened

A clipboard read from the main process (`clipboard.readText()`, called about once a
second by a clipboard monitor, and once when a dialog opens) sometimes never
returned. The main process froze: no window updates, no tray, no IPC, until the
app was killed. It happened within a second of launch, more than once.

### Expected

A read times out (Chromium's X11 clipboard has a selection-conversion timeout)
and returns empty instead of blocking the main process.

### Repro (intermittent)

```js
// main.js
const { app, clipboard } = require('electron');
app.whenReady().then(async () => {
  const t = Date.now();
  const text = await Promise.resolve(clipboard.readText());
  console.log('returned after', Date.now() - t, 'ms', text.length);
  app.exit(0);
});
```

```bash
timeout 15 npx electron .   # exit code 124 = it hung
```

Suspected trigger: the clipboard owner not answering the selection request.
Unconfirmed.

### Workaround in use

On Linux, read the clipboard through `xclip -o -selection clipboard` /
`wl-paste` in a child process with a 1.5 s timeout, so a hang costs one
killed helper instead of a frozen app. See `src/main/clipboard-text.js` in
this repo.
