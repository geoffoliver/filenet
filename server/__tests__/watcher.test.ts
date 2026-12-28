import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { renameSync, unlinkSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { type Db, applyMigrations, createDb } from '../db';
import {
  type FileWatcherHandle,
  type FileWatcherOptions,
  isIgnoredPath,
  runFileWatcherInProcess,
  startFileWatcher,
} from '../watcher';
import type { NativeWatchCallback } from '../native-watcher';
import { sharedFiles } from '../schema';

const TEST_DB_URL = 'file:./data/test-watcher.db';
let db: Db;
let tmpDir: string;
let handle: FileWatcherHandle | null = null;

// Test-only tuning: fast enough to keep the suite quick, still exercises
// the real debounce/grace-period code paths.
const FAST_OPTIONS = { deleteGraceMs: 50, stabilityThresholdMs: 20 };

// Time for the native subscription to attach before a test writes files.
const WARMUP_MS = 200;

// Starting a watcher immediately after writing a file can make macOS
// FSEvents replay that very-recent write as a live event. Use this gap
// wherever a test deliberately writes a file before starting the watcher.
const PRE_EXISTING_SETTLE_MS = 600;

function findFile(path: string) {
  return db.select().from(sharedFiles).where(eq(sharedFiles.path, path)).get() ?? null;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await Bun.sleep(20);
  }
}

// Starts the watcher and waits for its subscription to attach.
async function startWatcher(
  folders: string[],
  options: FileWatcherOptions = FAST_OPTIONS,
): Promise<FileWatcherHandle> {
  const h = runFileWatcherInProcess(db, folders, options);
  await Bun.sleep(WARMUP_MS);
  return h;
}

beforeAll(async () => {
  db = createDb(TEST_DB_URL);
  applyMigrations(db);
  tmpDir = await mkdtemp(join(tmpdir(), 'filenet-watcher-test-'));
});

afterAll(async () => {
  db.$client.close();
  await rm(tmpDir, { recursive: true, force: true });
  try {
    unlinkSync('./data/test-watcher.db');
  } catch {}
});

beforeEach(() => {
  db.delete(sharedFiles).run();
});

afterEach(() => {
  handle?.stop();
  handle = null;
});

describe('isIgnoredPath', () => {
  // A configured folder is backslash-based on Windows; these cover that
  // without needing an actual Windows machine.
  it('does not ignore the watched root itself, given a Windows-style backslash folder', () => {
    expect(isIgnoredPath('C:/Users/geoff/Movies', ['C:\\Users\\geoff\\Movies'])).toBe(false);
  });

  it('does not ignore a normal file below a Windows-style watched root', () => {
    expect(isIgnoredPath('C:/Users/geoff/Movies/song.mp3', ['C:\\Users\\geoff\\Movies'])).toBe(
      false,
    );
  });

  it('ignores a dotfile below a Windows-style watched root', () => {
    expect(isIgnoredPath('C:/Users/geoff/Movies/.hidden.txt', ['C:\\Users\\geoff\\Movies'])).toBe(
      true,
    );
  });

  it('does not ignore a watched root living under a dotted ancestor', () => {
    expect(isIgnoredPath('/tmp/.dotted-root/nested', ['/tmp/.dotted-root/nested'])).toBe(false);
    expect(
      isIgnoredPath('/tmp/.dotted-root/nested/visible.txt', ['/tmp/.dotted-root/nested']),
    ).toBe(false);
  });

  it('ignores a path under no currently-watched folder', () => {
    expect(isIgnoredPath('/somewhere/else/file.txt', ['/tmp/watched'])).toBe(true);
  });
});

