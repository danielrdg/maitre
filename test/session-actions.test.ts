import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { EnvName, OutsideSession } from '../src/outside.js';
import { NOT_DELIVERED, PEER_MAY_HOLD, PEER_SENT, actionsFor, herdrTarget, openOutside, sendPeerMessage, socketOk, tmuxTarget } from '../src/session-actions.js';
import { fakeBin } from './fake-bin.js';
import { herdrSandbox } from './herdr-sandbox.js';

const UID = process.getuid?.() ?? 1000;
const SESSION = '0a1b2c3d-0000-4000-8000-000000000001';
const HERDR_SOCK = '/h/.config/herdr/sessions/maitre-other/herdr.sock';

const made: string[] = [];
const servers: Server[] = [];
after(async () => {
  for (const s of servers) s.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mt-act-'));
  made.push(d);
  return d;
}

function facts(env: Partial<Record<EnvName, string>>, extra: Partial<OutsideSession> = {}): OutsideSession {
  return { session: SESSION, pid: 4242, procStart: '100', host: 'terminal', entrypoint: 'cli', cwd: '/w/api', addDirs: [], status: 'idle', env, pids: 1, ...extra };
}

async function listen(path: string, onData: (chunk: string, end: () => void) => void = () => {}): Promise<Server> {
  const server = createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (d: string) => onData(d, () => c.end()));
    c.on('error', () => {});
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(path, ok));
  return server;
}

test('herdrTarget reads the pane and the session from the env (rule from Step 1)', () => {
  const ok = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
  assert.deepEqual(herdrTarget(ok), { pane: 'w2:p1', session: 'maitre-other' });
  const no = (env: Partial<Record<EnvName, string>>) => assert.equal(herdrTarget(facts(env, { host: 'herdr' })), undefined, JSON.stringify(env));
  no({ HERDR_PANE_ID: 'w2:p1' });
  no({ HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: '-w2', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: 'w2 p1', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: '', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: 'sessions/maitre-other/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/-x/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/../herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/maitre-other/other.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/maitre\nx/herdr.sock' });
});

test('tmuxTarget needs an absolute socket and a %n pane', () => {
  const t = (TMUX: string | undefined, TMUX_PANE: string | undefined) => tmuxTarget(facts({ ...(TMUX !== undefined ? { TMUX } : {}), ...(TMUX_PANE !== undefined ? { TMUX_PANE } : {}) }, { host: 'tmux' }));
  assert.deepEqual(t('/tmp/tmux-1000/default,1234,0', '%3'), { pane: '%3', socket: '/tmp/tmux-1000/default' });
  assert.deepEqual(t('/tmp/a,b/s,12,3', '%0'), { pane: '%0', socket: '/tmp/a,b/s' }, 'the socket path may hold commas: parsed from the right');
  assert.equal(t('tmux-1000/default,1234,0', '%3'), undefined, 'relative socket');
  assert.equal(t('/tmp/s,1234', '%3'), undefined, 'no session index');
  assert.equal(t('/tmp/s,x,0', '%3'), undefined, 'pid not a number');
  assert.equal(t('/tmp/s\n,1,0', '%3'), undefined, 'control character');
  assert.equal(t('/tmp/s,1,0', '3'), undefined);
  assert.equal(t('/tmp/s,1,0', '%'), undefined);
  assert.equal(t('/tmp/s,1,0', '%3;x'), undefined);
  assert.equal(t('/tmp/s,1,0', '-t'), undefined);
  assert.equal(t('/tmp/s,1,0', undefined), undefined);
  assert.equal(t(undefined, '%3'), undefined);
});

test('socketOk refuses a file, a symlink, another owner and a group-writable folder', async () => {
  const dir = tmp();
  const sock = join(dir, 's');
  await listen(sock);
  assert.equal(socketOk(sock, UID), true);
  assert.equal(socketOk(sock, UID + 1), false, 'another owner');
  assert.equal(socketOk('s', UID), false, 'relative');
  assert.equal(socketOk(join(dir, 'missing'), UID), false);
  writeFileSync(join(dir, 'file'), 'x');
  assert.equal(socketOk(join(dir, 'file'), UID), false, 'a regular file');
  symlinkSync(sock, join(dir, 'link'));
  assert.equal(socketOk(join(dir, 'link'), UID), false, 'a symlink to a socket');
  chmodSync(dir, 0o770);
  assert.equal(socketOk(sock, UID), false, 'a group-writable folder');
  chmodSync(dir, 0o705);
  assert.equal(socketOk(sock, UID), false, 'a world-accessible folder');
  chmodSync(dir, 0o700);
  assert.equal(socketOk(sock, UID), true);
});

