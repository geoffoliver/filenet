import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  type DatabasePathContext,
  defaultDatabaseLocation,
  isCompiledBinary,
  resolveAssetPath,
  resolveWorkerPath,
} from '../runtime-paths';

describe('resolveAssetPath', () => {
  it('resolves relative to the repo root', () => {
    expect(resolveAssetPath('drizzle/migrations', join('/repo', 'server'))).toBe(
      join('/repo', 'drizzle', 'migrations'),
    );
  });
});

describe('defaultDatabaseLocation', () => {
  let root: string;
  let context: DatabasePathContext;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'filenet-dbpath-'));
    context = {
      compiled: true,
      cwd: join(root, 'launch'),
      installDir: join(root, 'install'),
      home: join(root, 'home'),
      platform: 'darwin',
      env: {},
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function makeDb(dir: string, name: string, writtenAt: number): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, '');
    utimesSync(path, writtenAt, writtenAt);
    return path;
  }

  const userPath = () =>
    join(context.home ?? '', 'Library', 'Application Support', 'Filenet', 'filenet.db');

  it('uses ./data when running from source, whatever else exists', () => {
    makeDb(join(context.installDir, 'data'), 'filenet.db', 2000);
    expect(defaultDatabaseLocation({ ...context, compiled: false })).toEqual({
      path: join(context.cwd, 'data', 'filenet.db'),
      importFrom: null,
    });
  });

  it('uses the standard per-user folder on each platform', () => {
    const { home = '' } = context;
    const pathFor = (platform: NodeJS.Platform, env = {}) =>
      defaultDatabaseLocation({ ...context, platform, env }).path;

    expect(pathFor('darwin')).toBe(userPath());
    expect(pathFor('linux')).toBe(join(home, '.local', 'share', 'filenet', 'filenet.db'));
    expect(pathFor('linux', { XDG_DATA_HOME: '/xdg' })).toBe(join('/xdg', 'filenet', 'filenet.db'));
    expect(pathFor('win32')).toBe(join(home, 'AppData', 'Local', 'Filenet', 'filenet.db'));
    expect(pathFor('win32', { LOCALAPPDATA: '/local' })).toBe(
      join('/local', 'Filenet', 'filenet.db'),
    );
  });

  it('imports nothing for a brand new install', () => {
    expect(defaultDatabaseLocation(context).importFrom).toBeNull();
  });

  it('imports the most recently used old database however the app is launched', () => {
    const { home = '', installDir } = context;
    makeDb(join(installDir, 'data'), 'filenet.db', 1000);
    const real = makeDb(join(home, 'data'), 'filenet.db', 2000);

    for (const cwd of [home, installDir, '/']) {
      expect(defaultDatabaseLocation({ ...context, cwd })).toEqual({
        path: userPath(),
        importFrom: real,
      });
    }
  });

  it('counts writes that are still in the write-ahead log', () => {
    const { home = '', installDir } = context;
    const beside = makeDb(join(installDir, 'data'), 'filenet.db', 1000);
    makeDb(join(installDir, 'data'), 'filenet.db-wal', 3000);
    makeDb(join(home, 'data'), 'filenet.db', 2000);

    expect(defaultDatabaseLocation(context).importFrom).toBe(beside);
  });

  it('finds an old database in the launch folder', () => {
    const path = makeDb(join(context.cwd, 'data'), 'filenet.db', 1000);
    expect(defaultDatabaseLocation(context).importFrom).toBe(path);
  });

  it('never imports over an existing per-user database', () => {
    makeDb(join(context.cwd, 'data'), 'filenet.db', 5000);
    makeDb(join(userPath(), '..'), 'filenet.db', 1000);
    expect(defaultDatabaseLocation(context)).toEqual({ path: userPath(), importFrom: null });
  });
});

describe('isCompiledBinary', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('returns false when running from source (package.json present at repo root)', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'filenet-binmode-'));
    tmpDirs.push(repoRoot);
    const serverDir = join(repoRoot, 'server');
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(repoRoot, 'package.json'), '{}');

    expect(isCompiledBinary(serverDir)).toBe(false);
  });

  it('returns true when no package.json exists next to the caller (compiled binary)', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'filenet-binmode-'));
    tmpDirs.push(repoRoot);
    const serverDir = join(repoRoot, 'server');
    mkdirSync(serverDir, { recursive: true });
    // No package.json written — simulates the synthetic import.meta.dir
    // inside a `bun build --compile` binary.

    expect(isCompiledBinary(serverDir)).toBe(true);
  });
});

describe('resolveWorkerPath', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('resolves to the sibling .ts source file when running from source', () => {
    const serverDir = mkdtempSync(join(tmpdir(), 'filenet-worker-src-'));
    tmpDirs.push(serverDir);
    writeFileSync(join(serverDir, 'scan-worker.ts'), '');

    const resolved = resolveWorkerPath('scan-worker', serverDir);

    expect(resolved).toBe(join(serverDir, 'scan-worker.ts'));
  });

  it('resolves to the embedded .js sibling when the .ts source does not exist', () => {
    const embeddedDir = join('/$bunfs', 'root');
    expect(resolveWorkerPath('scan-worker', embeddedDir)).toBe(join(embeddedDir, 'scan-worker.js'));
  });

  it('resolves a differently-named worker independently', () => {
    const serverDir = mkdtempSync(join(tmpdir(), 'filenet-worker-src-'));
    tmpDirs.push(serverDir);
    writeFileSync(join(serverDir, 'watcher-worker.ts'), '');

    const resolved = resolveWorkerPath('watcher-worker', serverDir);

    expect(resolved).toBe(join(serverDir, 'watcher-worker.ts'));
  });
});
