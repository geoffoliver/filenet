// What the current (or last) scan of the shared folders is doing, for
// GET /api/index-status. server/indexer.ts feeds it from the scan worker's
// progress messages.

export interface ScanProgress {
  /** `checking`: comparing the disk with the index. `reading`: hashing what's new or changed. */
  phase: 'checking' | 'reading';
  filesChecked: number;
  // New or changed files only; these are what take the time.
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  currentFile: string | null;
}

export interface ScanStatus extends ScanProgress {
  scanning: boolean;
  speedBps: number;
  etaSeconds: number | null;
  lastCompletedAt: string | null;
  /** Files and folders the last completed scan had no permission to read. */
  unreadable: number;
  error: string | null;
}

const SPEED_WINDOW_MS = 15_000;

const NO_PROGRESS: ScanProgress = {
  phase: 'checking',
  filesChecked: 0,
  filesTotal: 0,
  filesDone: 0,
  bytesTotal: 0,
  bytesDone: 0,
  currentFile: null,
};

export class ScanStatusTracker {
  private scanning = false;
  private progress = NO_PROGRESS;
  private samples: { at: number; bytes: number }[] = [];
  private lastCompletedAt: string | null = null;
  private unreadable = 0;
  private error: string | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  start(): void {
    this.scanning = true;
    this.progress = NO_PROGRESS;
    this.samples = [];
  }

  update(progress: ScanProgress): void {
    this.progress = progress;
    if (progress.phase !== 'reading') return;
    const at = this.now();
    this.samples.push({ at, bytes: progress.bytesDone });
    while (this.samples.length > 2 && at - this.samples[0].at > SPEED_WINDOW_MS) {
      this.samples.shift();
    }
  }

  finish(unreadable: number): void {
    this.scanning = false;
    this.progress = NO_PROGRESS;
    this.unreadable = unreadable;
    this.error = null;
    this.lastCompletedAt = new Date(this.now()).toISOString();
  }

  fail(message: string): void {
    this.scanning = false;
    this.progress = NO_PROGRESS;
    this.error = message;
  }

  get(): ScanStatus {
    const speedBps = this.speed();
    const remaining = this.progress.bytesTotal - this.progress.bytesDone;
    return {
      ...this.progress,
      scanning: this.scanning,
      speedBps,
      etaSeconds: this.scanning && speedBps > 0 ? Math.ceil(remaining / speedBps) : null,
      lastCompletedAt: this.lastCompletedAt,
      unreadable: this.unreadable,
      error: this.error,
    };
  }

  private speed(): number {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!this.scanning || !first || !last || last.at === first.at) return 0;
    return Math.max(0, Math.round(((last.bytes - first.bytes) * 1000) / (last.at - first.at)));
  }
}

export const scanStatus = new ScanStatusTracker();
