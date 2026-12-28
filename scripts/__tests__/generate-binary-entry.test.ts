import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { listFiles, renderEntry } from '../generate-binary-entry';

describe('generate-binary-entry', () => {
  const root = mkdtempSync(join(tmpdir(), 'filenet-entry-'));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('lists nested files as repo-relative forward-slash paths, without .DS_Store', () => {
    mkdirSync(join(root, 'out', '_next'), { recursive: true });
    mkdirSync(join(root, 'drizzle', 'migrations'), { recursive: true });
    writeFileSync(join(root, 'out', 'index.html'), '');
    writeFileSync(join(root, 'out', '.DS_Store'), '');
    writeFileSync(join(root, 'out', '_next', 'a.js'), '');
    writeFileSync(join(root, 'drizzle', 'migrations', '0.sql'), '');

    expect(listFiles(root)).toEqual([
      'drizzle/migrations/0.sql',
      'out/_next/a.js',
      'out/index.html',
    ]);
  });

  it('registers every file before loading the server', () => {
    const entry = renderEntry(['out/index.html']);
    expect(entry).toContain(`import f0 from "../out/index.html" with { type: 'file' };`);
    expect(entry).toContain('"out/index.html": f0,');
    expect(entry.indexOf('setEmbeddedAssets({')).toBeLessThan(entry.indexOf(`import('./index')`));
  });
});
