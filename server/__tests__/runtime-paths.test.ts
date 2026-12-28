import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  defaultDatabasePath,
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

describe('defaultDatabasePath', () => {
  const home = join('/home', 'geoff');
  const pathFor = (platform: NodeJS.Platform, env = {}, cwd = '/anywhere') =>
    defaultDatabasePath({ compiled: true, cwd, home, platform, env });

  it('uses ./data when running from source', () => {
    expect(defaultDatabasePath({ compiled: false, cwd: '/repo', home })).toBe(
      join('/repo', 'data', 'filenet.db'),
    );
  });

  it('uses the standard per-user folder on each platform', () => {
    const inHome = (...parts: string[]) => join(home, ...parts, 'filenet.db');
    expect(pathFor('darwin')).toBe(inHome('Library', 'Application Support', 'Filenet'));
    expect(pathFor('linux')).toBe(inHome('.local', 'share', 'filenet'));
    expect(pathFor('linux', { XDG_DATA_HOME: '/xdg' })).toBe(join('/xdg', 'filenet', 'filenet.db'));
    expect(pathFor('win32')).toBe(inHome('AppData', 'Local', 'Filenet'));
    expect(pathFor('win32', { LOCALAPPDATA: '/local' })).toBe(
      join('/local', 'Filenet', 'filenet.db'),
    );
  });

  it('does not depend on the folder the app was launched from', () => {
    expect(pathFor('darwin', {}, home)).toBe(pathFor('darwin', {}, '/'));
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
