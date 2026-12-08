import './as-linux.js';
import { after } from 'node:test';
import { testOn, mode } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loungeFile, readLoungeInfo, type LoungeInfo } from '../src/lounge-file.js';
import { ensureLounge, hasDisplay, noWindowReason, notifyDesktop, openWindow, screenSize, ticketUrl, uiLang } from '../src/open-app.js';
import { fakeBin, type FakeBin } from './fake-bin.js';

const test = testOn(import.meta.url);

const MAITRE = fileURLToPath(new URL('../../bin/maitre', import.meta.url));
const TOKEN = 'ab'.repeat(32);
const TICKET = 'cd'.repeat(32);
const XRANDR = [
  'Screen 0: minimum 320 x 200, current 4480 x 1440, maximum 16384 x 16384',
  'HDMI-1 connected 1920x1080+0+0 (normal left inverted right x axis y axis) 527mm x 296mm',
  '   1920x1080     60.00*+  50.00    59.94',
  '   1280x720      60.00    50.00',
  'eDP-1 connected primary 2560x1440+1920+0 (normal left inverted right x axis y axis) 309mm x 174mm',
  '   2560x1440     60.00*+',
  '   1920x1080     60.00',
  'DP-1 disconnected (normal left inverted right x axis y axis)',
  '',
].join('\n');

const cleanups: (() => void)[] = [];
after(() => {
  for (const c of cleanups) c();
});

function sandbox(): { fb: FakeBin; home: string; env: NodeJS.ProcessEnv } {
  const fb = fakeBin();
  const home = mkdtempSync(join(tmpdir(), 'maitre-open-'));
  cleanups.push(() => {
    fb.cleanup();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (err) {
      // Windows keeps the folder of a process still running; the temp folder goes with the runner.
      if (process.platform !== 'win32') throw err;
    }
  });
  return { fb, home, env: { PATH: fb.bin, DISPLAY: ':99', MAITRE_HOME: home, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), MAITRE_TOOL_TIMEOUT_MS: '30000' } };
}

const chromeArgs = (home: string, url: string) => [
  `--user-data-dir=${join(home, 'chrome')}`,
  '--class=maitre',
  '--no-first-run',
  '--no-default-browser-check',
  `--app=${url}`,
];

// First in the file: each warning prints once per process, and on Windows the tests below print it too.
test('notifyDesktop on Windows, or macOS without osascript, only notes it once', (t) => {
  const { fb, env } = sandbox();
  fb.add('notify-send');
  const lines: string[] = [];
  t.mock.method(console, 'error', (l: string) => void lines.push(l));
  for (let i = 0; i < 2; i++) notifyDesktop('room a needs you', env, 'win32');
  for (let i = 0; i < 2; i++) notifyDesktop('room a needs you', env, 'darwin');
  assert.deepEqual(lines, [
    'maitre: warning: no desktop notifications on Windows; watch the lounge (maitre open) for rooms that need you',
    'maitre: warning: osascript did not show a notification; watch the lounge (maitre open) for rooms that need you',
  ]);
  assert.deepEqual(fb.calls('notify-send'), []);
});

test('openWindow is false without a display and starts nothing', async () => {
  const { fb, env } = sandbox();
  fb.add('google-chrome');
  assert.equal(await openWindow('lounge', 'http://127.0.0.1:1/?ticket=x', { ...env, DISPLAY: undefined }), false);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(fb.calls('google-chrome'), []);
});

test('openWindow opens the lounge as a google-chrome app window on maître\'s own profile', async () => {
  const { fb, home, env } = sandbox();
  fb.add('google-chrome');
  fb.add('xdg-open');
  const url = `http://127.0.0.1:8737/?ticket=${TICKET}`;
  assert.equal(await openWindow('lounge', url, env), true);
  assert.deepEqual(await fb.waitCalls('google-chrome'), [chromeArgs(home, url)]);
  assert.deepEqual(fb.calls('xdg-open'), []);
});