describe('runFileWatcherInProcess — add/change', () => {
  it('indexes a file added after the watcher starts', async () => {
    const dir = join(tmpDir, 'watch-add');
    await mkdir(dir);
    handle = await startWatcher([dir]);

    const path = join(dir, 'new.txt');
    await writeFile(path, 'new content');

    await waitFor(() => findFile(path) !== null);
    expect(findFile(path)?.sha256).toHaveLength(64);
  });

  it('re-indexes a file after it changes', async () => {
    const dir = join(tmpDir, 'watch-change');
    await mkdir(dir);
    const path = join(dir, 'existing.txt');
    await writeFile(path, 'original');
    // Let the write settle before starting the watcher (see
    // PRE_EXISTING_SETTLE_MS above) so the OS doesn't replay it as a live
    // event once the watcher attaches.
    await Bun.sleep(PRE_EXISTING_SETTLE_MS);
    handle = runFileWatcherInProcess(db, [dir], FAST_OPTIONS);

    // Files that were already there are the scan's job, not the watcher's.
    await Bun.sleep(WARMUP_MS);
    expect(findFile(path)).toBeNull();

    await writeFile(path, 'changed content');
    await waitFor(() => findFile(path)?.sha256 !== undefined && findFile(path)!.sha256 !== null);
    const record = findFile(path);
    expect(record).not.toBeNull();
  });

  it('does not index a symlink', async () => {
    const dir = join(tmpDir, 'watch-symlink');
    await mkdir(dir);
    handle = await startWatcher([dir]);

    const target = join(dir, 'target.txt');
    await writeFile(target, 'target content');
    await waitFor(() => findFile(target) !== null);

    const link = join(dir, 'link.txt');
    await symlink(target, link);
    await Bun.sleep(150);

    expect(findFile(link)).toBeNull();
  });

  it('removes the stale row when a deleted file is replaced by a symlink before the grace period elapses', async () => {
    const dir = join(tmpDir, 'watch-delete-then-symlink');
    await mkdir(dir);
    handle = await startWatcher([dir], { deleteGraceMs: 8000, stabilityThresholdMs: 20 });

    const target = join(dir, 'target.txt');
    await writeFile(target, 'target content');
    await waitFor(() => findFile(target) !== null);

    const path = join(dir, 'flip.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null);

    await rm(path);
    await symlink(target, path);

    // deleteGraceMs is far beyond this timeout, so this can only pass by
    // noticing the symlink, not by waiting out the grace period.
    await waitFor(() => findFile(path) === null, 3000);
  });

  it('does not index a dotfile', async () => {
    const dir = join(tmpDir, 'watch-dotfile');
    await mkdir(dir);
    handle = await startWatcher([dir]);

    const path = join(dir, '.hidden.txt');
    await writeFile(path, 'hidden content');
    await Bun.sleep(150);

    expect(findFile(path)).toBeNull();
  });

  it('indexes files under a watched folder whose own path has a dotted segment', async () => {
    // A shared folder living under a dotted ancestor (e.g. ~/.Movies) must
    // not have its own contents excluded — only entries *within* it that
    // themselves start with a dot should be skipped, matching scanDirectory.
    const dottedRoot = join(tmpDir, '.dotted-root');
    const dir = join(dottedRoot, 'nested');
    await mkdir(dir, { recursive: true });
    handle = await startWatcher([dir]);

    const path = join(dir, 'visible.txt');
    await writeFile(path, 'visible content');

    await waitFor(() => findFile(path) !== null);
    expect(findFile(path)?.sha256).toHaveLength(64);
  });
});

describe('runFileWatcherInProcess — delete', () => {
  it('does not remove the record immediately on delete', async () => {
    const dir = join(tmpDir, 'watch-delete-immediate');
    await mkdir(dir);
    handle = await startWatcher([dir]);
    const path = join(dir, 'gone.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null);

    await rm(path);
    // Grace period is 50ms (FAST_OPTIONS) — check well before it elapses.
    await Bun.sleep(10);
    expect(findFile(path)).not.toBeNull();
  });

  it('removes the record after the grace period elapses', async () => {
    const dir = join(tmpDir, 'watch-delete-grace');
    await mkdir(dir);
    handle = await startWatcher([dir]);
    const path = join(dir, 'gone.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null);

    await rm(path);
    await waitFor(() => findFile(path) === null, 2000);
  });

  it('keeps the record if the file is recreated within the grace period', async () => {
    const dir = join(tmpDir, 'watch-delete-recreate');
    await mkdir(dir);
    // Longer grace period here so the recreate below reliably lands inside the window.
    handle = await startWatcher([dir], { deleteGraceMs: 300, stabilityThresholdMs: 20 });
    const path = join(dir, 'flicker.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null);

    await rm(path);
    await Bun.sleep(50);
    await writeFile(path, 'content again');

    // Wait past the original grace window; the record must have survived.
    await Bun.sleep(400);
    expect(findFile(path)).not.toBeNull();
  });

  it('logs and does not crash if removing the DB record fails during grace-period confirmation', async () => {
    const dir = join(tmpDir, 'watch-delete-db-error');
    await mkdir(dir);
    const path = join(dir, 'gone.txt');
    await writeFile(path, 'content');
    await Bun.sleep(PRE_EXISTING_SETTLE_MS);

    // A separate watcher instance backed by an already-closed DB connection
    // guarantees removeIndexedTree throws when the grace-period timer
    // fires. Reaching the final assertion below — rather than the process
    // dying from an unhandled rejection — is the proof confirmAndRemove
    // guards that call.
    const brokenDb = createDb('file::memory:');
    applyMigrations(brokenDb);
    brokenDb.$client.close();

    const brokenHandle = runFileWatcherInProcess(brokenDb, [dir], {
      deleteGraceMs: 50,
      stabilityThresholdMs: 20,
    });
    await Bun.sleep(WARMUP_MS);

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    await rm(path);
    await Bun.sleep(300);

    brokenHandle.stop();

    expect(errorSpy).toHaveBeenCalled();
    const loggedFailedRemoval = errorSpy.mock.calls.some(
      (call) => typeof call[0] === 'string' && call[0].includes('failed to remove deleted file'),
    );
    expect(loggedFailedRemoval).toBe(true);

    errorSpy.mockRestore();
  });
});

describe('runFileWatcherInProcess — folders and bulk changes', () => {
  it('indexes everything inside a folder that is moved in', async () => {
    const dir = join(tmpDir, 'move-in');
    const outside = join(tmpDir, 'move-in-source');
    await mkdir(dir);
    await mkdir(join(outside, 'disc 1'), { recursive: true });
    await writeFile(join(outside, 'cover.txt'), 'cover');
    await writeFile(join(outside, 'disc 1', 'track.txt'), 'track');
    handle = await startWatcher([dir]);

    renameSync(outside, join(dir, 'album'));

    await waitFor(() => findFile(join(dir, 'album', 'cover.txt')) !== null);
    await waitFor(() => findFile(join(dir, 'album', 'disc 1', 'track.txt')) !== null);
  });

  it('removes every row below a folder that is moved out, and nothing next to it', async () => {
    const dir = join(tmpDir, 'move-out');
    await mkdir(join(dir, 'album', 'disc 1'), { recursive: true });
    await mkdir(join(dir, 'album 2'));
    handle = await startWatcher([dir]);
    const inside = join(dir, 'album', 'disc 1', 'track.txt');
    const sibling = join(dir, 'album 2', 'track.txt');
    await writeFile(inside, 'track');
    await writeFile(sibling, 'other track');
    await waitFor(() => findFile(inside) !== null && findFile(sibling) !== null);

    renameSync(join(dir, 'album'), join(tmpDir, 'move-out-destination'));

    await waitFor(() => findFile(inside) === null);
    expect(findFile(sibling)).not.toBeNull();
  });

  it('indexes every file in a large burst', async () => {
    const dir = join(tmpDir, 'burst');
    await mkdir(dir);
    handle = await startWatcher([dir]);

    for (let i = 0; i < 500; i++) await writeFile(join(dir, `${i}.txt`), `file ${i}`);

    await waitFor(() => db.select().from(sharedFiles).all().length === 500, 10_000);
  }, 15_000);

  it('does not index a file until it stops growing', async () => {
    const dir = join(tmpDir, 'growing');
    await mkdir(dir);
    handle = await startWatcher([dir], { deleteGraceMs: 50, stabilityThresholdMs: 250 });

    const path = join(dir, 'copying.txt');
    await writeFile(path, 'x');
    for (let i = 0; i < 10; i++) {
      await Bun.sleep(80);
      expect(findFile(path)).toBeNull();
      await appendFile(path, 'x');
    }

    await waitFor(() => findFile(path) !== null, 3000);
    expect(Number(findFile(path)?.size)).toBe(11);
  });

  it('indexes files under the configured path when the shared folder is a symlink', async () => {
    const target = join(tmpDir, 'symlink-root-target');
    const dir = join(tmpDir, 'symlink-root');
    await mkdir(target);
    await symlink(target, dir);
    handle = await startWatcher([dir]);

    await writeFile(join(target, 'song.txt'), 'song');

    await waitFor(() => findFile(join(dir, 'song.txt')) !== null);
  });
});

describe('runFileWatcherInProcess — unavailable folders', () => {
  const HEALTH_OPTIONS = { ...FAST_OPTIONS, healthCheckMs: 50 };

  it('keeps rows when the whole shared folder disappears, then rescans when it returns', async () => {
    const dir = join(tmpDir, 'unplugged');
    const elsewhere = join(tmpDir, 'unplugged-away');
    await mkdir(dir);
    let rescans = 0;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    handle = runFileWatcherInProcess(db, [dir], HEALTH_OPTIONS, {
      onRescanNeeded: () => rescans++,
    });
    await Bun.sleep(WARMUP_MS);
    const path = join(dir, 'movie.txt');
    await writeFile(path, 'movie');
    await waitFor(() => findFile(path) !== null);
    expect(rescans).toBe(0);

    renameSync(dir, elsewhere);
    await Bun.sleep(400); // well past the 50ms delete grace period
    expect(findFile(path)).not.toBeNull();

    renameSync(elsewhere, dir);
    await waitFor(() => rescans === 1);

    const later = join(dir, 'later.txt');
    await writeFile(later, 'later');
    await waitFor(() => findFile(later) !== null);
    errorSpy.mockRestore();
  });

  it('starts watching, and asks for a rescan, once a missing folder appears', async () => {
    const dir = join(tmpDir, 'not-mounted-yet');
    let rescans = 0;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    handle = runFileWatcherInProcess(db, [dir], HEALTH_OPTIONS, {
      onRescanNeeded: () => rescans++,
    });
    await Bun.sleep(300);
    expect(rescans).toBe(0);
    // Reported once, not on every health check.
    expect(errorSpy).toHaveBeenCalledTimes(1);

    await mkdir(dir);
    await waitFor(() => rescans === 1);
    errorSpy.mockRestore();
  });

  it('re-subscribes and asks for a rescan when the OS drops events', async () => {
    const dir = join(tmpDir, 'dropped-events');
    await mkdir(dir);
    const callbacks: NativeWatchCallback[] = [];
    let unsubscribes = 0;
    let rescans = 0;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    handle = runFileWatcherInProcess(db, [dir], HEALTH_OPTIONS, {
      onRescanNeeded: () => rescans++,
      subscribe: async (_dir, callback) => {
        callbacks.push(callback);
        return async () => void unsubscribes++;
      },
    });
    await waitFor(() => callbacks.length === 1);

    callbacks[0](new Error('Events were dropped'), []);

    await waitFor(() => rescans === 1);
    expect(callbacks).toHaveLength(2);
    expect(unsubscribes).toBe(1);
    errorSpy.mockRestore();
  });
});

describe('runFileWatcherInProcess — syncFolders', () => {
  it('starts watching a newly added folder', async () => {
    const dir1 = join(tmpDir, 'sync-add-1');
    const dir2 = join(tmpDir, 'sync-add-2');
    await mkdir(dir1);
    await mkdir(dir2);
    handle = await startWatcher([dir1]);

    handle.syncFolders([dir1, dir2]);
    await Bun.sleep(WARMUP_MS);

    const path = join(dir2, 'new-folder-file.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null);
  });

  it('stops watching a removed folder', async () => {
    const dir1 = join(tmpDir, 'sync-remove-1');
    const dir2 = join(tmpDir, 'sync-remove-2');
    await mkdir(dir1);
    await mkdir(dir2);
    handle = await startWatcher([dir1, dir2]);

    handle.syncFolders([dir1]);
    // Give the unsubscribe a moment to take effect before proving dir2 is ignored.
    await Bun.sleep(WARMUP_MS);

    const path = join(dir2, 'removed-folder-file.txt');
    await writeFile(path, 'content');
    await Bun.sleep(150);
    expect(findFile(path)).toBeNull();
  });
});

describe('runFileWatcherInProcess — stop', () => {
  it('stops indexing after stop() is called', async () => {
    const dir = join(tmpDir, 'stop-basic');
    await mkdir(dir);
    const localHandle = await startWatcher([dir]);
    localHandle.stop();

    const path = join(dir, 'after-stop.txt');
    await writeFile(path, 'content');
    await Bun.sleep(150);
    expect(findFile(path)).toBeNull();
  });

  it('cancels pending deletes on stop() without throwing', async () => {
    const dir = join(tmpDir, 'stop-pending-delete');
    await mkdir(dir);
    const localHandle = await startWatcher([dir], { deleteGraceMs: 500, stabilityThresholdMs: 20 });
    const path = join(dir, 'pending.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null, 2000);

    await rm(path);
    await Bun.sleep(20); // let the unlink event register a pending timer
    expect(() => localHandle.stop()).not.toThrow();

    // Wait past what would have been the grace period — record must survive
    // since stop() cancelled the pending delete.
    await Bun.sleep(600);
    expect(findFile(path)).not.toBeNull();
  });
});

// startFileWatcher is the production entry point: it runs
// runFileWatcherInProcess (exercised thoroughly above) inside
// watcher-worker.ts on its own thread rather than this one. These are deliberately few and
// end-to-end — the reactive/timing behavior itself is already covered
// in-process above; this just proves the worker wiring (init/sync/stop)
// actually works.
describe('startFileWatcher (worker-based)', () => {
  it('reactively indexes new files through the worker', async () => {
    const dir = join(tmpDir, 'worker-add');
    await mkdir(dir);
    await Bun.sleep(PRE_EXISTING_SETTLE_MS);

    handle = startFileWatcher(db.$client.filename, [dir], FAST_OPTIONS);
    await Bun.sleep(500); // worker spin-up, on top of WARMUP_MS

    const path = join(dir, 'new.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null, 3000);
    expect(findFile(path)).not.toBeNull();
  });

  it('syncFolders adds a new folder that the worker then watches', async () => {
    const dir = join(tmpDir, 'worker-sync');
    await mkdir(dir);

    handle = startFileWatcher(db.$client.filename, [], FAST_OPTIONS);
    await Bun.sleep(500);
    handle.syncFolders([dir]);
    await Bun.sleep(300); // let the worker's subscription attach

    const path = join(dir, 'synced.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null, 3000);
    expect(findFile(path)).not.toBeNull();
  });

  it('stop() does not throw, and the worker no longer indexes afterward', async () => {
    const dir = join(tmpDir, 'worker-stop');
    await mkdir(dir);
    await Bun.sleep(PRE_EXISTING_SETTLE_MS);

    const localHandle = startFileWatcher(db.$client.filename, [dir], FAST_OPTIONS);
    await Bun.sleep(500);
    expect(() => localHandle.stop()).not.toThrow();

    const path = join(dir, 'after-stop.txt');
    await writeFile(path, 'content');
    await Bun.sleep(300);
    expect(findFile(path)).toBeNull();
  });

  it('does not throw at callers after the worker has crashed', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    // A folder can't be opened as a database, so the worker dies on startup.
    handle = startFileWatcher(tmpDir, [], FAST_OPTIONS);
    await waitFor(() => errorSpy.mock.calls.length > 0, 3000);
    await Bun.sleep(100);

    expect(() => handle?.syncFolders([tmpDir])).not.toThrow();
    errorSpy.mockRestore();
  });

  // Regression: with the native addon loaded inside the worker, terminating
  // it crashed the whole process a moment later.
  it('survives being started and stopped repeatedly while files change', async () => {
    const dir = join(tmpDir, 'worker-restarts');
    await mkdir(dir);
    for (let round = 0; round < 10; round++) {
      const h = startFileWatcher(db.$client.filename, [dir], FAST_OPTIONS);
      await Bun.sleep(150);
      for (let i = 0; i < 20; i++) await writeFile(join(dir, `${i}.txt`), `${round}`);
      h.stop();
    }
    await Bun.sleep(500);

    handle = startFileWatcher(db.$client.filename, [dir], FAST_OPTIONS);
    await Bun.sleep(500);
    const path = join(dir, 'after-restarts.txt');
    await writeFile(path, 'content');
    await waitFor(() => findFile(path) !== null, 3000);
  }, 15_000);
});
