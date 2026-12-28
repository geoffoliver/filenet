import { expect, test } from '@playwright/test';

import { mockBaseApp, mockIndexStatus } from './helpers';

const GB = 1024 ** 3;

const READING = {
  scanning: true,
  phase: 'reading',
  filesTotal: 689,
  filesDone: 412,
  bytesTotal: 688 * GB,
  bytesDone: 344 * GB,
  speedBps: 95 * 1024 ** 2,
  etaSeconds: 3960,
  currentFile: 'Some.Movie.mkv',
};

test.beforeEach(async ({ page }) => {
  await mockBaseApp(page);
});

test('shows progress on the dashboard while files are being indexed', async ({ page }) => {
  await mockIndexStatus(page, READING);
  await page.goto('/home');
  const panel = page.getByRole('region', { name: 'File indexing status' });
  await expect(panel.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  await expect(panel).toContainText('412 of 689 new or changed');
  await expect(panel).toContainText('about 1h 6m left');
  await expect(panel).toContainText('Now: Some.Movie.mkv');
});

test('shows the checking pass, then up to date, without a page refresh', async ({ page }) => {
  await mockIndexStatus(page, { scanning: true, filesChecked: 12345 });
  await page.goto('/home');
  const panel = page.getByRole('region', { name: 'File indexing status' });
  await expect(panel).toContainText('12,345 checked');

  await mockIndexStatus(page, {
    indexedFiles: 21101,
    lastCompletedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  });
  await expect(panel).toContainText('Up to date · 21,101 files · last scanned 4 minutes ago');
});

test('names a shared folder that is missing instead of claiming to be up to date', async ({
  page,
}) => {
  await mockIndexStatus(page, {
    lastCompletedAt: new Date().toISOString(),
    unavailableFolders: ['/Volumes/Media/music'],
  });
  await page.goto('/home');
  const panel = page.getByRole('region', { name: 'File indexing status' });
  await expect(panel).toContainText('Can’t find /Volumes/Media/music');
  await expect(panel).not.toContainText('Up to date');
});

test('reports unreadable items and a failed scan', async ({ page }) => {
  await mockIndexStatus(page, { unreadable: 1, error: 'disk on fire' });
  await page.goto('/home');
  const panel = page.getByRole('region', { name: 'File indexing status' });
  await expect(panel).toContainText('1 item couldn’t be read');
  await expect(panel).toContainText('The last scan stopped early: disk on fire');
});

test('is hidden when nothing is shared', async ({ page }) => {
  await mockIndexStatus(page, { folderCount: 0 });
  await page.goto('/home');
  await expect(page.getByText('42', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'File indexing status' })).toHaveCount(0);
});

test('is shown under the shared folders in Settings', async ({ page }) => {
  await mockIndexStatus(page, READING);
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Files' }).click();
  await expect(page.getByRole('region', { name: 'File indexing status' })).toBeVisible();
});

test('dashboard counts update without a page refresh', async ({ page }) => {
  await page.goto('/home');
  await expect(page.getByText('42', { exact: true })).toBeVisible();
  await page.route('/api/stats', (route) =>
    route.fulfill({
      json: {
        sharedFiles: { count: 57, totalSize: '1024' },
        friends: { total: 0, online: 0 },
        downloads: { count: 0, totalSize: '0' },
      },
    }),
  );
  await expect(page.getByText('57', { exact: true })).toBeVisible({ timeout: 8000 });
});