test('sendPeerMessage writes exactly one JSON line', async () => {
  const sock = join(tmp(), 's');
  let got = '';
  await listen(sock, (d, end) => {
    got += d;
    end();
  });
  assert.deepEqual(await sendPeerMessage(sock, 'hi\nthere', { replyMs: 200 }), { sent: true });
  assert.equal(got, '{"type":"user","message":{"role":"user","content":"hi\\nthere"}}\n');
  assert.equal(got.split('\n').length, 2, 'one line and its newline');
});

test('sendPeerMessage: bytes the socket writes back change nothing, and a quiet socket ends at replyMs', async () => {
  const dir = tmp();
  const chatty = join(dir, 'a');
  await listen(chatty, (_d, _end) => {});
  const t0 = Date.now();
  assert.deepEqual(await sendPeerMessage(chatty, 'x', { replyMs: 150 }), { sent: true });
  const took = Date.now() - t0;
  assert.ok(took >= 100 && took < 2000, `waited ${took} ms`);
  const talker = join(dir, 'b');
  const server = createServer((c) => {
    c.on('data', () => c.write('{"type":"error","message":"nope"}\n'));
    c.on('error', () => {});
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(talker, ok));
  assert.deepEqual(await sendPeerMessage(talker, 'x', { replyMs: 100 }), { sent: true }, 'a reply is Task 10’s to read');
});

test('sendPeerMessage: a socket that reads the line and then drops or resets the connection is still sent', async () => {
  const dir = tmp();
  const reads = join(dir, 'r');
  let got = '';
  const reader = createServer((c) => {
    c.setEncoding('utf8');
    c.on('error', () => {});
    c.on('data', (d: string) => {
      got += d;
      c.destroy();
    });
  });
  servers.push(reader);
  await new Promise<void>((ok) => reader.listen(reads, ok));
  assert.deepEqual(await sendPeerMessage(reads, 'hello', { replyMs: 200 }), { sent: true });
  assert.equal(got, '{"type":"user","message":{"role":"user","content":"hello"}}\n');
  // Closed with the line still unread: the kernel resets the peer (ECONNRESET) after the write went through.
  const resets = join(dir, 'x');
  const dropper = createServer({ pauseOnConnect: true }, (c) => {
    c.on('error', () => {});
    setTimeout(() => c.destroy(), 50);
  });
  servers.push(dropper);
  await new Promise<void>((ok) => dropper.listen(resets, ok));
  assert.deepEqual(await sendPeerMessage(resets, 'hello', { replyMs: 500 }), { sent: true });
});

test('sendPeerMessage: a second error after it settled does not crash the process', async () => {
  const sock = join(tmp(), 's');
  await listen(sock, (_d, end) => end());
  for (let i = 0; i < 5; i++) assert.deepEqual(await sendPeerMessage(sock, 'x', { replyMs: 20 }), { sent: true });
  await new Promise((ok) => setTimeout(ok, 50));
});

test('sendPeerMessage: a refused connection is not delivered', async () => {
  const dir = tmp();
  const missing = join(dir, 'gone');
  const secret = 'the text must not leak';
  const r1 = await sendPeerMessage(missing, secret);
  assert.equal(r1.sent, false);
  // A socket file nobody listens on: a process that listened and was killed.
  const stale = join(dir, 'stale');
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(stale)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((ok) => child.stdout.once('data', () => ok()));
  child.kill('SIGKILL');
  await new Promise((ok) => child.once('exit', ok));
  const r2 = await sendPeerMessage(stale, secret);
  assert.equal(r2.sent, false);
  assert.ok(!r2.sent && /ECONNREFUSED/.test(r2.why), JSON.stringify(r2));
  for (const r of [r1, r2]) assert.ok(!r.sent && !r.why.includes(secret) && !r.why.includes(dir), 'the why names neither the text nor the path');
});

function sandboxEnv(extra: NodeJS.ProcessEnv = {}): { fb: ReturnType<typeof fakeBin>; env: NodeJS.ProcessEnv } {
  const fb = fakeBin();
  fb.add('x-terminal-emulator');
  const env: NodeJS.ProcessEnv = { HOME: tmp(), DISPLAY: ':99', PATH: [fb.bin, extra.PATH].filter((p): p is string => p !== undefined).join(delimiter) };
  return { fb, env };
}

test('openOutside focuses the herdr tab and opens a terminal on that herdr session', async () => {
  const sb = herdrSandbox();
  const { fb, env } = sandboxEnv({ PATH: sb.bin });
  try {
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const f = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
    const res = await openOutside(f, { ...env, HERDR_PANE_ID: 'w9:p9', TMUX: '/x,1,0' }, { spawnTerminal: (c, e) => void spawned.push({ ...c, env: e }) });
    assert.deepEqual(res, { ok: true });
    const log = readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(log.at(-2), ['--session', 'maitre-other', 'pane', 'get', 'w2:p1']);
    assert.deepEqual(log.at(-1), ['--session', 'maitre-other', 'tab', 'focus', 'w2:t1']);
    assert.equal(spawned.length, 1);
    const c = spawned[0]!;
    assert.match(c.cmd, /x-terminal-emulator$/);
    assert.equal(c.args[0], '-e');
    assert.match(c.args.at(-3)!, /\/herdr$/);
    assert.deepEqual(c.args.slice(-2), ['--session', 'maitre-other']);
    for (const k of ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE']) assert.equal(c.env[k], undefined, `${k} is not handed to the new terminal`);
    assert.equal(c.env.DISPLAY, ':99');
  } finally {
    fb.cleanup();
    sb.restore();
  }
});

test('openOutside on herdr: a pane that is gone is not running, no display is 503, and neither opens a terminal', async () => {
  const sb = herdrSandbox();
  const { fb, env } = sandboxEnv({ PATH: sb.bin });
  try {
    sb.setState({ next: 1, workspaces: {}, panes: {} });
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1) };
    const f = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
    assert.deepEqual(await openOutside(f, env, deps), { ok: false, status: 409, message: 'not running' });
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const before = readFileSync(sb.log, 'utf8');
    const { DISPLAY: _d, ...noDisplay } = env;
    const r = await openOutside(f, { ...noDisplay, PATH: fb.bin, XDG_RUNTIME_DIR: tmp() }, deps);
    assert.deepEqual(r, { ok: false, status: 503, message: 'no display; run maitre in a terminal' });
    assert.equal(readFileSync(sb.log, 'utf8'), before, 'no display: the tab is not focused either');
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
    sb.restore();
  }
});

