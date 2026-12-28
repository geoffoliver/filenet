import {
  type FileWatcherHandle,
  type FileWatcherOptions,
  runFileWatcherInProcess,
} from './watcher';
import type { NativeWatchCallback, NativeWatchEvent } from './native-watcher';
import { createDb } from './db';

// Runs the real file watcher (server/watcher.ts's runFileWatcherInProcess)
// on a thread separate from the one serving the HTTP/UI, so hashing and
// indexing changed files never makes the app unresponsive.
//
// The native addon itself stays on the main thread, which passes its events
// here: its own background threads outlive a terminated worker, and calling
// back into one crashes the whole process (seen on macOS and Linux).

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

export interface WatcherWorkerSubscribedMessage {
  type: 'subscribed';
  id: number;
  error?: string;
}

export interface WatcherWorkerEventsMessage {
  type: 'events';
  id: number;
  error?: string;
  events: NativeWatchEvent[];
}

export type WatcherWorkerMessage =
  | WatcherWorkerInitMessage
  | WatcherWorkerSyncMessage
  | WatcherWorkerStopMessage
  | WatcherWorkerSubscribedMessage
  | WatcherWorkerEventsMessage;

export type WatcherWorkerResponse =
  | { type: 'rescan-needed' }
  | { type: 'subscribe'; id: number; dir: string }
  | { type: 'unsubscribe'; id: number };

interface Subscription {
  callback: NativeWatchCallback;
  resolve: () => void;
  reject: (err: Error) => void;
}

const subscriptions = new Map<number, Subscription>();
let nextId = 0;
let handle: FileWatcherHandle | null = null;

function send(response: WatcherWorkerResponse): void {
  postMessage(response);
}

async function subscribeOnMainThread(
  dir: string,
  callback: NativeWatchCallback,
): Promise<() => Promise<void>> {
  const id = nextId++;
  try {
    await new Promise<void>((resolve, reject) => {
      subscriptions.set(id, { callback, resolve, reject });
      send({ type: 'subscribe', id, dir });
    });
  } catch (err) {
    subscriptions.delete(id);
    throw err;
  }
  return async () => {
    subscriptions.delete(id);
    send({ type: 'unsubscribe', id });
  };
}

self.onmessage = (event: MessageEvent<WatcherWorkerMessage>) => {
  const msg = event.data;
  if (msg.type === 'init') {
    const db = createDb(msg.dbPath);
    handle = runFileWatcherInProcess(db, msg.folders, msg.options, {
      onRescanNeeded: () => send({ type: 'rescan-needed' }),
      subscribe: subscribeOnMainThread,
    });
  } else if (msg.type === 'sync') {
    handle?.syncFolders(msg.folders);
  } else if (msg.type === 'subscribed') {
    const subscription = subscriptions.get(msg.id);
    if (msg.error === undefined) subscription?.resolve();
    else subscription?.reject(new Error(msg.error));
  } else if (msg.type === 'events') {
    const err = msg.error === undefined ? null : new Error(msg.error);
    subscriptions.get(msg.id)?.callback(err, msg.events);
  } else if (msg.type === 'stop') {
    handle?.stop();
    handle = null;
  }
};
