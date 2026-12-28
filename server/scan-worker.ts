import { cpus } from 'node:os';

import { type ScanWorkerRequest, type ScanWorkerResponse, performScan } from './indexer';
import { HashWorkerPool } from './hash-pool';
import type { ScanProgress } from './scan-status';
import { createDb } from './db';

// Runs the actual scanAndIndex work (see server/indexer.ts) on a thread
// separate from the one serving the HTTP/UI, so a scan over a large shared
// library no longer makes the whole app unresponsive while it runs. File
// hashing — the part of a scan that dominates for large files — is further
// spread across a small pool of hash-worker threads (server/hash-pool.ts)
// so multiple files hash concurrently across cores instead of one at a
// time on this thread.

const PROGRESS_LOG_INTERVAL = 500;
// How often progress is passed on for display. Files finish far faster than
// this during the checking pass.
const PROGRESS_REPORT_MS = 500;
// Inherited from the parent process by default (see WorkerOptions.env);
// set SCAN_LOG=1 when starting the server to see scan progress in the logs.
const scanLogEnabled = !!process.env.SCAN_LOG;

// Leaves at least one core for the main thread (HTTP/UI) and this worker's
// own directory-walk/metadata/DB-write orchestration. Capped rather than
// using every available core: I/O bandwidth to a single disk becomes the
// bottleneck well before very high hash-worker counts would help further,
// and each additional worker is a whole OS thread plus its own ~2 MB
// bundle load.
const HASH_POOL_SIZE = Math.max(1, Math.min(8, cpus().length - 1));

// Reused across scans for the same reason server/indexer.ts caches the
// scan worker itself: spinning up fresh worker threads on every scan
// carries a real one-time cost.
let hashPool: HashWorkerPool | null = null;
function getHashPool(): HashWorkerPool {
  if (!hashPool) {
    hashPool = new HashWorkerPool(HASH_POOL_SIZE, import.meta.dir);
  }
  return hashPool;
}

self.onmessage = async (event: MessageEvent<ScanWorkerRequest>) => {
  const { dbPath, folders, scanStartMs } = event.data;
  const scanStart = new Date(scanStartMs);
  const db = createDb(dbPath);
  const startedAt = Date.now();
  const pool = getHashPool();
  let latest: ScanProgress | null = null;
  const reportTimer = setInterval(() => {
    if (!latest) return;
    const response: ScanWorkerResponse = { type: 'progress', progress: latest };
    postMessage(response);
    latest = null;
  }, PROGRESS_REPORT_MS);
  let logged = 0;
  try {
    if (scanLogEnabled) {
      console.log(`[scan] starting: ${folders.length} folder(s), ${pool.size} hash worker(s)`);
    }
    const { indexed, removed, unreadable } = await performScan(db, folders, scanStart, {
      hashFn: pool.hash,
      concurrency: pool.size,
      onProgress: (progress) => {
        latest = progress;
        if (scanLogEnabled && progress.filesDone >= logged + PROGRESS_LOG_INTERVAL) {
          logged = progress.filesDone;
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
          console.log(
            `[scan] ${logged} of ${progress.filesTotal} new or changed files read (${elapsedSec}s elapsed)`,
          );
        }
      },
    });
    if (scanLogEnabled) {
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`[scan] done: ${indexed} indexed, ${removed} removed (${elapsedSec}s)`);
    }
    const response: ScanWorkerResponse = { type: 'done', indexed, removed, unreadable };
    postMessage(response);
  } catch (err) {
    if (scanLogEnabled) {
      console.error('[scan] failed:', err);
    }
    const response: ScanWorkerResponse = {
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
    postMessage(response);
  } finally {
    clearInterval(reportTimer);
    db.$client.close();
  }
};
