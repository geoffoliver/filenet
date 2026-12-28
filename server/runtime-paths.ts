import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Resolves an asset at the repo root (migrations, the exported UI) relative
 * to the calling module. Only meaningful when running from source; compiled
 * executables carry these files inside them (see embedded-assets.ts).
 */
export function resolveAssetPath(repoRootRelativePath: string, callerDir: string): string {
  return join(callerDir, '..', repoRootRelativePath);
}

/**
 * True when running as a `bun build --compile` executable rather than from
 * source. There, `import.meta.dir` is a synthetic path inside the binary, so
 * the repo's package.json is never found next to it.
 */
export function isCompiledBinary(callerDir: string): boolean {
  return !existsSync(join(callerDir, '..', 'package.json'));
}

/**
 * Resolves the file handed to `new Worker(...)` for one of this app's
 * background workers.
 *
 * - From source: `server/<name>.ts`, next to this module.
 * - Compiled: each worker is an extra entry point embedded in the executable
 *   (see scripts/build-binaries.sh). Bun names it after its *output* —
 *   `.js`, not `.ts` — relative to the entry points' common folder, which is
 *   `server/`, so it sits directly beside the caller. Asking for `.ts` or
 *   `server/<name>.js` fails with ModuleNotFound.
 */
export function resolveWorkerPath(name: string, callerDir: string): string {
  const source = join(callerDir, `${name}.ts`);
  if (existsSync(source)) return source;
  return join(callerDir, `${name}.js`);
}

export interface DatabasePathContext {
  compiled: boolean;
  cwd: string;
  /** Folder containing the executable. */
  installDir: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  home?: string;
}

function userDataDir(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  home: string,
): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Filenet');
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Filenet');
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'filenet');
}

// When a database was last written. Recent writes may still be in the
// write-ahead log, with the main file untouched. Null if there isn't one.
function lastWritten(dbPath: string): number | null {
  const main = statSync(dbPath, { throwIfNoEntry: false });
  if (!main) return null;
  const wal = statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
  return Math.max(main.mtimeMs, wal?.mtimeMs ?? 0);
}

export interface DatabaseLocation {
  path: string;
  /** A database from an older version that should be copied to `path` first. */
  importFrom: string | null;
}

/**
 * Where the database lives when DATABASE_URL isn't set: the platform's
 * standard per-user data folder.
 *
 * Up to 0.2.10 it was `data/` in whatever folder the app was launched from,
 * so double-clicking it (which starts in the home folder) and running it
 * from a terminal silently used two different databases. The first launch
 * without a per-user database brings over the most recently used of those,
 * looking in all the usual places however the app was launched.
 */
export function defaultDatabaseLocation(context: DatabasePathContext): DatabaseLocation {
  const { compiled, cwd, installDir } = context;
  const { platform = process.platform, env = process.env, home = homedir() } = context;
  if (!compiled) return { path: join(cwd, 'data', 'filenet.db'), importFrom: null };

  const path = join(userDataDir(platform, env, home), 'filenet.db');
  if (existsSync(path)) return { path, importFrom: null };

  let newest: { path: string; written: number } | null = null;
  for (const folder of [installDir, home, cwd]) {
    const candidate = join(folder, 'data', 'filenet.db');
    const written = lastWritten(candidate);
    if (written !== null && (!newest || written > newest.written)) {
      newest = { path: candidate, written };
    }
  }
  return { path, importFrom: newest?.path ?? null };
}
