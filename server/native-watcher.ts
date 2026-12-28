// Thin wrapper over the @parcel/watcher native bindings: one OS-level
// subscription per folder tree (FSEvents on macOS, ReadDirectoryChangesW on
// Windows, inotify on Linux) instead of one watch per file.
//
// The per-platform packages are required directly, with literal names,
// rather than through @parcel/watcher's own index.js: that picks its
// package name at runtime, which `bun build --compile` can't follow. Bun
// inlines process.platform/arch for the compile target, so each executable
// embeds only its own addon.

export interface NativeWatchEvent {
  type: 'create' | 'update' | 'delete';
  path: string;
}

export type NativeWatchCallback = (err: Error | null, events: NativeWatchEvent[]) => void;

export type Subscribe = (dir: string, callback: NativeWatchCallback) => Promise<Unsubscribe>;
export type Unsubscribe = () => Promise<void>;

interface NativeBinding {
  subscribe(dir: string, callback: NativeWatchCallback, options: object): Promise<void>;
  unsubscribe(dir: string, callback: NativeWatchCallback, options: object): Promise<void>;
}

/* eslint-disable @typescript-eslint/no-require-imports */
function loadBinding(): NativeBinding {
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return require('@parcel/watcher-darwin-arm64');
  } else if (process.platform === 'darwin' && process.arch === 'x64') {
    return require('@parcel/watcher-darwin-x64');
  } else if (process.platform === 'linux' && process.arch === 'arm64') {
    return require('@parcel/watcher-linux-arm64-glibc');
  } else if (process.platform === 'linux' && process.arch === 'x64') {
    return require('@parcel/watcher-linux-x64-glibc');
  } else if (process.platform === 'win32' && process.arch === 'x64') {
    return require('@parcel/watcher-win32-x64');
  }
  throw new Error(`File watching is not supported on ${process.platform}/${process.arch}`);
}
/* eslint-enable @typescript-eslint/no-require-imports */

let binding: NativeBinding | null = null;

export const subscribe: Subscribe = async (dir, callback) => {
  binding ??= loadBinding();
  const native = binding;
  await native.subscribe(dir, callback, {});
  return () => native.unsubscribe(dir, callback, {});
};
