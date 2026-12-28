// Runs `work` on every item, at most `perDrive` at a time for items on the
// same drive, with separate drives going side by side.
//
// Reading several files at once makes a spinning disk slower, not faster: it
// spends its time moving between them. Measured on a USB hard drive, one file
// at a time read about 150 MB/s and eight at a time about 100 MB/s.
//
// If `work` throws, nothing new is started, whatever is under way finishes,
// and then the error is thrown.
export async function forEachPerDrive<T extends { drive: number }>(
  items: T[],
  perDrive: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queues = new Map<number, T[]>();
  for (const item of items) {
    const queue = queues.get(item.drive);
    if (queue) queue.push(item);
    else queues.set(item.drive, [item]);
  }

  let failed = false;
  async function drain(items: Iterator<T>): Promise<void> {
    for (let next = items.next(); !failed && !next.done; next = items.next()) {
      try {
        await work(next.value);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  const readers = [...queues.values()].flatMap((queue) => {
    const items = queue.values(); // shared, so each item is taken once
    return Array.from({ length: Math.min(perDrive, queue.length) }, () => drain(items));
  });
  const outcomes = await Promise.allSettled(readers);
  const failure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
}