test('openWindow sizes the prompt window and centers it on the primary screen, offset included', async () => {
  const { fb, home, env } = sandbox();
  fb.add('google-chrome');
  fb.add('xrandr', { stdout: XRANDR });
  const url = `http://127.0.0.1:8737/prompt.html?ticket=${TICKET}`;
  assert.equal(await openWindow('prompt', url, env), true);
  assert.deepEqual(await fb.waitCalls('google-chrome'), [[...chromeArgs(home, url), '--window-size=560,180', '--window-position=2920,630']]);
  assert.deepEqual(fb.calls('xrandr'), [['--current']]);
});

test('openWindow still sizes the prompt when the screen size is unknown', async () => {
  const { fb, home, env } = sandbox();
  fb.add('google-chrome');
  const url = `http://127.0.0.1:8737/prompt.html?ticket=${TICKET}`;
  assert.equal(await openWindow('prompt', url, env), true);
  assert.deepEqual(await fb.waitCalls('google-chrome'), [[...chromeArgs(home, url), '--window-size=560,180']]);
});

test('openWindow falls back to google-chrome-stable, never to chromium, then to xdg-open', async () => {
  const { fb, home, env } = sandbox();
  fb.add('chromium');
  fb.add('chromium-browser');
  fb.add('google-chrome-stable');
  const url = `http://127.0.0.1:8737/?ticket=${TICKET}`;
  assert.equal(await openWindow('lounge', url, env), true);
  assert.deepEqual(await fb.waitCalls('google-chrome-stable'), [chromeArgs(home, url)]);

  const other = sandbox();
  other.fb.add('chromium');
  other.fb.add('chromium-browser');
  other.fb.add('xdg-open');
  assert.equal(await openWindow('prompt', url, other.env), true);
  assert.deepEqual(await other.fb.waitCalls('xdg-open'), [[url]]);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(other.fb.calls('chromium'), []);
  assert.deepEqual(other.fb.calls('chromium-browser'), []);

  const none = sandbox();
  none.fb.add('chromium');
  assert.equal(await openWindow('lounge', url, none.env), false);
});

test('openWindow is false when the spawn itself fails: a missing interpreter or no permission', async () => {
  const { fb, home, env } = sandbox();
  writeFileSync(join(fb.bin, 'google-chrome'), '#!/nonexistent/interpreter\n', { mode: 0o755 });
  assert.equal(await openWindow('lounge', 'http://127.0.0.1:1/', env), false, 'ENOENT');
  const plain = join(home, 'plain');
  writeFileSync(plain, '', { mode: 0o644 });
  writeFileSync(join(fb.bin, 'google-chrome'), `#!${plain}\n`);
  assert.equal(await openWindow('lounge', 'http://127.0.0.1:1/', env), false, 'EACCES');
});

test('screenSize reads the primary output, else the first current mode, else nothing', () => {
  const { fb, env } = sandbox();
  assert.equal(screenSize(env), undefined, 'no xrandr');
  fb.add('xrandr', { stdout: XRANDR });
  assert.deepEqual(screenSize(env), { w: 2560, h: 1440, x: 1920, y: 0 });
  const second = sandbox();
  second.fb.add('xrandr', { stdout: XRANDR.replace(' primary', '') });
  assert.deepEqual(screenSize(second.env), { w: 1920, h: 1080, x: 0, y: 0 });
  const failing = sandbox();
  failing.fb.add('xrandr', { stdout: XRANDR, exit: 1 });
  assert.equal(screenSize(failing.env), undefined);
});

