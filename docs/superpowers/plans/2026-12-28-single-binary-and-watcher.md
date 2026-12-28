# Single-file Binary and Native Watcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** One executable per platform, with file watching that handles very large libraries.

**Architecture:** A generated entry file imports every UI and migration file as an embedded asset, registers them, then loads `server/index.ts`. Workers are extra compile entry points. The watcher subscribes once per shared folder through a native addon and settles, queues, and indexes events itself.

**Tech Stack:** Bun 1.3.14, `@parcel/watcher-*` 2.6.0 native packages, Drizzle/SQLite.

**Spec:** `docs/superpowers/specs/2026-12-28-single-binary-and-watcher-design.md`

## Global Constraints

- Targets: `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-x64`, `bun-darwin-arm64`, `bun-windows-x64`.
- Archive names unchanged; each archive holds only `filenet` / `filenet.exe`.
- Never delete index rows because a shared folder is unavailable.

## Review Focus

- A drive unplugged mid-session keeps its rows (Task 1).
- A folder moved in or deleted yields one event for the folder, not its files (Task 1).
- A large file still being copied is not indexed early (Task 1).
- A shared folder that is a symlink keeps its configured paths (Task 1).
- An existing install's `data/` is still used after updating (Tasks 2, 3).

### Task 1: Native watcher

**Files:** create `server/native-watcher.ts`; rewrite `server/watcher.ts`; modify `server/watcher-worker.ts`, `server/indexer.ts`, `server/index.ts`, `package.json`; test `server/__tests__/watcher.test.ts`.

**Produces:** `subscribe(dir, onEvents): Promise<() => Promise<void>>`; `startFileWatcher(dbPath, folders, options?, onRescanNeeded?)`; `removeIndexedTree(db, path)`.

- [x] Tests: folder moved in, folder deleted, 500-file burst, growing file, symlinked root, root vanishes then returns, subscription error re-subscribes and requests a rescan
- [x] Implement; watcher and indexer suites pass; commit

### Task 2: Embedded assets and data location

**Files:** create `server/embedded-assets.ts`, `scripts/generate-binary-entry.ts`; modify `server/runtime-paths.ts`, `server/db.ts`, `server/ui-server.ts`, `server/index.ts`.

**Produces:** `setEmbeddedAssets(map)`, `embeddedAssetsUnder(prefix)`, `resolveEmbeddedFile(files, pathname)`, `defaultDatabasePath(opts)`.

- [x] Tests: route resolution, embedded migrations apply, each data-location rule in order
- [x] Implement; suites pass; commit

### Task 3: Updater swap

**Files:** modify `server/updater.ts`; test `server/__tests__/updater.test.ts`.

- [x] Tests: binary-only staging succeeds; old packaged files are removed; `data/` and unknown files in `server/` survive
- [x] Implement; suite passes; commit

### Task 4: Build, smoke test, CI, docs

**Files:** modify `scripts/build-binaries.sh`, `.github/workflows/{ci,release}.yml`, `README.md`, `site/docs.html`, `CHANGELOG.md`, `CLAUDE.md`, `TODO.md`; create `scripts/smoke-binary.ts`.

- [x] Smoke test runs the lone executable in an empty folder: UI loads, existing file indexed, new file picked up by the watcher, data in the per-user folder, nothing written beside the executable
- [x] Smoke test simulates updating a 0.2.10-layout install
- [x] CI builds once, then smokes on five runners; commit
