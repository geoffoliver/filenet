import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

// Kept in its own module (no drizzle-orm/metadata-parsing dependencies) so
// server/hash-worker.ts's bundle stays small and fast to spin up — it only
// ever needs this one function, not the rest of indexer.ts's dependency
// graph.
// Big reads mean fewer interruptions for a spinning disk that something else
// is using too, and fewer round trips through the event loop.
const READ_SIZE = 1024 * 1024;

export async function hashFile(
  path: string,
  onProgress?: (bytesRead: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { highWaterMark: READ_SIZE });
    let bytesRead = 0;
    stream.on('data', (chunk) => {
      hash.update(chunk);
      bytesRead += chunk.length;
      onProgress?.(bytesRead);
    });
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
