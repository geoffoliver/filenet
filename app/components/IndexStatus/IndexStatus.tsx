'use client';

import { useEffect, useState } from 'react';

import {
  type IndexStatus as Status,
  formatBytes,
  formatCount,
  formatEta,
  formatSpeed,
  formatTimeAgo,
  getIndexStatus,
} from '../../lib/api';

import styles from './IndexStatus.module.css';

const ACTIVE_POLL_MS = 1000;
const IDLE_POLL_MS = 3000;

function Progress({ status }: { status: Status }) {
  if (status.phase === 'checking' || status.filesTotal === 0) {
    return (
      <p className={styles.headline}>
        <span>Checking your files…</span>
        <span className={styles.count}>{formatCount(status.filesChecked)} checked</span>
      </p>
    );
  }

  // By bytes, not files: one movie can take as long as thousands of songs.
  const pct =
    status.bytesTotal > 0
      ? Math.min(100, Math.floor((status.bytesDone / status.bytesTotal) * 100))
      : 100;
  const details = [
    `${formatBytes(status.bytesDone)} of ${formatBytes(status.bytesTotal)}`,
    status.speedBps > 0 && formatSpeed(status.speedBps),
    status.etaSeconds && `about ${formatEta(status.etaSeconds)} left`,
  ].filter(Boolean);

  return (
    <>
      <p className={styles.headline}>
        <span>Indexing your files</span>
        <span className={styles.count}>
          {formatCount(status.filesDone)} of {formatCount(status.filesTotal)} new or changed
        </span>
      </p>
      <div
        className={styles.track}
        role="progressbar"
        aria-label="Indexing progress"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={styles.fill} style={{ width: `${pct}%` }} />
      </div>
      <p className={styles.detail}>{details.join(' · ')}</p>
      {status.currentFile && (
        <p className={`${styles.detail} ${styles.current}`} title={status.currentFile}>
          Now: {status.currentFile}
        </p>
      )}
    </>
  );
}

function Idle({ status }: { status: Status }) {
  const parts = [`${formatCount(status.indexedFiles)} files`];
  if (status.lastCompletedAt) parts.push(`last scanned ${formatTimeAgo(status.lastCompletedAt)}`);
  const upToDate = !status.error && status.lastCompletedAt && !status.unavailableFolders.length;
  return (
    <p className={styles.headline}>
      <span>
        {upToDate && <span className={styles.ok}>✓ Up to date · </span>}
        {parts.join(' · ')}
      </span>
    </p>
  );
}

// What the indexer is doing with the shared folders. Renders nothing until
// there's at least one, or if the status can't be loaded.
export default function IndexStatus() {
  const [status, setStatus] = useState<Status | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      const next = await getIndexStatus().catch(() => null);
      if (!active) return;
      setStatus(next);
      timer = setTimeout(poll, next?.scanning ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    }
    poll();

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  if (!status || status.folderCount === 0) return null;

  return (
    <section className={styles.panel} aria-label="File indexing status">
      {status.scanning ? <Progress status={status} /> : <Idle status={status} />}
      {status.unavailableFolders.map((folder) => (
        <p key={folder} className={styles.warning}>
          Can’t find <span className={styles.path}>{folder}</span>. If it’s on an external drive,
          plug it back in. Its files stay in your index.
        </p>
      ))}
      {!status.scanning && status.unreadable > 0 && (
        <p className={styles.warning}>
          {formatCount(status.unreadable)} {status.unreadable === 1 ? 'item' : 'items'} couldn’t be
          read. Check that Filenet has permission to open everything in your shared folders.
        </p>
      )}
      {!status.scanning && status.error && (
        <p className={styles.warning}>The last scan stopped early: {status.error}</p>
      )}
    </section>
  );
}
