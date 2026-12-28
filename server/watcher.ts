import { join, normalize, relative, sep } from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';

import {
  type NativeWatchEvent,
  type Subscribe,
  type Unsubscribe,
  subscribe as nativeSubscribe,
} from './native-watcher';
import type { WatcherWorkerMessage, WatcherWorkerResponse } from './watcher-worker';
import { indexFile, removeIndexedTree, scanDirectory } from './indexer';
import type { Db } from './db';
import { resolveWorkerPath } from './runtime-paths';

export const DEFAULT_DELETE_GRACE_MS = 30_000;
export const DEFAULT_STABILITY_THRESHOLD_MS = 2000;
export const DEFAULT_HEALTH_CHECK_MS = 15_000;

// Each job may hash a multi-gigabyte file. Two at once stops one huge file
// from holding up everything behind it without thrashing a single disk.
const INDEX_CONCURRENCY = 2;

const DOTFILE_SEGMENT = /(^|[/\\])\../;

export interface FileWatcherOptions {
  deleteGraceMs?: number;
  stabilityThresholdMs?: number;
  healthCheckMs?: number;
}

export interface FileWatcherDeps {
  // Called when changes may have been missed (the OS dropped events, or a
  // folder came back after being unavailable), so only a rescan can tell
  // what's different.
  onRescanNeeded?: () => void;
  subscribe?: Subscribe;
}

export interface FileWatcherHandle {
  stop: () => void;
  syncFolders: (folders: string[]) => void;
}

function toComparablePath(path: string): string {
  return normalize(path).replace(/\\/g, '/');
}

