import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { applyMigrations, createDb, prepareDefaultDatabase } from '../db';
import { setEmbeddedAssets } from '../embedded-assets';

describe('applyMigrations with embedded files', () => {
  afterEach(() => setEmbeddedAssets({}));

  it('applies them under their original names, whatever Bun calls the embedded copies', () => {
    const root = mkdtempSync(join(tmpdir(), 'filenet-embedded-'));
    const journal = {
      version: '7',
      dialect: 'sqlite',
      entries: [{ idx: 0, version: '6', when: 1, tag: '0000_first', breakpoints: true }],
    };
    writeFileSync(join(root, '_journal-abc123.json'), JSON.stringify(journal));
    writeFileSync(join(root, '0000_first-def456.sql'), 'CREATE TABLE `FromEmbedded` (`id` text);');
    setEmbeddedAssets({
      'drizzle/migrations/meta/_journal.json': join(root, '_journal-abc123.json'),
      'drizzle/migrations/0000_first.sql': join(root, '0000_first-def456.sql'),
    });
    const db = createDb(':memory:');

    applyMigrations(db);

    const tables = db.$client.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables).toContainEqual({ name: 'FromEmbedded' });
    db.$client.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe('prepareDefaultDatabase', () => {
  let root: string;
  let importFrom: string;
  let path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'filenet-import-'));
    importFrom = join(root, 'old', 'data', 'filenet.db');
    path = join(root, 'new', 'Filenet', 'filenet.db');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('copies everything, including writes still in the log, and keeps the original', () => {
    const old = createDb(importFrom);
    old.$client.exec("CREATE TABLE T (v text); INSERT INTO T VALUES ('kept')");
    expect(existsSync(`${importFrom}-wal`)).toBe(true); // not yet in the main file
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    expect(prepareDefaultDatabase({ path, importFrom })).toBe(path);
    logSpy.mockRestore();

    const copy = createDb(path);
    expect(copy.$client.query('SELECT v FROM T').all()).toEqual([{ v: 'kept' }]);
    expect(old.$client.query('SELECT v FROM T').all()).toEqual([{ v: 'kept' }]);
    copy.$client.close();
    old.$client.close();
    expect(existsSync(`${path}.importing`)).toBe(false);
  });

  it('keeps using the old database in place if it cannot be copied', () => {
    mkdirSync(dirname(importFrom), { recursive: true });
    writeFileSync(importFrom, 'not a database'.repeat(200));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(prepareDefaultDatabase({ path, importFrom })).toBe(importFrom);

    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
    expect(existsSync(path)).toBe(false);
  });

  it('does nothing when there is nothing to import', () => {
    expect(prepareDefaultDatabase({ path, importFrom: null })).toBe(path);
    expect(existsSync(path)).toBe(false);
  });
});

describe('createDb', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('creates missing parent directories for the database path', () => {
    const root = mkdtempSync(join(tmpdir(), 'filenet-db-'));
    tmpDirs.push(root);
    const dbPath = join(root, 'nested', 'deep', 'filenet.db');

    const db = createDb(dbPath);
    db.$client.close();

    expect(existsSync(dbPath)).toBe(true);
  });

  it('sets a non-zero busy_timeout', () => {
    const root = mkdtempSync(join(tmpdir(), 'filenet-db-'));
    tmpDirs.push(root);
    const db = createDb(join(root, 'filenet.db'));

    const { timeout } = db.$client.query('PRAGMA busy_timeout;').get() as { timeout: number };
    db.$client.close();

    expect(timeout).toBeGreaterThan(0);
  });

  // Regression test for a real production failure: scanning a large library
  // (server/scan-worker.ts) holds the write lock on its own connection to
  // this file for the duration of each file's write; the main thread's
  // periodic reconnect tick (server/reconnect.ts) reads from a *different*
  // connection to the same file and got SQLiteError: database is locked
  // (SQLITE_BUSY) immediately -- SQLite's default busy_timeout is 0, so any
  // momentary lock contention between separate connections fails instantly
  // instead of briefly waiting. Verified against a real background thread
  // (not same-thread timing tricks, which can't reproduce this: a
  // synchronous busy-wait on one thread blocks the whole process, so a
  // same-thread "writer" releasing its lock on a timer never gets a chance
  // to run while the "reader" is blocked waiting on it).
  it('waits out a write lock held by another connection instead of failing immediately', async () => {
    const root = mkdtempSync(join(tmpdir(), 'filenet-db-'));
    tmpDirs.push(root);
    const dbPath = join(root, 'filenet.db');

    const worker = new Worker(join(import.meta.dir, 'busy-writer-worker.ts'));
    try {
      const holdMs = 1500;
      await new Promise<void>((resolve) => {
        worker.onmessage = (event) => {
          if (event.data === 'locked') resolve();
        };
        worker.postMessage({ path: dbPath, holdMs });
      });
      // Give the writer a moment to be genuinely holding the lock before
      // this connection even opens.
      await Bun.sleep(100);

      const reader = createDb(dbPath);
      const t0 = Date.now();
      reader.$client.exec("INSERT INTO busy_test (v) VALUES ('from reader')"); // succeeds only if it waited
      const elapsedMs = Date.now() - t0;
      reader.$client.close();

      // Proves it actually waited for the writer (~1500ms), rather than
      // the table just not existing yet or some other pass-through.
      expect(elapsedMs).toBeGreaterThan(holdMs - 200);
    } finally {
      worker.terminate();
    }
  });
});
