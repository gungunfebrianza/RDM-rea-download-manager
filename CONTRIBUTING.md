# Contributing

## Setup

- Node **24** (`nvm use` reads `.nvmrc`); 22.12 is the minimum. Electron 45 runs the
  app on Node 24, and CI tests 24 everywhere plus 22 on Linux. Timer behaviour
  differs between Node versions, so a test that passes on your machine can still
  fail in CI: reproduce with the version CI used.
- `npm install` also downloads the Electron binary and prints any Linux setup
  still missing (see the README's *Linux setup*).

## Before you push

```bash
npm run check   # code rules below
npm test        # all suites; STRICT accounting checks are on under node --test
```

CI runs both on Linux (x64 and ARM64), Windows and macOS, launches the real app
on all four (`RDM_SMOKE_MS`), and builds the `.deb`.

## Rules learned the hard way

1. **Prove a test can fail.** For a bug fix, run the new test against the old
   code and see it fail before you trust it. A random fuzz test once passed for
   weeks while the bug it targeted was still there: splits almost never landed
   on a busy segment. Where timing matters, force the interleaving (hold a
   write until the split happens) instead of hoping a random delay hits it.
2. **Never swallow an error silently.** An empty `catch {}`, `.catch(() => {})` or
   `'error'` listener needs a comment saying why ignoring it is right.
   `npm run check` enforces this. A swallowed listen error once turned a failing
   test into a hang nobody could explain.
3. **Test servers use port 0.** Start them with `listen()` from `test/helpers.js`,
   which lets the OS pick a free port and rejects on a listen error. Random
   "unlikely" ports collide with ephemeral ports already in use.
4. **Use fake time for timer logic.** The limiter's timers are unref'd, so a test
   waiting on them can find the event loop empty on some Node versions. Test
   timer-driven code with `t.mock.timers` (see `test/limiter.test.js`): faster,
   and it can assert exact pacing.
5. **Make warnings reach the log.** `console.*` is invisible in an installed app.
   In the main process write through `log` (`src/main/log.js`), which also lands
   in `logs/main.log` in the data folder.
6. **Never call Electron's clipboard read on Linux.** It once froze the whole main
   process on X11. Go through `src/main/clipboard-text.js`, which reads via a
   helper process with a timeout.