async function fakeLounge(pid = process.pid): Promise<{ info: LoungeInfo; seen: IncomingMessage[]; close(): Promise<void> }> {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/api/ping') {
      const proof = createHmac('sha256', TOKEN).update(`${req.socket.localPort}:${url.searchParams.get('nonce')}`).digest('hex');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'maitre', pid, proof }));
    } else if (req.url === '/api/ticket' && req.method === 'POST' && req.headers['x-maitre-token'] === TOKEN) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ticket: TICKET }));
    } else {
      res.writeHead(403);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    info: { port: (server.address() as AddressInfo).port, token: TOKEN, pid },
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

test('ticketUrl pings first, then asks for a ticket with the token header only', async () => {
  const s = await fakeLounge();
  try {
    assert.equal(await ticketUrl(s.info, '/prompt.html'), `http://127.0.0.1:${s.info.port}/prompt.html?ticket=${TICKET}`);
    assert.equal(await ticketUrl(s.info, '/'), `http://127.0.0.1:${s.info.port}/?ticket=${TICKET}`);
    assert.deepEqual(s.seen.map((r) => `${r.method} ${r.url?.replace(/\?nonce=[0-9a-f]{32}$/, '')}`), ['GET /api/ping', 'POST /api/ticket', 'GET /api/ping', 'POST /api/ticket']);
    const post = s.seen[1]!;
    assert.equal(post.headers.origin, undefined);
    assert.equal(post.headers.cookie, undefined);
    assert.ok(!(post.url ?? '').includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('ticketUrl sends no token to a port that fails the ping', async () => {
  const s = await fakeLounge(process.ppid);
  try {
    await assert.rejects(ticketUrl({ ...s.info, pid: process.pid }, '/'), /the lounge is not running/);
    assert.deepEqual(s.seen.map((r) => r.url?.split('?')[0]), ['/api/ping']);
    for (const v of Object.values(s.seen[0]!.headers)) assert.ok(!String(v).includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('ticketUrl sends no token to a port that answers the ping but cannot prove it holds the token', async () => {
  const s = await fakeLounge();
  try {
    await assert.rejects(ticketUrl({ ...s.info, token: 'ef'.repeat(32) }, '/'), /the lounge is not running/);
    assert.equal(s.seen.length, 1);
    assert.equal(s.seen[0]!.headers['x-maitre-token'], undefined);
  } finally {
    await s.close();
  }
});

// Preloaded into the `serve` a test starts: a free port instead of the real lounge's 8737, and its pid on
// disk so it is killed even when it never claimed lounge.json.
function servePreload(home: string): { preload: string; stop: () => Promise<void> } {
  const preload = join(home, 'serve-preload.cjs');
  const pidFile = join(home, 'serve.pid');
  writeFileSync(preload, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.argv.push('--port', '0');\ndelete process.env.NODE_OPTIONS;\n`);
  return { preload, stop: () => (existsSync(pidFile) ? stopPid(Number(readFileSync(pidFile, 'utf8'))) : Promise.resolve()) };
}

async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('ensureLounge returns a live lounge as is and starts nothing', async () => {
  const { fb, home, env } = sandbox();
  fb.add('systemctl');
  mkdirSync(join(home, 'config', 'systemd', 'user'), { recursive: true });
  writeFileSync(join(home, 'config', 'systemd', 'user', 'maitre.service'), '# Managed by maitre setup\n');
  const s = await fakeLounge();
  try {
    writeFileSync(loungeFile(env), JSON.stringify(s.info));
    assert.deepEqual(await ensureLounge(env), s.info);
    assert.deepEqual(fb.calls('systemctl'), []);
    assert.equal(existsSync(join(home, 'serve.log')), false);
  } finally {
    await s.close();
  }
});

test('ensureLounge without a unit starts serve detached over a stale file from another port and rotates its token', async () => {
  const { fb, home, env } = sandbox();
  fb.add('systemctl');
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  writeFileSync(loungeFile(env), JSON.stringify({ port: 1, token: TOKEN, pid: dead }));
  const serve = servePreload(home);
  try {
    const info = await ensureLounge({ ...env, NODE_OPTIONS: `--require ${serve.preload}` });
    assert.notEqual(info.token, TOKEN);
    assert.notEqual(info.pid, dead);
    assert.equal(readFileSync(join(home, 'serve.pid'), 'utf8'), String(info.pid), 'the preload reached serve: free port, killable');
    assert.deepEqual(readLoungeInfo(env), info);
    const ping = (await (await fetch(`http://127.0.0.1:${info.port}/api/ping`)).json()) as { pid: number };
    assert.equal(ping.pid, info.pid);
    assert.equal(statSync(join(home, 'serve.log')).mode & 0o777, mode(0o600));
    assert.match(readFileSync(join(home, 'serve.log'), 'utf8'), /maitre serve: http:\/\/127\.0\.0\.1:\d+\/\n/);
    assert.deepEqual(fb.calls('systemctl'), [], 'no unit, no systemctl');
  } finally {
    await serve.stop();
  }
});

test('ensureLounge with the unit installed starts it through systemctl --user', async () => {
  const { fb, home, env } = sandbox();
  const unitDir = join(home, 'config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, 'maitre.service'), '# Managed by maitre setup\n');
  const serve = servePreload(home);
  fb.add('systemctl', { spawn: [process.execPath, '--require', serve.preload, MAITRE, 'serve'] });
  try {
    const info = await ensureLounge(env);
    assert.deepEqual(fb.calls('systemctl'), [['--user', 'start', 'maitre']]);
    assert.deepEqual(readLoungeInfo(env), info);
    assert.equal(existsSync(join(home, 'serve.log')), false, 'the unit logs to the journal');
  } finally {
    await serve.stop();
  }
});

test('ensureLounge reports where to look when the lounge does not come up', async () => {
  const { fb, home, env } = sandbox();
  const unitDir = join(home, 'config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, 'maitre.service'), '# Managed by maitre setup\n');
  fb.add('systemctl');
  await assert.rejects(ensureLounge(env, { timeoutMs: 300, pollMs: 20 }), {
    message: 'the lounge did not start; see journalctl --user -u maitre',
  });
  fb.add('systemctl', { exit: 5 });
  await assert.rejects(ensureLounge(env, { timeoutMs: 300, pollMs: 20 }), {
    message: 'the lounge did not start; see journalctl --user -u maitre',
  });
});

test('ensureLounge counts a hung systemctl against the same deadline as the poll', async () => {
  const { fb, home, env } = sandbox();
  const unitDir = join(home, 'config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, 'maitre.service'), '# Managed by maitre setup\n');
  writeExe(join(fb.bin, 'systemctl'), `#!${process.execPath}\nsetTimeout(() => {}, 8000);\n`);
  const t0 = Date.now();
  await assert.rejects(ensureLounge(env, { timeoutMs: 300, pollMs: 20 }), /the lounge did not start/);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test('ensureLounge keeps waiting for the winner after its own serve exits 0', async () => {
  const { home, env } = sandbox();
  const preload = join(home, 'lost.cjs');
  writeFileSync(preload, 'process.exit(0);\n');
  const s = await fakeLounge();
  const later = setTimeout(() => writeFileSync(loungeFile(env), JSON.stringify(s.info)), 800);
  try {
    assert.deepEqual(await ensureLounge({ ...env, NODE_OPTIONS: `--require ${preload}` }), s.info);
  } finally {
    clearTimeout(later);
    await s.close();
  }
});

test('ensureLounge probes no further once a probe ends past the deadline', async () => {
  const { fb, home, env } = sandbox();
  const unitDir = join(home, 'config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, 'maitre.service'), '# Managed by maitre setup\n');
  fb.add('systemctl');
  // Accepts and never answers: every probe takes its full 2 s.
  const server = createServer(() => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  writeFileSync(loungeFile(env), JSON.stringify({ port: (server.address() as AddressInfo).port, token: TOKEN, pid: process.pid }));
  try {
    const t0 = Date.now();
    // The first probe ends at 2 s and the next one straddles the 3 s deadline: done at 4 s, not at 6.
    await assert.rejects(ensureLounge(env, { timeoutMs: 3000, pollMs: 20 }), /the lounge did not start/);
    assert.ok(Date.now() - t0 < 5200, `took ${Date.now() - t0} ms`);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('uiLang follows the config, else the locale, else English', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-lang-'));
  try {
    const env = { MAITRE_HOME: home, LANG: 'pt_BR.UTF-8' };
    assert.equal(uiLang(env), 'pt-BR');
    assert.equal(uiLang({ MAITRE_HOME: home, LANG: 'en_US.UTF-8' }), 'en');
    assert.equal(uiLang({ MAITRE_HOME: home, LC_ALL: 'pt_PT.UTF-8', LANG: 'en_US.UTF-8' }), 'pt-BR');
    assert.equal(uiLang({ MAITRE_HOME: home }), 'en');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ roots: [], projects: {}, lang: 'en' }));
    assert.equal(uiLang(env), 'en');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ roots: [], projects: {}, lang: 'fr' }));
    assert.equal(uiLang(env), 'pt-BR');
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('ticketUrl adds the language only when it is not English', async () => {
  const s = await fakeLounge();
  try {
    assert.equal(await ticketUrl(s.info, '/prompt.html', 'pt-BR'), `http://127.0.0.1:${s.info.port}/prompt.html?ticket=${TICKET}&lang=pt-BR`);
    assert.equal(await ticketUrl(s.info, '/', 'en'), `http://127.0.0.1:${s.info.port}/?ticket=${TICKET}`);
  } finally {
    await s.close();
  }
});

test("notifyDesktop runs notify-send without the Claude Code session's markers, keeping the desktop's variables", () => {
  const { fb, home, env } = sandbox();
  const out = join(home, 'notify-env.json');
  writeExe(join(fb.bin, 'notify-send'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`);
  notifyDesktop('room a needs you', { ...env, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_USE_VERTEX: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus' });
  const seen = JSON.parse(readFileSync(out, 'utf8')) as { argv: string[]; env: Record<string, string> };
  assert.deepEqual(seen.argv, ['maître', 'room a needs you']);
  assert.equal(seen.env.CLAUDECODE, undefined);
  assert.equal(seen.env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(seen.env.CLAUDE_CODE_USE_VERTEX, '1');
  assert.equal(seen.env.DISPLAY, ':99');
  assert.equal(seen.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/bus');
});

test('there is always a display on macOS and Windows, and Linux still needs one', () => {
  assert.equal(hasDisplay({}, 'darwin'), true);
  assert.equal(hasDisplay({}, 'win32'), true);
  assert.equal(hasDisplay({}, 'linux'), false);
});

test('noWindowReason names what each platform looks for', () => {
  assert.equal(noWindowReason({}, 'linux'), 'no display for a window');
  assert.equal(noWindowReason({ DISPLAY: ':1' }, 'linux'), 'no browser found (google-chrome or xdg-open)');
  assert.equal(noWindowReason({}, 'darwin'), 'no browser found (Google Chrome or open)');
  assert.equal(noWindowReason({}, 'win32'), 'no browser found (chrome.exe or start)');
});

test('openWindow on macOS asks open for a Chrome app window, with no display and no xrandr', async () => {
  const { fb, home, env } = sandbox();
  fb.add('open');
  fb.add('xrandr', { stdout: XRANDR });
  const url = `http://127.0.0.1:8737/prompt.html?ticket=${TICKET}`;
  assert.equal(await openWindow('prompt', url, { ...env, DISPLAY: undefined }, 'darwin'), true);
  assert.deepEqual(fb.calls('open'), [
    ['-na', 'Google Chrome', '--args', `--user-data-dir=${join(home, 'chrome')}`, '--no-first-run', '--no-default-browser-check', `--app=${url}`, '--window-size=560,180'],
  ]);
  assert.deepEqual(fb.calls('xrandr'), []);
});

test('openWindow on macOS without Chrome opens the URL in the default browser', async () => {
  const { fb, env } = sandbox();
  // Like open -na for an app that is not installed: exit 1.
  fb.add('open', { exit: 1, before: 'if [ "$1" != -na ]; then echo "$1" > "$0.url"; exit 0; fi' });
  const url = `http://127.0.0.1:8737/?ticket=${TICKET}`;
  assert.equal(await openWindow('lounge', url, env, 'darwin'), true);
  assert.equal(readFileSync(join(fb.bin, 'open.url'), 'utf8'), `${url}\n`);
  assert.equal(fb.calls('open')[0]![0], '-na');
});

test('openWindow on macOS is false when open is missing or fails both ways', async () => {
  const { fb, env } = sandbox();
  assert.equal(await openWindow('lounge', 'http://127.0.0.1:1/', env, 'darwin'), false);
  fb.add('open', { exit: 1 });
  assert.equal(await openWindow('lounge', 'http://127.0.0.1:1/', env, 'darwin'), false);
});

test('openWindow on Windows runs chrome.exe from Program Files or LocalAppData', async () => {
  for (const name of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
    const { fb, home, env } = sandbox();
    const dir = join(fb.dir, 'Google', 'Chrome', 'Application');
    mkdirSync(dir, { recursive: true });
    fb.add('chrome.exe');
    renameSync(join(fb.bin, 'chrome.exe'), join(dir, 'chrome.exe'));
    const url = `http://127.0.0.1:8737/?ticket=${TICKET}`;
    assert.equal(await openWindow('lounge', url, { ...env, DISPLAY: undefined, [name]: fb.dir }, 'win32'), true, name);
    assert.deepEqual(await fb.waitCalls('chrome.exe'), [[`--user-data-dir=${join(home, 'chrome')}`, '--no-first-run', '--no-default-browser-check', `--app=${url}`]]);
  }
});

test('openWindow on Windows without Chrome uses cmd start with the URL quoted, and refuses what quotes cannot hold', async () => {
  const { fb, env } = sandbox();
  fb.add('cmd.exe');
  const win = { ...env, ComSpec: join(fb.bin, 'cmd.exe') };
  const url = `http://127.0.0.1:8737/?ticket=${TICKET}&lang=pt-BR`;
  assert.equal(await openWindow('lounge', url, win, 'win32'), true);
  assert.deepEqual(fb.calls('cmd.exe'), [['/d', '/c', 'start', '""', `"${url}"`]]);
  for (const bad of ['http://x/"&calc', 'http://x/%PATH%', 'http://x/\n']) assert.equal(await openWindow('lounge', bad, win, 'win32'), false, bad);
  assert.equal(fb.calls('cmd.exe').length, 1);
  fb.add('cmd.exe', { exit: 1 });
  assert.equal(await openWindow('lounge', url, win, 'win32'), false);
});

test('ensureLounge off Linux starts serve itself even with a unit file, never systemctl', async () => {
  for (const platform of ['darwin', 'win32'] as const) {
    const { fb, home, env } = sandbox();
    const unitDir = join(home, 'config', 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, 'maitre.service'), '# Managed by maitre setup\n');
    fb.add('systemctl');
    const serve = servePreload(home);
    try {
      const info = await ensureLounge({ ...env, NODE_OPTIONS: `--require ${serve.preload}` }, { platform });
      assert.deepEqual(readLoungeInfo(env), info);
      assert.deepEqual(fb.calls('systemctl'), []);
      assert.equal(existsSync(join(home, 'serve.log')), true);
    } finally {
      await serve.stop();
    }
  }
});

test('notifyDesktop on macOS runs osascript with the text escaped', async () => {
  const { fb, env } = sandbox();
  fb.add('osascript');
  fb.add('notify-send');
  notifyDesktop('say "hi" \\ bye\nnow', env, 'darwin');
  assert.deepEqual(await fb.waitCalls('osascript'), [['-e', 'display notification "say \\"hi\\" \\\\ bye now" with title "maître"']]);
  assert.deepEqual(fb.calls('notify-send'), []);
});
