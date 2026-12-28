// Runs a compiled executable by itself in an empty folder and checks that
// everything baked into it works on this machine. Run in CI on every
// supported platform:  bun scripts/smoke-binary.ts <path to filenet>
import { basename, join, resolve } from 'node:path';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

import { Database } from 'bun:sqlite';

const TIMEOUT_MS = 45_000;
const FIXTURES = join(import.meta.dir, '..', 'server', '__tests__', 'fixtures');

const binary = process.argv[2];
if (!binary) throw new Error('Usage: bun scripts/smoke-binary.ts <path to filenet>');
const binaryName = basename(binary);

const root = realpathSync(mkdtempSync(join(tmpdir(), 'filenet-smoke-')));
const uiPort = 20_000 + Math.floor(Math.random() * 20_000);
const base = `http://localhost:${uiPort}`;
const failures: string[] = [];

function check(name: string, ok: boolean, detail: unknown = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(name);
}

async function until<T>(what: string, attempt: () => Promise<T | null | false>): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < TIMEOUT_MS) {
    const result = await attempt().catch(() => null);
    if (result) return result;
    await Bun.sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function makeDir(...parts: string[]): string {
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function placeBinary(dir: string): string {
  const target = join(dir, binaryName);
  copyFileSync(resolve(binary), target);
  chmodSync(target, 0o755);
  return target;
}

function envFor(home: string): Record<string, string | undefined> {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    DATABASE_URL: undefined,
    PORT: String(uiPort),
    P2P_PORT: String(uiPort + 1),
    OPEN_BROWSER: '0',
  };
}

const dataDirs: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['Library', 'Application Support', 'Filenet'],
  win32: ['AppData', 'Local', 'Filenet'],
};
function databaseIn(home: string): string {
  const dir = dataDirs[process.platform] ?? ['.local', 'share', 'filenet'];
  return join(home, ...dir, 'filenet.db');
}

const isUp = async () => (await fetch(`${base}/api/me`)).ok;

interface FoundFile {
  filename: string;
  metadata?: unknown;
}
async function find(name: string): Promise<FoundFile | null> {
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(name)}`);
  const text = await res.text();
  const found = (JSON.parse(text) as { files?: FoundFile[] }).files ?? [];
  return found.find((f) => f.filename === name) ?? null;
}

async function smokeFreshInstall(): Promise<void> {
  const home = makeDir('fresh', 'home');
  const install = makeDir('fresh', 'install');
  const shared = makeDir('fresh', 'shared');
  copyFileSync(join(FIXTURES, 'sample.mp3'), join(shared, 'existing.mp3'));
  const app = Bun.spawn([placeBinary(install)], {
    cwd: install,
    env: envFor(home),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    await until('the app to start', isUp);

    const page = await fetch(`${base}/settings`);
    const html = await page.text();
    const pageOk = page.ok && html.includes('<html');
    check('UI page is served as HTML', pageOk && isType(page, 'text/html'), page.status);
    const script = /src="(\/_next\/[^"]+\.js)"/.exec(html)?.[1];
    const js = await fetch(`${base}${script}`);
    check('UI script is served as JavaScript', js.ok && isType(js, 'javascript'), script);

    const saved = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sharedFolders: [shared] }),
    });
    check('settings can be saved', saved.ok, saved.status);

    const existing = await until('the scan to index a file', () => find('existing.mp3'));
    check('scan extracts metadata', !!existing.metadata, existing);

    await Bun.sleep(1000); // let the watcher's subscription attach
    writeFileSync(join(shared, 'added-later.txt'), 'new');
    await until('the watcher to index a new file', () => find('added-later.txt'));
    check('watcher indexes a new file', true);

    check('database is in the per-user folder', existsSync(databaseIn(home)), databaseIn(home));
    const beside = readdirSync(install);
    check('nothing is written beside the executable', beside.length === 1, beside);
  } finally {
    app.kill();
    await app.exited;
  }
}

function isType(res: Response, type: string): boolean {
  return (res.headers.get('content-type') ?? '').includes(type);
}

// An update from the folder layout releases up to 0.2.10 used, performed the
// way those versions do it: they start the new executable with
// --finish-update, then exit.
async function smokeUpdate(): Promise<void> {
  const home = makeDir('update', 'home');
  const install = makeDir('update', 'install');
  const staging = makeDir('update', 'install', '.filenet-update', '9.9.9');
  for (const dir of ['out', 'drizzle/migrations', 'server', 'data']) makeDir('update/install', dir);
  writeFileSync(join(install, 'out', 'index.html'), 'old');
  writeFileSync(join(install, 'server', 'scan-worker.js'), 'old');
  writeFileSync(join(install, binaryName), 'old binary');
  const oldDb = new Database(join(install, 'data', 'filenet.db'), { create: true });
  oldDb.exec("CREATE TABLE Marker (v text); INSERT INTO Marker VALUES ('kept')");
  oldDb.close();

  const old = Bun.spawn([process.execPath, '-e', ''], { stdio: ['ignore', 'ignore', 'ignore'] });
  await old.exited;
  const finish = Bun.spawn(
    [placeBinary(staging), '--finish-update', String(old.pid), staging, install, install],
    { cwd: install, env: envFor(home), stdio: ['ignore', 'inherit', 'inherit'] },
  );
  try {
    check('update swap succeeds', (await finish.exited) === 0, finish.exitCode);
    await until('the updated app to start', isUp);
    const left = readdirSync(install).filter((name) => name !== '.filenet-update');
    check('old packaged files are gone', left.sort().join() === ['data', binaryName].join(), left);
    const db = new Database(databaseIn(home), { readonly: true });
    const rows = db.query('SELECT v FROM Marker').all();
    db.close();
    check('existing data is carried over', rows.length === 1, rows);
  } finally {
    stopInstalled(join(install, binaryName));
    await Bun.sleep(1000);
  }
}

// The updated app was started by the updater, not by this script, so find it
// by the path of its executable, which is unique to this run.
function stopInstalled(path: string): void {
  const cmd =
    process.platform === 'win32'
      ? [
          'powershell',
          '-NoProfile',
          '-Command',
          `Get-Process filenet -ErrorAction SilentlyContinue | Where-Object Path -eq '${path}' | Stop-Process -Force`,
        ]
      : ['pkill', '-f', path];
  Bun.spawnSync(cmd);
}

try {
  await smokeFreshInstall();
  await smokeUpdate();
} catch (err) {
  console.error(err);
  failures.push(String(err));
} finally {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (err) {
    console.warn(`Could not remove ${root}:`, err);
  }
}
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('All checks passed');
process.exit(0);
