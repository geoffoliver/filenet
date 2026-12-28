import { describe, expect, it } from 'bun:test';

import { type ScanProgress, ScanStatusTracker } from '../scan-status';

const READING: ScanProgress = {
  phase: 'reading',
  filesChecked: 10,
  filesTotal: 4,
  filesDone: 1,
  bytesTotal: 10_000,
  bytesDone: 0,
  currentFile: '/media/a.mkv',
};

describe('ScanStatusTracker', () => {
  it('works out speed and time left from recent progress', () => {
    let now = 0;
    const tracker = new ScanStatusTracker(() => now);
    tracker.start();
    tracker.update(READING);
    expect(tracker.get()).toMatchObject({ scanning: true, speedBps: 0, etaSeconds: null });

    now = 2000;
    tracker.update({ ...READING, bytesDone: 2000 });
    expect(tracker.get()).toMatchObject({ speedBps: 1000, etaSeconds: 8 });
  });

  it('forgets old speeds, so the estimate follows the current one', () => {
    let now = 0;
    const tracker = new ScanStatusTracker(() => now);
    tracker.start();
    tracker.update(READING);
    now = 60_000;
    tracker.update({ ...READING, bytesDone: 6000 });
    now = 61_000;
    tracker.update({ ...READING, bytesDone: 6500 });
    expect(tracker.get().speedBps).toBe(500);
  });

  it('clears progress and records the time when a scan finishes', () => {
    const tracker = new ScanStatusTracker(() => 0);
    tracker.start();
    tracker.update(READING);
    tracker.finish(3);
    expect(tracker.get()).toMatchObject({
      scanning: false,
      filesTotal: 0,
      currentFile: null,
      unreadable: 3,
      lastCompletedAt: '1970-01-01T00:00:00.000Z',
    });
  });

  it('keeps the last completed time after a failure, and clears the error on the next success', () => {
    const tracker = new ScanStatusTracker(() => 0);
    tracker.start();
    tracker.finish(0);
    tracker.start();
    tracker.fail('disk on fire');
    expect(tracker.get()).toMatchObject({ scanning: false, error: 'disk on fire' });
    expect(tracker.get().lastCompletedAt).not.toBeNull();
    tracker.start();
    tracker.finish(0);
    expect(tracker.get().error).toBeNull();
  });
});