async function tmuxSocket(): Promise<string> {
  const sock = join(tmp(), 't');
  await listen(sock);
  return sock;
}

test('openOutside on tmux selects the pane, then attaches', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux');
    const sock = await tmuxSocket();
    const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const f = facts({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    const res = await openOutside(f, { ...env, TMUX: '/other,1,0', TMUX_PANE: '%9' }, { spawnTerminal: (c, e) => void spawned.push({ ...c, env: e }) });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(fb.calls('tmux'), [
      ['-S', sock, 'select-window', '-t', '%3'],
      ['-S', sock, 'select-pane', '-t', '%3'],
    ]);
    assert.equal(spawned.length, 1);
    const c = spawned[0]!;
    assert.equal(c.args[0], '-e');
    assert.deepEqual(c.args.slice(1), ['tmux', '-S', sock, 'attach-session', '-t', '%3']);
    assert.equal(c.env.TMUX, undefined);
    assert.equal(c.env.TMUX_PANE, undefined);
  } finally {
    fb.cleanup();
  }
});

test('openOutside on tmux: a pane that is gone is not running and opens nothing', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux', { exit: 1 });
    const sock = await tmuxSocket();
    const spawned: unknown[] = [];
    const f = facts({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(f, env, { spawnTerminal: () => void spawned.push(1) }), { ok: false, status: 409, message: 'not running' });
    assert.deepEqual(fb.calls('tmux'), [['-S', sock, 'select-window', '-t', '%3']], 'select-pane is not tried after select-window failed');
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
  }
});