// Mirrors scanDirectory's dotfile skip (server/indexer.ts) — only tests
// entries below the configured folder, never the folder itself or anything
// above it, so a shared folder living under a dotted ancestor (e.g.
// ~/.Movies) isn't wrongly excluded.
export function isIgnoredPath(path: string, folders: Iterable<string>): boolean {
  const comparable = toComparablePath(path);
  for (const folder of folders) {
    const normalizedFolder = toComparablePath(folder);
    if (comparable === normalizedFolder) return false;
    const prefix = normalizedFolder.endsWith('/') ? normalizedFolder : `${normalizedFolder}/`;
    if (comparable.startsWith(prefix)) {
      return DOTFILE_SEGMENT.test(comparable.slice(prefix.length));
    }
  }
  // Not under any currently-watched folder — fail safe and ignore it.
  return true;
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

interface WatchedRoot {
  folder: string;
  // Filesystem the folder was on when subscribed. A different value later
  // means a drive was unmounted (leaving an empty mount point) or swapped.
  dev: number | null;
  unsubscribe: Unsubscribe | null;
  // Changes may have happened unseen; rescan once watching (again).
  missedChanges: boolean;
  checking: boolean;
  lastError: string | null;
}

interface PendingPath {
  timer: ReturnType<typeof setTimeout>;
  // size:mtime at the previous check; two equal samples mean the file has
  // stopped being written to.
  sample: string | null;
}

// The real implementation. Runs inside watcher-worker.ts (own thread, own
// db connection) in production — see startFileWatcher below — but is
// exported so its timing behavior can be tested without a worker thread.
export function runFileWatcherInProcess(
  db: Db,
  folders: string[],
  options: FileWatcherOptions = {},
  deps: FileWatcherDeps = {},
): FileWatcherHandle {
  const {
    deleteGraceMs = DEFAULT_DELETE_GRACE_MS,
    stabilityThresholdMs = DEFAULT_STABILITY_THRESHOLD_MS,
    healthCheckMs = DEFAULT_HEALTH_CHECK_MS,
  } = options;
  const { onRescanNeeded, subscribe = nativeSubscribe } = deps;

  const roots = new Map<string, WatchedRoot>();
  const settling = new Map<string, PendingPath>();
  const pendingDeletes = new Map<string, ReturnType<typeof setTimeout>>();
  const indexQueue = new Set<string>();
  let indexing = 0;
  let stopped = false;

  function isActive(root: WatchedRoot): boolean {
    return !stopped && roots.get(root.folder) === root;
  }

  // A vanished path only counts as deleted if its shared folder is still
  // there. Otherwise unplugging a drive would wipe its whole index.
  async function isAvailable(root: WatchedRoot): Promise<boolean> {
    try {
      const s = await stat(root.folder);
      return s.isDirectory() && (root.dev === null || s.dev === root.dev);
    } catch {
      return false;
    }
  }

  function removeRows(path: string): void {
    try {
      removeIndexedTree(db, path);
    } catch (err) {
      console.error(`File watcher: failed to remove deleted file ${path} from index:`, err);
    }
  }

  function cancelPendingDelete(path: string): void {
    clearTimeout(pendingDeletes.get(path));
    pendingDeletes.delete(path);
  }

  function scheduleDelete(root: WatchedRoot, path: string): void {
    if (pendingDeletes.has(path)) return;
    const timer = setTimeout(() => {
      pendingDeletes.delete(path);
      void confirmDelete(root, path);
    }, deleteGraceMs);
    pendingDeletes.set(path, timer);
  }

  async function confirmDelete(root: WatchedRoot, path: string): Promise<void> {
    try {
      await lstat(path);
      return; // it's back; its own event takes care of indexing it
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`File watcher: failed to confirm deletion of ${path}:`, err);
        return;
      }
    }
    if ((await isAvailable(root)) && isActive(root)) removeRows(path);
  }

  // (Re)starts the wait for a path to stop changing.
  function scheduleSettle(root: WatchedRoot, path: string, sample: string | null = null): void {
    clearTimeout(settling.get(path)?.timer);
    const timer = setTimeout(() => void settle(root, path), stabilityThresholdMs);
    settling.set(path, { timer, sample });
  }

  async function settle(root: WatchedRoot, path: string): Promise<void> {
    const pending = settling.get(path);
    let s;
    try {
      s = await lstat(path);
    } catch (err) {
      if (settling.get(path) !== pending) return;
      settling.delete(path);
      const code = errorCode(err);
      if (!isActive(root)) return;
      if (code === 'ENOENT' || code === 'ENOTDIR') scheduleDelete(root, path);
      else console.error(`File watcher: failed to stat ${path}:`, err);
      return;
    }
    // A newer event rescheduled this path while lstat was running.
    if (settling.get(path) !== pending) return;
    settling.delete(path);
    if (!isActive(root)) return;

    if (s.isSymbolicLink()) {
      // Never indexed; drop whatever a real file or folder left behind here.
      cancelPendingDelete(path);
      removeRows(path);
      return;
    }
    if (s.isDirectory()) {
      cancelPendingDelete(path);
      await settleDirectory(root, path);
      return;
    }
    if (!s.isFile()) return;

    cancelPendingDelete(path);
    const sample = `${s.size}:${s.mtimeMs}`;
    if (sample !== pending?.sample) {
      scheduleSettle(root, path, sample);
      return;
    }
    indexQueue.add(path);
    drainIndexQueue();
  }

  // A folder moved or copied in can arrive as one event for the folder
  // itself, with nothing for the files inside it.
  async function settleDirectory(root: WatchedRoot, path: string): Promise<void> {
    try {
      for await (const file of scanDirectory(path)) {
        if (!isActive(root)) return;
        if (!settling.has(file)) scheduleSettle(root, file);
      }
    } catch (err) {
      console.error(`File watcher: failed to read folder ${path}:`, err);
    }
  }

  function drainIndexQueue(): void {
    for (const path of indexQueue) {
      if (stopped || indexing >= INDEX_CONCURRENCY) return;
      indexQueue.delete(path);
      if (isIgnoredPath(path, roots.keys())) continue;
      indexing++;
      void indexFile(db, path)
        .catch((err: unknown) => {
          // Gone again already: its delete event handles the row.
          if (errorCode(err) === 'ENOENT') return;
          console.error(`File watcher: failed to index ${path}:`, err);
        })
        .finally(() => {
          indexing--;
          drainIndexQueue();
        });
    }
  }

  function handleEvents(root: WatchedRoot, realRoot: string, events: NativeWatchEvent[]): void {
    for (const event of events) {
      const rel = relative(realRoot, event.path);
      if (rel === '') {
        void checkRoot(root);
        continue;
      }
      if (rel === '..' || rel.startsWith(`..${sep}`)) continue;
      // The OS reports real paths; the index uses the folder as configured,
      // which may go through a symlink.
      const path = join(root.folder, rel);
      if (isIgnoredPath(path, [root.folder])) continue;
      if (event.type === 'delete') scheduleDelete(root, path);
      else cancelPendingDelete(path);
      // Deletes settle too: that's what notices a symlink put in the
      // file's place without waiting out the whole grace period.
      scheduleSettle(root, path);
    }
  }

  function reportOnce(root: WatchedRoot, message: string): void {
    if (root.lastError === message) return;
    root.lastError = message;
    console.error(`File watcher: ${root.folder}: ${message}`);
  }

  async function release(root: WatchedRoot): Promise<void> {
    const unsubscribe = root.unsubscribe;
    root.unsubscribe = null;
    root.dev = null;
    try {
      await unsubscribe?.();
    } catch {
      // Already gone along with the folder.
    }
  }

  async function subscribeRoot(root: WatchedRoot): Promise<void> {
    const { dev } = await stat(root.folder);
    const realRoot = await realpath(root.folder);
    const unsubscribe = await subscribe(realRoot, (err, events) => {
      if (!isActive(root)) return;
      if (err) {
        reportOnce(root, `lost track of changes, rescanning (${err.message})`);
        root.missedChanges = true;
        return; // the next health check re-subscribes
      }
      handleEvents(root, realRoot, events);
    });
    root.unsubscribe = unsubscribe;
    root.dev = dev;
    if (!isActive(root)) await release(root);
  }

  async function checkRoot(root: WatchedRoot): Promise<void> {
    if (root.checking || !isActive(root)) return;
    root.checking = true;
    try {
      const available = await isAvailable(root);
      if (root.unsubscribe && (!available || root.missedChanges)) {
        root.missedChanges = true;
        await release(root);
      }
      if (!isActive(root)) return;
      if (root.unsubscribe) return;
      // isAvailable compared against the old filesystem; release() reset
      // that, so ask again before treating the folder as missing.
      if (!available && !(await isAvailable(root))) {
        root.missedChanges = true;
        reportOnce(root, 'not available, will keep checking');
        return;
      }
      await subscribeRoot(root);
      if (!isActive(root)) return;
      root.lastError = null;
      if (root.missedChanges) {
        root.missedChanges = false;
        onRescanNeeded?.();
      }
    } catch (err) {
      root.missedChanges = true;
      reportOnce(root, `could not start watching (${(err as Error).message})`);
    } finally {
      root.checking = false;
    }
  }

  function addRoot(folder: string): void {
    const root: WatchedRoot = {
      folder,
      dev: null,
      unsubscribe: null,
      missedChanges: false,
      checking: false,
      lastError: null,
    };
    roots.set(folder, root);
    void checkRoot(root);
  }

  for (const folder of new Set(folders)) addRoot(folder);
  const healthTimer = setInterval(() => {
    for (const root of roots.values()) void checkRoot(root);
  }, healthCheckMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(healthTimer);
      for (const { timer } of settling.values()) clearTimeout(timer);
      for (const timer of pendingDeletes.values()) clearTimeout(timer);
      settling.clear();
      pendingDeletes.clear();
      indexQueue.clear();
      for (const root of roots.values()) void release(root);
      roots.clear();
    },
    syncFolders: (nextFolders: string[]) => {
      const next = new Set(nextFolders);
      for (const [folder, root] of [...roots]) {
        if (next.has(folder)) continue;
        roots.delete(folder);
        void release(root);
      }
      for (const folder of next) {
        if (!roots.has(folder)) addRoot(folder);
      }
    },
  };
}

