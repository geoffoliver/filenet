import { describe, expect, it } from 'bun:test';

import { forEachPerDrive } from '../per-drive';

function items(...drives: number[]) {
  return drives.map((drive, id) => ({ drive, id }));
}

// Runs the items and records the most that were ever under way at once, per
// drive and in total.
async function run(list: { drive: number; id: number }[], perDrive: number) {
  const active = new Map<number, number>();
  const peak = new Map<number, number>();
  const done: number[] = [];
  let peakTotal = 0;
  await forEachPerDrive(list, perDrive, async ({ drive, id }) => {
    active.set(drive, (active.get(drive) ?? 0) + 1);
    peak.set(drive, Math.max(peak.get(drive) ?? 0, active.get(drive)!));
    peakTotal = Math.max(
      peakTotal,
      [...active.values()].reduce((a, b) => a + b, 0),
    );
    await Bun.sleep(5);
    active.set(drive, active.get(drive)! - 1);
    done.push(id);
  });
  return { peak, peakTotal, done };
}

describe('forEachPerDrive', () => {
  it('reads one file at a time from a drive, but different drives side by side', async () => {
    const { peak, peakTotal, done } = await run(items(1, 1, 1, 2, 2, 2), 1);
    expect([...peak.values()]).toEqual([1, 1]);
    expect(peakTotal).toBe(2);
    expect(done.sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('allows more per drive when asked', async () => {
    const { peak } = await run(items(1, 1, 1, 1, 1), 3);
    expect(peak.get(1)).toBe(3);
  });

  it('does nothing for an empty list', async () => {
    expect((await run([], 1)).done).toEqual([]);
  });

  it('stops starting work after a failure, letting work under way finish', async () => {
    const finished: number[] = [];
    const running = forEachPerDrive(items(1, 1, 2, 2), 1, async ({ id }) => {
      if (id === 0) throw new Error('disk on fire');
      await Bun.sleep(10);
      finished.push(id);
    });
    await expect(running).rejects.toThrow('disk on fire');
    expect(finished).toEqual([2]);
  });
});
