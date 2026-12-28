import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

import * as schema from './schema';
import {
  type DatabaseLocation,
  defaultDatabaseLocation,
  isCompiledBinary,
  resolveAssetPath,
} from './runtime-paths';
import { embeddedAssetsUnder } from './embedded-assets';

export type Db = ReturnType<typeof createDb>;

// Brings an older version's database over to the standard location, if there
// is one to bring, and returns the path to open. The original is left where
// it was. If it can't be copied, keep using it in place: starting with an
// empty database would look like losing everything.
export function prepareDefaultDatabase({ path, importFrom }: DatabaseLocation): string {
  if (!importFrom) return path;
  const partial = `${path}.importing`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(partial, { force: true });
    // Not a file copy: this includes writes still in the write-ahead log.
    const source = new Database(importFrom);
    try {
      source.exec('PRAGMA busy_timeout=5000;');
      source.query('VACUUM INTO ?').run(partial);
    } finally {
      source.close();
    }
    renameSync(partial, path);
    console.log(`Copied your existing data from ${importFrom} to ${path}`);
    console.log('The old copy is no longer used and can be deleted.');
    return path;
  } catch (err) {
    console.error(`Could not copy ${importFrom} to ${path}, using it where it is:`, err);
    return importFrom;
  }
}

export function createDb(path?: string): ReturnType<typeof drizzle<typeof schema>> {
  const raw =
    path ??
    process.env.DATABASE_URL ??
    prepareDefaultDatabase(
      defaultDatabaseLocation({
        compiled: isCompiledBinary(import.meta.dir),
        cwd: process.cwd(),
        installDir: dirname(process.execPath),
      }),
    );
  const dbPath = raw.startsWith('file:') ? raw.slice(5) : raw;
  // `{ create: true }` below only creates the database file itself, not
  // missing parent directories — without this, a fresh standalone binary
  // (which ships with no data/ folder) fails with SQLITE_CANTOPEN on first
  // run.
  mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath, { create: true });
  sqlite.exec('PRAGMA journal_mode=WAL;');
  sqlite.exec('PRAGMA foreign_keys=ON;');
  // Every scan/watcher worker (server/scan-worker.ts, server/watcher-worker.ts)
  // opens its own connection to this same file, alongside the main thread's —
  // WAL mode allows concurrent readers, but still only one writer at a time.
  // Without this, a connection that loses that race gets SQLITE_BUSY
  // immediately (SQLite's default busy_timeout is 0) instead of briefly
  // waiting for the lock to clear, which is a real failure observed in
  // production: a large library scan holding the write lock caused the main
  // thread's periodic reconnect tick's read to fail instantly. 5s comfortably
  // covers a single write transaction (each is one file's worth of work).
  sqlite.exec('PRAGMA busy_timeout=5000;');
  return drizzle(sqlite, { schema });
}

export function applyMigrations(db: Db): void {
  const embedded = embeddedAssetsUnder('drizzle/migrations/');
  if (embedded.size === 0) {
    migrate(db, { migrationsFolder: resolveAssetPath('drizzle/migrations', import.meta.dir) });
    return;
  }
  // Drizzle only reads migrations from a real folder with their original
  // names, so a compiled executable unpacks its own copy for the moment it
  // takes to apply them.
  const migrationsFolder = mkdtempSync(join(tmpdir(), 'filenet-migrations-'));
  try {
    for (const [name, embeddedPath] of embedded) {
      const target = join(migrationsFolder, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(embeddedPath));
    }
    migrate(db, { migrationsFolder });
  } finally {
    rmSync(migrationsFolder, { recursive: true, force: true });
  }
}