// The entry point used in production: runs runFileWatcherInProcess inside
// watcher-worker.ts on its own thread, so indexing changed files never
// competes with the HTTP server. Takes a database path rather than an open
// Db because a worker can't share the caller's connection. The native
// subscriptions are made here on the worker's behalf (see watcher-worker.ts).
export function startFileWatcher(
  dbPath: string,
  folders: string[],
  options?: FileWatcherOptions,
  onRescanNeeded?: () => void,
): FileWatcherHandle {
  const worker = new Worker(resolveWorkerPath('watcher-worker', import.meta.dir));
  const subscriptions = new Map<number, Unsubscribe>();
  let stopped = false;

  function send(message: WatcherWorkerMessage): void {
    if (!stopped) worker.postMessage(message);
  }

  async function subscribeForWorker(id: number, dir: string): Promise<void> {
    try {
      const unsubscribe = await nativeSubscribe(dir, (err, events) => {
        send({ type: 'events', id, error: err?.message, events: events ?? [] });
      });
      if (stopped) {
        await unsubscribe();
        return;
      }
      subscriptions.set(id, unsubscribe);
      send({ type: 'subscribed', id });
    } catch (err) {
      send({ type: 'subscribed', id, error: (err as Error).message });
    }
  }

  function unsubscribeForWorker(id: number): void {
    const unsubscribe = subscriptions.get(id);
    subscriptions.delete(id);
    unsubscribe?.().catch(() => {}); // already gone along with the folder
  }

  function unsubscribeAll(): void {
    for (const id of [...subscriptions.keys()]) unsubscribeForWorker(id);
  }

  worker.onmessage = (event: MessageEvent<WatcherWorkerResponse>) => {
    const msg = event.data;
    if (stopped) return;
    if (msg.type === 'rescan-needed') onRescanNeeded?.();
    else if (msg.type === 'subscribe') void subscribeForWorker(msg.id, msg.dir);
    else unsubscribeForWorker(msg.id);
  };
  worker.onerror = (event: ErrorEvent) => {
    // The worker is dead, and posting to it would throw into whoever called
    // syncFolders. Everything else, including scanning, works without it.
    console.error('File watcher stopped unexpectedly:', event.message);
    stopped = true;
    unsubscribeAll();
  };
  send({ type: 'init', dbPath, folders, options });

  return {
    stop: () => {
      send({ type: 'stop' });
      stopped = true;
      worker.terminate();
      unsubscribeAll();
    },
    syncFolders: (folders: string[]) => send({ type: 'sync', folders }),
  };
}
