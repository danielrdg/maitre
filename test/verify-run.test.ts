import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUN = join(ROOT, 'scripts', 'verify-run.mjs');
const CAPTURE = join(ROOT, 'scripts', 'verify-capture.mjs');

const verifyRun = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [RUN, ...args], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, encoding: 'utf8', timeout: 30000 });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function sleeper(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: 'ignore' });
  return child;
}

test('verify-run cleanup stops the processes marked with the run folder and leaves others alone', async () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  const marked = sleeper({ MAITRE_VERIFY_RUN: run });
  const other = sleeper({ MAITRE_VERIFY_RUN: `${run}-other` });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const r = verifyRun(['cleanup', run]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`stopped ${marked.pid}`));
    await new Promise((r2) => setTimeout(r2, 200));
    assert.equal(alive(marked.pid!), false);
    assert.equal(alive(other.pid!), true);
    const again = verifyRun(['cleanup', run]);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /nothing to stop/);
  } finally {
    marked.kill('SIGKILL');
    other.kill('SIGKILL');
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-run refuses a relative run folder and one that holds the real maitre home', () => {
  assert.equal(verifyRun(['cleanup', 'relative/run']).status, 2);
  const home = mkdtempSync(join(tmpdir(), 'maitre-vr-home-'));
  try {
    const r = verifyRun(['cli', home, '--', '--version'], { HOME: home });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /real maitre home/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify-run cli runs maitre on a throwaway home inside the run folder and saves the output', () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    const r = verifyRun(['cli', run, '--name', 'projects', '--', 'projects']);
    assert.equal(r.status, 0, r.stderr);
    const saved = readFileSync(join(run, 'cli-projects.txt'), 'utf8');
    assert.match(saved, /^\$ maitre projects\n/);
    assert.match(saved, /\nexit: 0\n$/);
    assert.match(saved, new RegExp(`MAITRE_HOME=${run}/home`));
    assert.equal(existsSync(join(run, 'fakebin', 'herdr')), true);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-run lounge starts the demo lounge on a free port, and cleanup stops it', async () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    const r = verifyRun(['lounge', run]);
    assert.equal(r.status, 0, r.stderr);
    const url = readFileSync(join(run, 'lounge.url'), 'utf8').trim();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/.*demo=1/);
    assert.equal((await fetch(url)).status, 200);
    const c = verifyRun(['cleanup', run]);
    assert.equal(c.status, 0, c.stderr);
    await assert.rejects(fetch(url));
  } finally {
    verifyRun(['cleanup', run]);
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-capture prints usage without a url and refuses a non-local one', () => {
  const cap = (args: string[]) => spawnSync(process.execPath, [CAPTURE, ...args], { encoding: 'utf8' });
  const none = cap(['--out', tmpdir()]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage/);
  const remote = cap(['--url', 'https://example.com/', '--out', tmpdir()]);
  assert.equal(remote.status, 2);
  assert.match(remote.stderr, /only local/);
});

const hasTool = (names: string[]) => names.some((n) => (process.env.PATH ?? '').split(delimiter).some((d) => d !== '' && existsSync(join(d, n))));
const browser = process.env.CHROME_PATH !== undefined || hasTool(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);

test('verify-capture records a screenshot and a video of the demo lounge', { skip: !(browser && hasTool(['ffmpeg'])) && 'needs Chrome and ffmpeg' }, () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    assert.equal(verifyRun(['lounge', run]).status, 0);
    const url = readFileSync(join(run, 'lounge.url'), 'utf8').trim();
    const r = spawnSync(process.execPath, [CAPTURE, '--url', url, '--out', run, '--name', 'shot', '--wait-for', '#lounge', '--seconds', '2'], {
      env: { ...process.env, MAITRE_VERIFY_RUN: run },
      encoding: 'utf8',
      timeout: 90000,
    });
    assert.equal(r.status, 0, r.stderr);
    const png = readFileSync(join(run, 'shot.png'));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(readFileSync(join(run, 'shot.mp4')).subarray(4, 8).toString(), 'ftyp');
    const log = JSON.parse(readFileSync(join(run, 'shot.json'), 'utf8')) as { pageErrors: string[]; strayRequests: string[] };
    assert.deepEqual(log.strayRequests, []);
  } finally {
    verifyRun(['cleanup', run]);
    rmSync(run, { recursive: true, force: true });
  }
});
