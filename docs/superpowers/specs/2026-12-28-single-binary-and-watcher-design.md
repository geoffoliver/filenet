# Single-file binary and a watcher that scales

## Why

The "standalone executable" ships as a folder (`filenet`, `out/`, `drizzle/`, `server/`) that must be kept together, and creates `data/` wherever it is launched from. The chokidar watcher sets up watches one path at a time: on a real 35k-file drive it was not ready after two minutes and used most of a core throughout. The goal is one executable per platform that runs well on a very large library. The UI stays in the browser.

## Decisions

- **One file per platform.** UI, migrations, workers, and the native watcher are embedded in the executable. Release archive names stay `filenet-bun-<platform>.zip` (installed versions look for them); each contains only the executable.
- **Native watcher.** Replace chokidar with the `@parcel/watcher` native bindings (FSEvents / inotify / ReadDirectoryChangesW).
- **Startup scan stays.** Walking 34k files took 1.8s, so a saved change history is not worth its complexity, and it would miss edits made while a drive was attached to another computer.
- **External drives.** If a shared folder disappears, keep its index rows. When it returns, re-subscribe and rescan. If the OS reports lost events, do the same.
- **Data location.** `DATABASE_URL` wins, then the per-user folder: `~/Library/Application Support/Filenet`, `%LOCALAPPDATA%\Filenet`, or `${XDG_DATA_HOME:-~/.local/share}/filenet`. On first launch without a database there, copy in the most recently written `data/filenet.db` found beside the executable, in the home folder, or in the launch folder, leaving the original in place. Older versions used the launch folder alone, so double-clicking and running from a terminal gave two different databases. New installs start in the per-user folder. Running from source still uses `./data`.
- **Updater.** The new executable performs the swap (`--finish-update`), so existing installs can update directly. After swapping it removes the old packaged files (`out/`, `drizzle/migrations/`, three `server/*-worker.js`), and nothing else.
- **Proof.** CI launches the lone executable on macOS arm64/x64, Linux x64/arm64, and Windows x64.

## Approaches considered

| Approach                                            | Trade-off                                                        |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| **Embed everything, native watcher addon (picked)** | Keeps the codebase; Linux still needs one watch per directory    |
| Bun's built-in recursive `fs.watch`                 | No dependency, but reported 37 of 5,000 new files in a burst     |
| Rewrite the server in Go/Rust                       | Smaller binary; discards working, tested code for no needed gain |

## Not in scope

Menu bar / tray app (next project, see TODO), Apple/Windows code signing.
