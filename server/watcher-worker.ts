import {
  type FileWatcherHandle,
  type FileWatcherOptions,
  runFileWatcherInProcess,
} from './watcher';
import { createDb } from './db';

// Runs the real file watcher (server/watcher.ts's runFileWatcherInProcess)
// on a thread separate from the one serving the HTTP/UI, so hashing and
// indexing changed files never makes the app unresponsive.

export interface WatcherWorkerInitMessage {
  type: 'init';
  dbPath: string;
  folders: string[];
  options?: FileWatcherOptions;
}

export interface WatcherWorkerSyncMessage {
  type: 'sync';
  folders: string[];
}

export interface WatcherWorkerStopMessage {
  type: 'stop';
}

export type WatcherWorkerMessage =
  | WatcherWorkerInitMessage
  | WatcherWorkerSyncMessage
  | WatcherWorkerStopMessage;

export interface WatcherWorkerResponse {
  type: 'rescan-needed';
}

let handle: FileWatcherHandle | null = null;

self.onmessage = (event: MessageEvent<WatcherWorkerMessage>) => {
  const msg = event.data;
  if (msg.type === 'init') {
    const db = createDb(msg.dbPath);
    handle = runFileWatcherInProcess(db, msg.folders, msg.options, {
      onRescanNeeded: () => {
        const response: WatcherWorkerResponse = { type: 'rescan-needed' };
        postMessage(response);
      },
    });
  } else if (msg.type === 'sync') {
    handle?.syncFolders(msg.folders);
  } else if (msg.type === 'stop') {
    handle?.stop();
    handle = null;
  }
};
