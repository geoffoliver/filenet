import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { count, eq } from 'drizzle-orm';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync } from 'fs';

import { type Db, applyMigrations, createDb } from '../db';
import {
  hashFile,
  indexFile,
  isScanning,
  performScan,
  removeIndexedTree,
  removeStaleEntries,
  scanAndIndex,
  scanDirectory,
  startPeriodicRescan,
  stopScanWorker,
} from '../indexer';
import type { ScanProgress } from '../scan-status';
import { sharedFiles } from '../schema';

const TEST_DB_URL = 'file:./data/test-indexer.db';
let db: Db;
let tmpDir: string;

function fileCount() {
  return db.select({ c: count() }).from(sharedFiles).get()?.c ?? 0;
}

function findFile(path: string) {
  return db.select().from(sharedFiles).where(eq(sharedFiles.path, path)).get() ?? null;
}

beforeAll(async () => {
  db = createDb(TEST_DB_URL);
  applyMigrations(db);
  tmpDir = await mkdtemp(join(tmpdir(), 'filenet-test-'));
});

afterAll(async () => {
  db.$client.close();
  await rm(tmpDir, { recursive: true, force: true });
  try {
    unlinkSync('./data/test-indexer.db');
  } catch {}
});

beforeEach(async () => {
  // scanAndIndex now auto-queues and re-runs itself for a request that
  // arrived while it was already busy (see the "queues a request" test
  // below) — wait out any such lingering follow-up scan from a prior test
  // before wiping sharedFiles, or its writes can land after the wipe and
  // bleed into the next test.
  await waitFor(() => !isScanning());
  db.delete(sharedFiles).run();
});

async function collect(gen: AsyncIterable<string>): Promise<string[]> {
  const results: string[] = [];
  for await (const f of gen) results.push(f);
  return results;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await Bun.sleep(20);
  }
}

describe('hashFile', () => {
  it('returns a 64-character lowercase hex string', async () => {
    const path = join(tmpDir, 'hash1.txt');
    await writeFile(path, 'test content');
    const hash = await hashFile(path);
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same content', async () => {
    const p1 = join(tmpDir, 'hash-det1.txt');
    const p2 = join(tmpDir, 'hash-det2.txt');
    await writeFile(p1, 'same content');
    await writeFile(p2, 'same content');
    expect(await hashFile(p1)).toBe(await hashFile(p2));
  });

  it('differs for different content', async () => {
    const p1 = join(tmpDir, 'hash-diff1.txt');
    const p2 = join(tmpDir, 'hash-diff2.txt');
    await writeFile(p1, 'content A');
    await writeFile(p2, 'content B');
    expect(await hashFile(p1)).not.toBe(await hashFile(p2));
  });
});