test('openOutside on tmux never calls tmux on a socket that is a file or another user’s', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux');
    const dir = tmp();
    writeFileSync(join(dir, 'file'), 'x');
    const real = await tmuxSocket();
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1), uid: UID };
    const file = facts({ TMUX: `${join(dir, 'file')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(file, env, deps), { ok: false, status: 409, message: 'cannot open this session from the lounge' });
    symlinkSync(real, join(dir, 'link'));
    const link = facts({ TMUX: `${join(dir, 'link')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.equal((await openOutside(link, env, deps)).ok, false, 'a symlink');
    const missing = facts({ TMUX: `${join(dir, 'missing')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.equal((await openOutside(missing, env, deps)).ok, false);
    const theirs = facts({ TMUX: `${real},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(theirs, env, { ...deps, uid: UID + 1 }), { ok: false, status: 409, message: 'cannot open this session from the lounge' });
    assert.deepEqual(fb.calls('tmux'), [], 'no tmux call on any of them');
    assert.deepEqual(spawned, []);
    assert.equal((await openOutside(theirs, env, deps)).ok, true, 'the same socket with the right owner opens');
    assert.equal(fb.calls('tmux').length, 2);
  } finally {
    fb.cleanup();
  }
});

test('openOutside refuses what has no target', async () => {
  const { fb, env } = sandboxEnv();
  try {
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1) };
    for (const f of [facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr', pids: 2 }), facts({}, { host: 'terminal' }), facts({}, { host: 'desktop' }), facts({ TMUX: '/s,1,0' }, { host: 'tmux' }), facts({ HERDR_PANE_ID: 'w1:p1' }, { host: 'herdr' })]) {
      const r = await openOutside(f, env, deps);
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.status === 409);
    }
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
  }
});

test('actionsFor offers only what was verified and what the facts support', async () => {
  const dir = tmp();
  const sock = join(dir, 's');
  await listen(sock);
  const env: NodeJS.ProcessEnv = {};
  const herdrEnv = { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK } as const;
  const tmuxEnv = { TMUX: `${await tmuxSocket()},77,0`, TMUX_PANE: '%3' } as const;
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', messagingSocket: sock }), env), { open: 'herdr', message: true });
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux', messagingSocket: sock }), env), { open: 'tmux', message: true });
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr' }), env), { open: 'herdr' }, 'no messaging socket');
  assert.deepEqual(actionsFor(facts({}, { host: 'terminal', messagingSocket: sock }), env), { message: true }, 'a plain terminal can be written to, not opened');
  assert.deepEqual(actionsFor(facts({}, { host: 'desktop', entrypoint: 'claude-desktop', messagingSocket: sock }), env), { message: true });
  assert.deepEqual(actionsFor(facts({ HERDR_PANE_ID: 'w2:p1' }, { host: 'herdr' }), env), {}, 'herdr without a session named by its socket');
  assert.deepEqual(actionsFor(facts({ ...herdrEnv, ...tmuxEnv }, { host: 'tmux' }), env), { open: 'tmux' }, 'the host the registry facts name decides');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'tmux' }), env), {}, 'tmux host without tmux env');
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux' }), env, UID + 1), {}, 'a tmux socket of another owner');
  assert.deepEqual(actionsFor(facts({ TMUX: `${join(dir, 'nope')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' }), env), {}, 'no socket at that path');
  writeFileSync(join(dir, 'file'), 'x');
  assert.deepEqual(actionsFor(facts({}, { host: 'terminal', messagingSocket: join(dir, 'file') }), env), {}, 'a file is not a socket');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', messagingSocket: sock, pids: 2 }), env), {}, 'two live processes for one session id: nothing is offered');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', messagingSocket: sock, pids: 0 }), env), {});
});

test('the constants the lounge says', () => {
  assert.equal(PEER_SENT, 'sent as a message from another session');
  assert.equal(PEER_MAY_HOLD, '; it may be held for approval');
  assert.equal(NOT_DELIVERED, 'not delivered');
});
