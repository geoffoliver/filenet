import { existsSync } from 'node:fs';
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

/**
 * Where the database lives when DATABASE_URL isn't set: the platform's
 * standard per-user data folder, or `./data` when running from source. The
 * launch folder must not matter for an executable: double-clicking it and
 * running it from a terminal start it in different places.
 */
export function defaultDatabasePath(context: DatabasePathContext): string {
  const { platform = process.platform, env = process.env, home = homedir() } = context;
  if (!context.compiled) return join(context.cwd, 'data', 'filenet.db');
  return join(userDataDir(platform, env, home), 'filenet.db');
}