describe('scanDirectory', () => {
  it('yields no paths for an empty directory', async () => {
    const dir = join(tmpDir, 'scan-empty');
    await mkdir(dir);
    expect(await collect(scanDirectory(dir))).toEqual([]);
  });

  it('yields files in a flat directory', async () => {
    const dir = join(tmpDir, 'scan-flat');
    await mkdir(dir);
    await writeFile(join(dir, 'a.txt'), 'a');
    await writeFile(join(dir, 'b.txt'), 'b');
    const files = await collect(scanDirectory(dir));
    expect(files.sort()).toEqual([join(dir, 'a.txt'), join(dir, 'b.txt')]);
  });

  it('recurses into subdirectories', async () => {
    const dir = join(tmpDir, 'scan-recursive');
    await mkdir(dir);
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'root.txt'), 'r');
    await writeFile(join(dir, 'sub', 'nested.txt'), 'n');
    const files = await collect(scanDirectory(dir));
    expect(files.sort()).toEqual([join(dir, 'root.txt'), join(dir, 'sub', 'nested.txt')]);
  });

  it('ignores hidden files and directories', async () => {
    const dir = join(tmpDir, 'scan-hidden');
    await mkdir(dir);
    await mkdir(join(dir, '.hidden-dir'));
    await writeFile(join(dir, 'visible.txt'), 'v');
    await writeFile(join(dir, '.hidden.txt'), 'h');
    await writeFile(join(dir, '.hidden-dir', 'inside.txt'), 'i');
    const files = await collect(scanDirectory(dir));
    expect(files).toEqual([join(dir, 'visible.txt')]);
  });

  it('yields nothing for a nonexistent directory', async () => {
    expect(await collect(scanDirectory(join(tmpDir, 'does-not-exist')))).toEqual([]);
  });

  it('ignores symlinks', async () => {
    const dir = join(tmpDir, 'scan-symlinks');
    await mkdir(dir);
    await writeFile(join(dir, 'real.txt'), 'real');
    await symlink(join(dir, 'real.txt'), join(dir, 'link.txt'));
    const files = await collect(scanDirectory(dir));
    expect(files).toEqual([join(dir, 'real.txt')]);
  });

  it('yields nothing when path points to a file instead of a directory (ENOTDIR)', async () => {
    const filePath = join(tmpDir, 'not-a-dir.txt');
    await writeFile(filePath, 'I am a file');
    expect(await collect(scanDirectory(filePath))).toEqual([]);
  });

  it('reports entries whose lstat fails as inaccessible', async () => {
    const dir = join(tmpDir, 'scan-lstat-eacces');
    const subDir = join(dir, 'sub');
    await mkdir(dir);
    await mkdir(subDir);
    await writeFile(join(subDir, 'file.txt'), 'content');
    const inaccessibleDirs = new Set<string>();
    await chmod(dir, 0o400);
    try {
      await collect(scanDirectory(dir, false, inaccessibleDirs));
      expect(inaccessibleDirs.has(subDir)).toBe(true);
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it('reports inaccessible subdirectories via inaccessibleDirs set', async () => {
    const dir = join(tmpDir, 'scan-report-inaccessible');
    const subDir = join(dir, 'locked-sub');
    await mkdir(dir);
    await mkdir(subDir);
    await writeFile(join(subDir, 'hidden.txt'), 'content');
    const inaccessibleDirs = new Set<string>();
    await chmod(subDir, 0o000);
    try {
      const files = await collect(scanDirectory(dir, false, inaccessibleDirs));
      expect(files).toEqual([]);
      expect(inaccessibleDirs.has(subDir)).toBe(true);
    } finally {
      await chmod(subDir, 0o755);
    }
  });
});

describe('indexFile', () => {
  it('creates a SharedFile record for a new file', async () => {
    const path = join(tmpDir, 'index-new.txt');
    await writeFile(path, 'new file content');
    const record = await indexFile(db, path);
    expect(record.path).toBe(path);
    expect(record.filename).toBe('index-new.txt');
    expect(record.sha256).toHaveLength(64);
    expect(record.size).toBeGreaterThan(0n);
    expect(fileCount()).toBe(1);
  });

  it('stores the correct size', async () => {
    const content = 'exactly this content';
    const path = join(tmpDir, 'index-size.txt');
    await writeFile(path, content);
    const record = await indexFile(db, path);
    expect(record.size).toBe(BigInt(Buffer.byteLength(content)));
  });

  it('returns the existing record without re-indexing when file is unchanged', async () => {
    const path = join(tmpDir, 'index-unchanged.txt');
    await writeFile(path, 'content');
    const first = await indexFile(db, path);
    const second = await indexFile(db, path);
    expect(second.id).toBe(first.id);
    expect(second.sha256).toBe(first.sha256);
    expect(fileCount()).toBe(1);
  });

  it('updates the record when the file content changes', async () => {
    const path = join(tmpDir, 'index-changed.txt');
    await writeFile(path, 'short');
    const first = await indexFile(db, path);
    await writeFile(path, 'much longer content here');
    const second = await indexFile(db, path);
    expect(second.id).toBe(first.id);
    expect(second.sha256).not.toBe(first.sha256);
    expect(second.size).toBeGreaterThan(first.size);
    expect(fileCount()).toBe(1);
  });

  it('stores mimeType based on extension', async () => {
    const path = join(tmpDir, 'index-mime.txt');
    await writeFile(path, 'text');
    const record = await indexFile(db, path);
    expect(record.mimeType).toBeTruthy();
  });

  it('updates indexedAt when file content changes', async () => {
    const path = join(tmpDir, 'index-indexedat.txt');
    await writeFile(path, 'original');
    const first = await indexFile(db, path);
    await Bun.sleep(5);
    await writeFile(path, 'changed content');
    const second = await indexFile(db, path);
    expect(second.indexedAt!.getTime()).toBeGreaterThan(first.indexedAt!.getTime());
  });

  it('rejects a symlink — does not follow it (TOCTOU guard)', async () => {
    const target = join(tmpDir, 'symlink-target.txt');
    const link = join(tmpDir, 'symlink-link.txt');
    await writeFile(target, 'real content');
    await symlink(target, link);
    await expect(indexFile(db, link)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fileCount()).toBe(0);
  });

  it('rejects a directory path', async () => {
    const dir = join(tmpDir, 'index-dir-reject');
    await mkdir(dir);
    await expect(indexFile(db, dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not update indexedAt on cache hit', async () => {
    const path = join(tmpDir, 'index-indexedat-noop.txt');
    await writeFile(path, 'stable');
    const first = await indexFile(db, path);
    const second = await indexFile(db, path);
    expect(second.indexedAt!.getTime()).toBe(first.indexedAt!.getTime());
  });
});

describe('removeStaleEntries', () => {
  it('removes records with lastSeenAt before scanStart', async () => {
    const path = join(tmpDir, 'stale-remove.txt');
    await writeFile(path, 'stale');
    await indexFile(db, path, new Date(1000));
    const removed = await removeStaleEntries(db, new Date());
    expect(removed).toBe(1);
    expect(findFile(path)).toBeNull();
  });

  it('keeps records with lastSeenAt equal to scanStart', async () => {
    const scanStart = new Date();
    const path = join(tmpDir, 'active-keep.txt');
    await writeFile(path, 'active');
    await indexFile(db, path, scanStart);
    const removed = await removeStaleEntries(db, scanStart);
    expect(removed).toBe(0);
    expect(findFile(path)).not.toBeNull();
  });

  it('removes only stale records when active and stale records coexist', async () => {
    const scanStart = new Date();
    const activePath = join(tmpDir, 'coexist-active.txt');
    const stalePath = join(tmpDir, 'coexist-stale.txt');
    await writeFile(activePath, 'active');
    await writeFile(stalePath, 'stale');
    await indexFile(db, activePath, scanStart);
    await indexFile(db, stalePath, new Date(1000));
    const removed = await removeStaleEntries(db, scanStart);
    expect(removed).toBe(1);
    expect(fileCount()).toBe(1);
  });

  it('preserves stale records under protected roots', async () => {
    const protectedDir = join(tmpDir, 'protected-root');
    await mkdir(protectedDir);
    const protectedPath = join(protectedDir, 'protected.txt');
    await writeFile(protectedPath, 'keep me');
    await indexFile(db, protectedPath, new Date(1000));
    const removed = await removeStaleEntries(db, new Date(), [protectedDir]);
    expect(removed).toBe(0);
    expect(findFile(protectedPath)).not.toBeNull();
  });

  it('removes stale records outside protected roots', async () => {
    const protectedDir = join(tmpDir, 'protected-root2');
    await mkdir(protectedDir);
    const protectedPath = join(protectedDir, 'keep.txt');
    const stalePath = join(tmpDir, 'not-protected-stale.txt');
    await writeFile(protectedPath, 'keep');
    await writeFile(stalePath, 'stale');
    await indexFile(db, protectedPath, new Date(1000));
    await indexFile(db, stalePath, new Date(1000));
    const removed = await removeStaleEntries(db, new Date(), [protectedDir]);
    expect(removed).toBe(1);
    expect(findFile(protectedPath)).not.toBeNull();
    expect(findFile(stalePath)).toBeNull();
  });

  it('preserves a stale record whose path exactly equals the protected root', async () => {
    const filePath = join(tmpDir, 'exact-root-match.txt');
    await writeFile(filePath, 'exact');
    await indexFile(db, filePath, new Date(1000));
    const removed = await removeStaleEntries(db, new Date(), [filePath]);
    expect(removed).toBe(0);
    expect(findFile(filePath)).not.toBeNull();
  });

  it('treats % and _ in protected root paths as literal characters, not LIKE wildcards', async () => {
    // Directory whose name contains LIKE metacharacters
    const specialDir = join(tmpDir, '100%_music');
    await mkdir(specialDir);
    const protectedPath = join(specialDir, 'song.mp3');
    // A file in a different dir that would accidentally match if % were a wildcard
    const otherDir = join(tmpDir, '100x_music');
    await mkdir(otherDir);
    const otherPath = join(otherDir, 'song.mp3');
    await writeFile(protectedPath, 'keep');
    await writeFile(otherPath, 'stale');
    await indexFile(db, protectedPath, new Date(1000));
    await indexFile(db, otherPath, new Date(1000));
    const removed = await removeStaleEntries(db, new Date(), [specialDir]);
    expect(removed).toBe(1);
    expect(findFile(protectedPath)).not.toBeNull();
    expect(findFile(otherPath)).toBeNull();
  });
});

describe('removeIndexedTree', () => {
  it('removes the record for the given path', async () => {
    const path = join(tmpDir, 'remove-indexed.txt');
    await writeFile(path, 'content');
    await indexFile(db, path);
    expect(findFile(path)).not.toBeNull();

    removeIndexedTree(db, path);
    expect(findFile(path)).toBeNull();
  });

  it('is a no-op when no record exists for the path', async () => {
    const path = join(tmpDir, 'remove-indexed-missing.txt');
    removeIndexedTree(db, path);
    expect(findFile(path)).toBeNull();
  });
});

// performScan is the walk-hash-index loop scanAndIndex runs inside the
// scan worker (server/scan-worker.ts), with hashing dispatched to a pool
// of hash workers there for real concurrency (server/hash-pool.ts). These
// tests exercise the concurrency/hashFn plumbing directly with a fake
// hashFn instead of a real worker pool, so they stay fast — scanAndIndex's
// own tests below already cover the end-to-end path through a real worker.
describe('performScan', () => {
  it('defaults to sequential (concurrency: 1) and the plain hashFile', async () => {
    const dir = join(tmpDir, 'perform-scan-default');
    await mkdir(dir);
    await writeFile(join(dir, 'a.txt'), 'a');
    const result = await performScan(db, [dir], new Date());
    expect(result.indexed).toBe(1);
    expect(fileCount()).toBe(1);
  });

  it('runs indexFile calls concurrently up to the given concurrency', async () => {
    const dir = join(tmpDir, 'perform-scan-concurrency');
    await mkdir(dir);
    for (let i = 0; i < 6; i++) {
      await writeFile(join(dir, `f${i}.txt`), `content ${i}`);
    }

    let current = 0;
    let maxConcurrent = 0;
    const hashFn = async (path: string) => {
      current++;
      maxConcurrent = Math.max(maxConcurrent, current);
      await Bun.sleep(20); // hold the slot long enough for others to pile up
      current--;
      return hashFile(path);
    };

    const result = await performScan(db, [dir], new Date(), { hashFn, concurrency: 4 });
    expect(result.indexed).toBe(6);
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(4);
  });

  it('clamps a non-finite or non-positive concurrency instead of letting it dispatch unbounded', async () => {
    const dir = join(tmpDir, 'perform-scan-concurrency-clamped');
    await mkdir(dir);
    for (let i = 0; i < 6; i++) {
      await writeFile(join(dir, `f${i}.txt`), `content ${i}`);
    }

    for (const badConcurrency of [Infinity, NaN, 0, -1]) {
      const result = await performScan(db, [dir], new Date(), { concurrency: badConcurrency });
      // Every value here must behave as if clamped to a sane positive
      // integer (>= 1) rather than hanging, throwing, or letting inFlight
      // grow unbounded (which Infinity/NaN would do unclamped, since
      // `inFlight.size >= concurrency` is never true for either).
      expect(result.indexed).toBe(6);
    }
  });

  it('treats an EACCES/ENOTDIR/ENOENT error from hashFn as inaccessible rather than fatal', async () => {
    const dir = join(tmpDir, 'perform-scan-hashfn-eacces');
    await mkdir(dir);
    await writeFile(join(dir, 'ok.txt'), 'ok');
    await writeFile(join(dir, 'blocked.txt'), 'blocked');

    const hashFn = async (path: string) => {
      if (path.endsWith('blocked.txt')) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return hashFile(path);
    };

    const result = await performScan(db, [dir], new Date(), { hashFn, concurrency: 2 });
    expect(result.indexed).toBe(1);
    expect(findFile(join(dir, 'ok.txt'))).not.toBeNull();
    expect(findFile(join(dir, 'blocked.txt'))).toBeNull();
  });

  it('rejects and stops on an unexpected (non-ENOENT/EACCES/ENOTDIR) hashFn error', async () => {
    const dir = join(tmpDir, 'perform-scan-hashfn-fatal');
    await mkdir(dir);
    await writeFile(join(dir, 'bad.txt'), 'bad');

    const hashFn = async () => {
      throw new Error('disk on fire');
    };

    await expect(performScan(db, [dir], new Date(), { hashFn, concurrency: 2 })).rejects.toThrow(
      'disk on fire',
    );
  });

  it('reports the full amount of work before reading, and bytes within a file as it goes', async () => {
    const dir = join(tmpDir, 'perform-scan-progress');
    await mkdir(dir);
    await writeFile(join(dir, 'known.txt'), 'known');
    await performScan(db, [dir], new Date());
    await writeFile(join(dir, 'new.txt'), '0123456789');

    const reports: ScanProgress[] = [];
    await performScan(db, [dir], new Date(), {
      onProgress: (progress) => reports.push(progress),
      hashFn: async (path, onProgress) => {
        onProgress?.(4);
        return hashFile(path);
      },
    });

    const reading = reports.filter((r) => r.phase === 'reading');
    expect(reading[0]).toMatchObject({
      filesChecked: 2,
      filesTotal: 1,
      filesDone: 0,
      bytesTotal: 10,
      bytesDone: 0,
    });
    expect(reading.map((r) => r.bytesDone)).toContain(4);
    expect(reading.at(-1)).toMatchObject({ filesDone: 1, bytesDone: 10 });
  });

  it('finishes checking unchanged files before reading any new one', async () => {
    const dir = join(tmpDir, 'perform-scan-order');
    await mkdir(dir);
    await writeFile(join(dir, 'z-known.txt'), 'known');
    await performScan(db, [dir], new Date(1000));
    await writeFile(join(dir, 'a-new.txt'), 'new');

    let knownSeenAt = 0;
    await performScan(db, [dir], new Date(5000), {
      hashFn: async (path) => {
        knownSeenAt = findFile(join(dir, 'z-known.txt'))!.lastSeenAt.getTime();
        return hashFile(path);
      },
    });
    expect(knownSeenAt).toBe(5000);
  });

  it('counts unreadable items inside a folder, but not a missing folder itself', async () => {
    const dir = join(tmpDir, 'perform-scan-unreadable');
    await mkdir(dir);
    await writeFile(join(dir, 'blocked.txt'), 'blocked');
    const hashFn = async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    };
    const result = await performScan(db, [dir, join(tmpDir, 'gone')], new Date(), { hashFn });
    expect(result.unreadable).toBe(1);
  });
});

describe('scanAndIndex', () => {
  it('returns zero counts for empty folder list', async () => {
    const result = await scanAndIndex(db, []);
    expect(result.indexed).toBe(0);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(false);
  });

  it('indexes all files in a directory and returns correct count', async () => {
    const dir = join(tmpDir, 'scan-and-index');
    await mkdir(dir);
    await writeFile(join(dir, 'one.txt'), 'one');
    await writeFile(join(dir, 'two.txt'), 'two');
    const result = await scanAndIndex(db, [dir]);
    expect(result.indexed).toBe(2);
    expect(result.removed).toBe(0);
    expect(fileCount()).toBe(2);
  });

  it('removes stale DB entries for files that no longer exist', async () => {
    const dir = join(tmpDir, 'scan-stale');
    await mkdir(dir);
    const stalePath = join(dir, 'stale.txt');
    await writeFile(stalePath, 'stale');
    await scanAndIndex(db, [dir]);
    await rm(stalePath);
    const result = await scanAndIndex(db, [dir]);
    expect(result.removed).toBe(1);
    expect(fileCount()).toBe(0);
  });

  it('scans multiple directories', async () => {
    const dir1 = join(tmpDir, 'multi-scan-1');
    const dir2 = join(tmpDir, 'multi-scan-2');
    await mkdir(dir1);
    await mkdir(dir2);
    await writeFile(join(dir1, 'file1.txt'), 'one');
    await writeFile(join(dir2, 'file2.txt'), 'two');
    const result = await scanAndIndex(db, [dir1, dir2]);
    expect(result.indexed).toBe(2);
    expect(fileCount()).toBe(2);
  });

  it('does not duplicate records on repeated scans', async () => {
    const dir = join(tmpDir, 'scan-repeat');
    await mkdir(dir);
    await writeFile(join(dir, 'stable.txt'), 'stable');
    await scanAndIndex(db, [dir]);
    await scanAndIndex(db, [dir]);
    expect(fileCount()).toBe(1);
  });

  it('returns skipped: true when a scan is already in progress', async () => {
    const dir = join(tmpDir, 'scan-concurrent');
    await mkdir(dir);
    await writeFile(join(dir, 'file.txt'), 'data');
    const [first, second] = await Promise.all([scanAndIndex(db, [dir]), scanAndIndex(db, [dir])]);
    const skippedOne = [first, second].find((r) => r.skipped);
    const ranOne = [first, second].find((r) => !r.skipped);
    expect(skippedOne).toBeDefined();
    expect(ranOne).toBeDefined();
    expect(skippedOne!.indexed).toBe(0);
    expect(ranOne!.indexed).toBeGreaterThanOrEqual(1);
    // The skipped call gets auto-queued (see next test) and re-runs itself
    // right after — drain it before the test ends so it doesn't bleed into
    // the next test's beforeEach wipe.
    await waitFor(() => !isScanning());
  });

  // Regression test for a real bug: adding a second shared folder while the
  // first one's initial scan was still running used to silently drop the
  // second folder — scanAndIndex's mutex just discarded the request instead
  // of remembering it, and periodic rescan (the only other thing that would
  // have picked it up) is disabled by default. The user would see no
  // feedback and the folder's pre-existing files would never get indexed.
  it('queues a request that arrives while a scan is running, and runs it once the current scan finishes', async () => {
    const dir1 = join(tmpDir, 'queue-dir1');
    const dir2 = join(tmpDir, 'queue-dir2');
    await mkdir(dir1);
    await mkdir(dir2);
    await writeFile(join(dir1, 'a.txt'), 'a');
    await writeFile(join(dir2, 'b.txt'), 'b');

    // scanAndIndex sets its `scanning` mutex synchronously before its first
    // await, so by the time this line finishes evaluating, `first` is
    // guaranteed to already be in flight — the very next call is
    // deterministically guaranteed to see scanning === true, no timing
    // races or sleeps needed.
    const first = scanAndIndex(db, [dir1]);
    const second = await scanAndIndex(db, [dir1, dir2]);
    expect(second.skipped).toBe(true);
    expect(isScanning()).toBe(true); // first scan (or its auto-queued follow-up) still running

    await first;
    // The queued [dir1, dir2] request runs automatically once `first`
    // finishes — wait for that follow-up to complete too.
    await waitFor(() => !isScanning());

    expect(findFile(join(dir2, 'b.txt'))).not.toBeNull();
  });

  it('treats a regular file configured as a shared folder as inaccessible', async () => {
    const filePath = join(tmpDir, 'shared-folder-is-file.txt');
    await writeFile(filePath, 'I am a file, not a folder');
    const result = await scanAndIndex(db, [filePath]);
    expect(result.indexed).toBe(0);
    expect(result.skipped).toBe(false);
  });

  it('treats a symlink configured as a shared folder as inaccessible', async () => {
    const realDir = join(tmpDir, 'symlink-target-dir');
    await mkdir(realDir);
    await writeFile(join(realDir, 'inner.txt'), 'content');
    const linkPath = join(tmpDir, 'symlink-shared-folder');
    await symlink(realDir, linkPath);
    const result = await scanAndIndex(db, [linkPath]);
    expect(result.indexed).toBe(0);
    expect(result.skipped).toBe(false);
  });

  it('preserves indexed files when their shared folder is temporarily inaccessible', async () => {
    const dir = join(tmpDir, 'inaccessible-folder');
    await mkdir(dir);
    const filePath = join(dir, 'important.txt');
    await writeFile(filePath, 'important');
    await scanAndIndex(db, [dir]);
    expect(fileCount()).toBe(1);
    await rm(dir, { recursive: true });
    const result = await scanAndIndex(db, [dir]);
    expect(result.removed).toBe(0);
    expect(fileCount()).toBe(1);
  });

  it('preserves indexed files when root folder loses readability after lstat passes', async () => {
    const dir = join(tmpDir, 'perms-gone-readdir');
    await mkdir(dir);
    const filePath = join(dir, 'locked.txt');
    await writeFile(filePath, 'keep me');
    await scanAndIndex(db, [dir]);
    expect(fileCount()).toBe(1);
    await chmod(dir, 0o000);
    try {
      const result = await scanAndIndex(db, [dir]);
      expect(result.removed).toBe(0);
      expect(fileCount()).toBe(1);
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it('preserves indexed files when a subdirectory becomes unreadable mid-scan', async () => {
    const dir = join(tmpDir, 'inaccessible-subdir');
    const subDir = join(dir, 'sub');
    await mkdir(dir);
    await mkdir(subDir);
    const filePath = join(subDir, 'nested.txt');
    await writeFile(filePath, 'keep me');
    await scanAndIndex(db, [dir]);
    expect(fileCount()).toBe(1);
    await chmod(subDir, 0o000);
    try {
      const result = await scanAndIndex(db, [dir]);
      expect(result.removed).toBe(0);
      expect(fileCount()).toBe(1);
    } finally {
      await chmod(subDir, 0o755);
    }
  });

  it('preserves indexed record when a file becomes unreadable during re-indexing', async () => {
    const dir = join(tmpDir, 'file-unreadable-reindex');
    await mkdir(dir);
    const filePath = join(dir, 'secret.txt');
    await writeFile(filePath, 'initial content');
    await scanAndIndex(db, [dir]);
    expect(fileCount()).toBe(1);
    await writeFile(filePath, 'changed content that cannot be read back');
    await chmod(filePath, 0o000);
    try {
      const result = await scanAndIndex(db, [dir]);
      expect(result.removed).toBe(0);
      expect(fileCount()).toBe(1);
    } finally {
      await chmod(filePath, 0o644);
    }
  });

  it('removes stale files from accessible folders even when another folder is inaccessible', async () => {
    const goodDir = join(tmpDir, 'good-folder');
    const badDir = join(tmpDir, 'bad-folder');
    await mkdir(goodDir);
    await mkdir(badDir);
    const goodFile = join(goodDir, 'good.txt');
    const badFile = join(badDir, 'bad.txt');
    await writeFile(goodFile, 'good');
    await writeFile(badFile, 'bad');
    await scanAndIndex(db, [goodDir, badDir]);
    expect(fileCount()).toBe(2);
    await rm(goodFile);
    await rm(badDir, { recursive: true });
    const result = await scanAndIndex(db, [goodDir, badDir]);
    expect(result.removed).toBe(1);
    expect(fileCount()).toBe(1);
    expect(findFile(badFile)).not.toBeNull();
  });

  // scanAndIndex now runs the actual walk/hash/index work in a worker
  // thread (server/scan-worker.ts) rather than inline, so an unexpected
  // error thrown deep in that work has to cross a postMessage boundary
  // to reach the caller. A NUL byte in a path is a reliable way to
  // trigger an error lstat doesn't treat as "just inaccessible"
  // (ENOENT/EACCES/ENOTDIR) — Node/Bun reject it synchronously with
  // ERR_INVALID_ARG_VALUE, which performScan's folder-stat handling
  // re-throws rather than swallowing.
  it('rejects when the scan hits an unexpected error, and releases the scanning mutex', async () => {
    const badFolder = join(tmpDir, 'scan-bad\0folder');
    await expect(scanAndIndex(db, [badFolder])).rejects.toThrow();
    expect(isScanning()).toBe(false);
    // The mutex release must be real, not just isScanning() reporting
    // stale state — prove it by running a normal scan right after.
    const dir = join(tmpDir, 'scan-after-worker-error');
    await mkdir(dir);
    await writeFile(join(dir, 'file.txt'), 'content');
    const result = await scanAndIndex(db, [dir]);
    expect(result.skipped).toBe(false);
    expect(result.indexed).toBe(1);
  });

  // scanAndIndex reuses one worker across scans (spawning a fresh OS
  // thread + reloading its ~2 MB bundle per scan turned out to carry a
  // real one-time cost — see CHANGELOG) rather than spawning one per call.
  // stopScanWorker() tears that cached worker down; this proves scanning
  // still works afterward, i.e. a fresh worker gets spun back up rather
  // than every subsequent scan silently failing.
  it('still scans correctly after stopScanWorker() tears down the cached worker', async () => {
    const dir = join(tmpDir, 'scan-after-worker-stop');
    await mkdir(dir);
    await writeFile(join(dir, 'file.txt'), 'content');

    await scanAndIndex(db, [dir]); // warms the cached worker
    stopScanWorker();

    const result = await scanAndIndex(db, [dir]);
    expect(result.skipped).toBe(false);
    expect(fileCount()).toBe(1);
  });
});

describe('startPeriodicRescan', () => {
  it('returns a no-op stop function when intervalMinutes is 0', () => {
    const stop = startPeriodicRescan(
      db,
      async () => [],
      async () => 0,
    );
    expect(typeof stop).toBe('function');
    stop();
  });

  it('returns a stop function when interval is positive', () => {
    const stop = startPeriodicRescan(
      db,
      async () => [],
      async () => 60,
    );
    expect(typeof stop).toBe('function');
    stop();
  });

  it('calls getFolders after the interval fires', async () => {
    let calls = 0;
    const getFolders = async () => {
      calls++;
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => 40 / 60_000);
    await Bun.sleep(70);
    stop();
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it('stop function prevents further calls', async () => {
    let calls = 0;
    const getFolders = async () => {
      calls++;
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => 30 / 60_000);
    stop();
    await Bun.sleep(60);
    expect(calls).toBe(1);
  });

  it('picks up an updated interval on the next tick', async () => {
    let calls = 0;
    let intervalMs = 200;
    const getFolders = async () => {
      calls++;
      intervalMs = 20;
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => intervalMs / 60_000);
    await Bun.sleep(250);
    stop();
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it('reschedules after getFolders throws', async () => {
    let calls = 0;
    let shouldThrow = true;
    const getFolders = async () => {
      calls++;
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('transient getFolders error');
      }
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => 25 / 60_000);
    await Bun.sleep(100);
    stop();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('does not reschedule quickly when getIntervalMinutes returns a value that would overflow setTimeout', async () => {
    let calls = 0;
    const getFolders = async () => {
      calls++;
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => 35792);
    await Bun.sleep(50);
    stop();
    expect(calls).toBe(1);
  });

  it('does not reschedule quickly when getIntervalMinutes returns NaN', async () => {
    let calls = 0;
    const getFolders = async () => {
      calls++;
      return [];
    };
    const stop = startPeriodicRescan(db, getFolders, async () => NaN);
    await Bun.sleep(50);
    stop();
    expect(calls).toBe(1);
  });
});
