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

test('verify-run cleanup stops the processes marked with the run folder and leaves others alone', { skip: process.platform !== 'linux' && 'scripts/verify-run.mjs reads /proc' }, async () => {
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
    assert.ok(saved.includes(`MAITRE_HOME=${join(run, 'home')}`), saved);
    assert.equal(existsSync(join(run, 'fakebin', 'herdr')), true);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test("verify-run cli exits with maitre's own exit code", () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    const r = verifyRun(['cli', run, '--name', 'bad', '--', 'pass', 'verify', 'nope']);
    assert.notEqual(r.status, 0);
    assert.match(readFileSync(join(run, 'cli-bad.txt'), 'utf8'), new RegExp(`\\nexit: ${r.status}\\n$`));
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-run accepts a run whose MAITRE_HOME is its own home folder, as the pass sets it', () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    const r = verifyRun(['cli', run, '--', '--version'], { MAITRE_HOME: join(run, 'home'), MAITRE_VERIFY_RUN: run });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-run lounge starts the demo lounge on a free port, and cleanup stops it', { skip: process.platform !== 'linux' && 'scripts/verify-run.mjs reads /proc' }, async () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    const r = verifyRun(['lounge', run]);
    assert.equal(r.status, 0, r.stderr);
    const url = readFileSync(join(run, 'lounge.url'), 'utf8').trim();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/.*demo=1/);
    assert.equal((await fetch(url)).status, 200);
    const key = /key=([^&]+)/.exec(url)![1];
    assert.equal(readFileSync(join(run, 'lounge.log'), 'utf8').includes(key), false, 'the key is not in the log');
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
const noChrome = !(browser && hasTool(['ffmpeg'])) && 'needs Chrome and ffmpeg';

// Runs a command without blocking this process, so a server it started here can still answer.
function runAsync(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ status: number | null; stderr: string }> {
  return new Promise((res) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (status) => res({ status, stderr }));
  });
}

// Serves one page on 127.0.0.1 from a child process; returns its URL.
async function servePage(html: string) {
  const code = `const s=require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end(process.argv[1])});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`;
  const child = spawn(process.execPath, ['-e', code, html], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = await new Promise<string>((res) => child.stdout.once('data', (d) => res(String(d).trim())));
  return { url: `http://127.0.0.1:${port}/`, stop: () => child.kill('SIGKILL') };
}

async function capturePage(html: string, extra: string[]) {
  const out = mkdtempSync(join(tmpdir(), 'maitre-vc-'));
  const page = await servePage(html);
  try {
    const r = await runAsync([CAPTURE, '--url', page.url, '--out', out, '--name', 'p', '--seconds', '0', '--timeout', '3', ...extra]);
    const json = join(out, 'p.json');
    const log = existsSync(json) ? (JSON.parse(readFileSync(json, 'utf8')) as { pageErrors: string[]; strayRequests: string[] }) : undefined;
    return { ...r, log };
  } finally {
    page.stop();
    rmSync(out, { recursive: true, force: true });
  }
}

const BROKEN = '<!doctype html><canvas id="lounge"></canvas><script>throw new Error("boom")</script>';

test('verify-capture fails on a page that throws, even when the awaited element is static markup', { skip: noChrome }, async () => {
  const r = await capturePage(BROKEN, ['--wait-for', '#lounge']);
  assert.notEqual(r.status, 0);
  assert.match(r.log!.pageErrors.join(' '), /boom/);
  const allowed = await capturePage(BROKEN, ['--wait-for', '#lounge', '--allow-errors']);
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('verify-capture fails when the ready signal never comes', { skip: noChrome }, async () => {
  const r = await capturePage(BROKEN, ['--wait-for', '[data-ready]', '--allow-errors']);
  assert.notEqual(r.status, 0);
});

test('verify-capture blocks and fails on a request that leaves the origin', { skip: noChrome }, async () => {
  const r = await capturePage('<!doctype html><img src="http://203.0.113.9/x.png"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">', []);
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.log!.strayRequests, ['http://203.0.113.9/x.png']);
});

test('verify-capture records a screenshot and a video of the demo lounge once it has drawn', { skip: noChrome }, async () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    assert.equal(verifyRun(['lounge', run]).status, 0);
    const url = readFileSync(join(run, 'lounge.url'), 'utf8').trim();
    const r = await runAsync([CAPTURE, '--url', url, '--out', run, '--name', 'shot', '--wait-for', '[data-ready]', '--seconds', '2'], { ...process.env, MAITRE_VERIFY_RUN: run });
    assert.equal(r.status, 0, r.stderr);
    const png = readFileSync(join(run, 'shot.png'));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(readFileSync(join(run, 'shot.mp4')).subarray(4, 8).toString(), 'ftyp');
    const log = JSON.parse(readFileSync(join(run, 'shot.json'), 'utf8')) as { pageErrors: string[]; strayRequests: string[] };
    assert.deepEqual(log.pageErrors, []);
    assert.deepEqual(log.strayRequests, []);
  } finally {
    verifyRun(['cleanup', run]);
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-run cleanup never stops its own ancestors, even when they carry the marker (the verifier runs it through a shell)', { skip: process.platform !== 'linux' && 'scripts/verify-run.mjs reads /proc' }, () => {
  const run = mkdtempSync(join(tmpdir(), 'maitre-vr-'));
  try {
    // A marked grandparent (playing the verifier) runs a shell that runs the cleanup.
    const inner = `"${process.execPath}" "${RUN}" cleanup "${run}"; echo cleanup-exit $?`;
    const r = spawnSync('bash', ['-c', `bash -c '${inner.replace(/'/g, "'\\''")}'; echo GRANDPARENT-ALIVE`], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MAITRE_VERIFY_RUN: run },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.match(r.stdout, /GRANDPARENT-ALIVE/, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /cleanup-exit 0/);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test('verify-capture never writes the lounge key to its log, wherever it appears', { skip: noChrome }, async () => {
  const out = mkdtempSync(join(tmpdir(), 'maitre-vc-'));
  const page = await servePage('<!doctype html><script>console.error("failed at " + location.href)</script>');
  try {
    const r = await runAsync([CAPTURE, '--url', `${page.url}?key=s3cretkey&ticket=t1cket`, '--out', out, '--name', 'p', '--seconds', '0', '--timeout', '3', '--allow-errors']);
    assert.equal(r.status, 0, r.stderr);
    const json = readFileSync(join(out, 'p.json'), 'utf8');
    assert.match(json, /failed at/);
    assert.doesNotMatch(json, /s3cretkey|t1cket/);
    assert.doesNotMatch(r.stderr, /s3cretkey|t1cket/);
  } finally {
    page.stop();
    rmSync(out, { recursive: true, force: true });
  }
});
