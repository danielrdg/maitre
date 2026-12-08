import { after } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { EnvName, OutsideSession, ProcInfo } from '../src/outside.js';
import {
  CANNOT_MESSAGE, NOT_RUNNING, NOT_SUBMITTED, NOT_TYPED, REFUSE_BACKSLASH, REFUSE_BANG, REFUSE_BUSY, REFUSE_CR, REFUSE_DRAFT, REFUSE_HIDDEN, REFUSE_IN_MODE, REFUSE_PROMPT_UNKNOWN, REFUSE_SLASH,
  REFUSE_WAITING, TYPED, TYPED_UNCONFIRMED, actionsFor, herdrTarget, openOutside, tmuxTarget, typeFollowUp,
  MAYBE_TYPED, NOT_SUBMITTED_CHECK, NO_TRANSCRIPT, REFUSE_DASH, REFUSE_FOREGROUND, REFUSE_MODE_KEY, REFUSE_PANE, fileTranscript, followUpKey,
  type FollowUp, type FollowUpDeps, type RegistryNow, type TranscriptReader,
} from '../src/session-actions.js';
import { fakeBin } from './fake-bin.js';
import { box, fakeTmux, suggestionBox, type FakeTmux } from './fake-tmux.js';
import { herdrSandbox } from './herdr-sandbox.js';

const test = testOn(import.meta.url);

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
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr' })), { open: 'herdr', message: true });
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux' })), { open: 'tmux', message: true });
  assert.deepEqual(actionsFor(facts({}, { host: 'terminal' })), {}, 'a plain terminal has no pane to type into');
  assert.deepEqual(actionsFor(facts({}, { host: 'desktop', entrypoint: 'claude-desktop' })), {}, 'the desktop app is answered in the app');
  assert.deepEqual(actionsFor(facts({ HERDR_PANE_ID: 'w2:p1' }, { host: 'herdr' })), {}, 'herdr without a session named by its socket');
  assert.deepEqual(actionsFor(facts({ ...herdrEnv, ...tmuxEnv }, { host: 'tmux' })), { open: 'tmux', message: true }, 'the host the registry facts name decides');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'tmux' })), {}, 'tmux host without tmux env');
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux' }), UID + 1), {}, 'a tmux socket of another owner');
  assert.deepEqual(actionsFor(facts({ TMUX: `${join(dir, 'nope')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' })), {}, 'no socket at that path');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', pids: 2 })), {}, 'two live processes for one session id: nothing is offered');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', pids: 0 })), {});
});

// --- typeFollowUp ---

const TEXT = 'ok, go ahead with the second option';
const NOW = 1_000_000;

interface Clock {
  t: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  // Runs once the clock passes `at` ms after the start.
  on(at: number, fn: () => void): void;
}

function clock(): Clock {
  const c = { t: NOW, timers: [] as { at: number; fn: () => void }[] };
  return {
    get t() {
      return c.t;
    },
    now: () => c.t,
    sleep: async (ms) => {
      c.t += ms;
      for (const x of c.timers.filter((y) => y.at <= c.t)) {
        c.timers.splice(c.timers.indexOf(x), 1);
        x.fn();
      }
    },
    on: (at, fn) => void c.timers.push({ at: NOW + at, fn }),
  } as Clock;
}

// A transcript held in memory: an offset is a line count.
function memoryTranscript(initial: object[] = []): { lines: string[]; reader: TranscriptReader; add(o: object): void } {
  const lines = initial.map((o) => JSON.stringify(o));
  return {
    lines,
    reader: { path: () => '/t/session.jsonl', size: () => lines.length, since: (_p, from) => lines.slice(from) },
    add: (o) => void lines.push(JSON.stringify(o)),
  };
}

const human = (text: string, extra: object = {}): object => ({ type: 'user', isSidechain: false, origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra });

interface Rig {
  deps: FollowUpDeps;
  clock: Clock;
  transcript: ReturnType<typeof memoryTranscript>;
  // What the registry answers: a fixed entry, or one per call (the first before typing, the next right before Enter).
  registry: RegistryNow | undefined | ((call: number) => RegistryNow | undefined);
  blocked: boolean;
  procs: Record<number, ProcInfo>;
}

const CLAUDE_PID = 4242;
const PTS = '/dev/pts/7';
const claudeProc = (extra: Partial<ProcInfo> = {}): ProcInfo => ({ start: '100', ppid: 1, uid: UID, exe: '/x/claude', cmdline: ['claude'], env: {}, tty: true, stdin: PTS, state: 'S', pgrp: CLAUDE_PID, tpgid: CLAUDE_PID, ...extra });
const idleNow = (env: OutsideSession['env'], extra: Partial<RegistryNow> = {}): RegistryNow => ({ status: 'idle', pids: 1, pid: CLAUDE_PID, procStart: '100', env, ...extra });

function rig(env: NodeJS.ProcessEnv, sessionEnv: OutsideSession['env'] = {}, extra: Partial<FollowUpDeps> = {}): Rig {
  const c = clock();
  const transcript = memoryTranscript([human('an earlier message')]);
  const r: Rig = { clock: c, transcript, registry: idleNow(sessionEnv), blocked: false, procs: { [CLAUDE_PID]: claudeProc() }, deps: undefined as never };
  let calls = 0;
  r.deps = {
    env,
    uid: UID,
    registry: () => (typeof r.registry === 'function' ? r.registry(calls++) : r.registry),
    proc: { read: (pid) => r.procs[pid] },
    blocked: () => r.blocked,
    transcript: transcript.reader,
    now: c.now,
    sleep: c.sleep,
    confirmMs: 4_000,
    pollMs: 250,
    ...extra,
  };
  return r;
}

async function tmuxFollowRig(): Promise<{ fx: FakeTmux; r: Rig; f: OutsideSession; sock: string }> {
  const fx = fakeTmux();
  const sock = await tmuxSocket();
  fx.setScreen(box());
  const env = { TMUX: `${sock},77,0`, TMUX_PANE: '%3' };
  const f = facts(env, { host: 'tmux' });
  return { fx, r: rig({ PATH: fx.bin }, env), f, sock };
}

// The checks right before the paste: the buffer is loaded first (it is not the pane), then the binding and the box.
const READ_ONLY = ['capture-pane', 'display-message'];
const TYPING = ['load-buffer', 'capture-pane', 'display-message', 'paste-buffer', 'capture-pane', 'display-message'];
// What reached the pane: loading a buffer, and deleting it again, do not.
const paneSubs = (fx: FakeTmux): string[] => fx.subs().filter((x) => x !== 'load-buffer' && x !== 'delete-buffer');

test('typeFollowUp on tmux: the text goes to a buffer on stdin, is pasted raw into the pane, read back, then Enter; nothing but stdin holds the text', async () => {
  const { fx, r, f, sock } = await tmuxFollowRig();
  try {
    const text = '-n first line\nsecond line;';
    r.clock.on(1_000, () => r.transcript.add(human(text)));
    assert.deepEqual(await typeFollowUp(f, text, r.deps), { kind: 'ok', lines: [TYPED] });
    const calls = fx.calls();
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 3)), [...TYPING, 'send-keys'].map((sub) => ['-S', sock, sub]));
    const load = calls[0]!;
    const buffer = load.argv[load.argv.indexOf('-b') + 1]!;
    assert.match(buffer, /^maitre-[0-9a-f]{8,}$/);
    assert.deepEqual(load.argv.slice(3), ['-b', buffer, '-']);
    assert.equal(load.stdin, text, 'the text arrives on stdin, byte for byte');
    assert.deepEqual(calls[1]!.argv.slice(3), ['-p', '-e', '-t', '%3']);
    assert.deepEqual(calls[2]!.argv.slice(3), ['-p', '-t', '%3', '#{pane_in_mode} #{pane_tty} #{pane_pid}'], 'one display-message for the mode and the binding');
    assert.equal(calls[calls.findIndex((c) => c.argv[2] === 'paste-buffer') - 1]!.argv[2], 'display-message', 'the binding is the call right before the paste');
    assert.deepEqual(calls[3]!.argv.slice(3), ['-r', '-d', '-b', buffer, '-t', '%3']);
    assert.deepEqual(calls[4]!.argv.slice(3), ['-p', '-e', '-t', '%3'], 'the box is read back before Enter');
    assert.deepEqual(calls[5]!.argv.slice(3), calls[2]!.argv.slice(3), 'the binding again, right before Enter');
    assert.deepEqual(calls[6]!.argv.slice(3), ['-t', '%3', 'Enter']);
    for (const c of calls) assert.ok(!c.argv.some((a) => a.includes('first line') || a.includes('second line')), `no argv holds the text: ${c.argv.join(' ')}`);
    assert.ok(r.clock.t - NOW < 4_000, 'confirmed before the window ended');
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: two sends use two buffers', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    r.transcript.add(human('a'));
    r.clock.on(100, () => r.transcript.add(human('a')));
    await typeFollowUp(f, 'a', r.deps);
    fx.setScreen(box());
    await typeFollowUp(f, 'a', r.deps);
    const names = fx.calls().filter((c) => c.argv[2] === 'load-buffer').map((c) => c.argv[c.argv.indexOf('-b') + 1]);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: a grey suggestion on the prompt line is not a draft, and a vim INSERT line is no refusal', async () => {
  for (const screen of [suggestionBox('Try "refactor <filepath>"'), `${box()}  -- INSERT --\n`]) {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      fx.setScreen(screen);
      r.clock.on(500, () => r.transcript.add(human(TEXT)));
      assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
      assert.deepEqual(fx.subs(), [...TYPING, 'send-keys']);
    } finally {
      fx.cleanup();
    }
  }
});

const refused = (message: string, status = 409): FollowUp => ({ kind: 'refused', status, message });

test('typeFollowUp on tmux refuses, and sends nothing, for each check that fails', async () => {
  const env = (sock: string) => ({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' });
  const cases: [string, (r: Rig, fx: FakeTmux, sock: string) => void, string, string, string[]][] = [
    ['busy', (r, _fx, s) => void (r.registry = idleNow(env(s), { status: 'busy' })), TEXT, REFUSE_BUSY, []],
    ['shell', (r, _fx, s) => void (r.registry = idleNow(env(s), { status: 'shell' })), TEXT, REFUSE_BUSY, []],
    ['unknown status', (r, _fx, s) => void (r.registry = idleNow(env(s), { status: 'unknown' })), TEXT, REFUSE_BUSY, []],
    ['waiting', (r, _fx, s) => void (r.registry = idleNow(env(s), { status: 'waiting', waitingFor: 'permission prompt' })), TEXT, REFUSE_WAITING, []],
    ['idle but waitingFor set', (r, _fx, s) => void (r.registry = idleNow(env(s), { waitingFor: 'input needed' })), TEXT, REFUSE_WAITING, []],
    ['the registry no longer lists it', (r) => void (r.registry = undefined), TEXT, NOT_RUNNING, []],
    ['two live processes now', (r, _fx, s) => void (r.registry = idleNow(env(s), { pids: 2 })), TEXT, CANNOT_MESSAGE, []],
    ['another pid holds the id now', (r, _fx, s) => void (r.registry = idleNow(env(s), { pid: 4243 })), TEXT, NOT_RUNNING, []],
    ['the same pid, another process', (r, _fx, s) => void (r.registry = idleNow(env(s), { procStart: '101' })), TEXT, NOT_RUNNING, []],
    ['its environment names no pane now', (r) => void (r.registry = idleNow({})), TEXT, CANNOT_MESSAGE, []],
    ['a block in the store', (r) => void (r.blocked = true), TEXT, REFUSE_WAITING, []],
    ['pane in a mode', (_r, fx) => fx.setInMode('1'), TEXT, REFUSE_IN_MODE, READ_ONLY],
    ['the pane is on another terminal', (_r, fx) => fx.setPane('/dev/pts/8', CLAUDE_PID), TEXT, REFUSE_PANE, READ_ONLY],
    ['the pane runs another process', (_r, fx) => fx.setPane(PTS, 999), TEXT, REFUSE_PANE, READ_ONLY],
    ['an answer that is no pane facts', (_r, fx) => fx.setPane('', 'x y'), TEXT, REFUSE_PANE, READ_ONLY],
    ['claude is stopped', (r) => void (r.procs[CLAUDE_PID] = claudeProc({ state: 'T' })), TEXT, REFUSE_FOREGROUND, READ_ONLY],
    ['claude is traced', (r) => void (r.procs[CLAUDE_PID] = claudeProc({ state: 't' })), TEXT, REFUSE_FOREGROUND, READ_ONLY],
    ['another group holds the terminal', (r) => void (r.procs[CLAUDE_PID] = claudeProc({ tpgid: 5000 })), TEXT, REFUSE_FOREGROUND, READ_ONLY],
    ['claude unreadable', (r) => void delete r.procs[CLAUDE_PID], TEXT, REFUSE_PANE, READ_ONLY],
    ['another process under claude’s pid', (r) => void (r.procs[CLAUDE_PID] = claudeProc({ start: '999' })), TEXT, NOT_RUNNING, READ_ONLY],
    ['no stat fields', (r) => void (r.procs[CLAUDE_PID] = claudeProc({ state: undefined })), TEXT, REFUSE_PANE, READ_ONLY],
    ['a half-typed draft', (_r, fx) => fx.setScreen(box('my own half-typed')), TEXT, REFUSE_DRAFT, ['capture-pane']],
    ['no input box on screen', (_r, fx) => fx.setScreen(' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n'), TEXT, REFUSE_PROMPT_UNKNOWN, ['capture-pane']],
    ['a leading !', () => {}, '!rm -rf x', REFUSE_BANG, []],
    ['a leading ! after spaces', () => {}, '  !ls', REFUSE_BANG, []],
    ['a carriage return', () => {}, 'one\rtwo', REFUSE_CR, []],
    ['a trailing backslash', () => {}, 'one two\\', REFUSE_BACKSLASH, []],
    ['a trailing backslash before a newline', () => {}, 'one two\\\n', REFUSE_BACKSLASH, []],
    ['a leading /', () => {}, '/compact', REFUSE_SLASH, []],
    ['a leading #', () => {}, '# remember this', REFUSE_MODE_KEY, []],
    ['a leading # after spaces', () => {}, '  #x', REFUSE_MODE_KEY, []],
    ['a leading ?', () => {}, '?', REFUSE_MODE_KEY, []],
    ['hidden characters', () => {}, 'a‮b', REFUSE_HIDDEN, []],
  ];
  for (const [name, setup, text, message, expected] of cases) {
    const { fx, r, f, sock } = await tmuxFollowRig();
    try {
      setup(r, fx, sock);
      assert.deepEqual(await typeFollowUp(f, text, r.deps), refused(message, [REFUSE_BANG, REFUSE_CR, REFUSE_BACKSLASH, REFUSE_SLASH, REFUSE_MODE_KEY, REFUSE_HIDDEN].includes(message) ? 400 : 409), name);
      assert.deepEqual(paneSubs(fx), expected, `${name}: only reads, never a keystroke`);
      assert.equal(fx.subs().includes('load-buffer'), fx.subs().includes('delete-buffer'), `${name}: a loaded buffer is deleted`);
    } finally {
      fx.cleanup();
    }
  }
});

test('typeFollowUp on tmux: the pane may run a shell that runs claude, and the walk up stops at a loop', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    r.procs[CLAUDE_PID] = claudeProc({ ppid: 4000 });
    r.procs[4000] = claudeProc({ ppid: 3000, exe: '/bin/bash' });
    fx.setPane(PTS, 3000);
    r.procs[3000] = claudeProc({ ppid: 1, exe: '/bin/bash' });
    r.clock.on(100, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] }, 'the pane’s process is claude’s grandparent');
  } finally {
    fx.cleanup();
  }
  const loop = await tmuxFollowRig();
  try {
    loop.r.procs[CLAUDE_PID] = claudeProc({ ppid: 4000 });
    loop.r.procs[4000] = claudeProc({ ppid: CLAUDE_PID });
    loop.fx.setPane(PTS, 77);
    assert.deepEqual(await typeFollowUp(loop.f, TEXT, loop.r.deps), refused(REFUSE_PANE));
    assert.deepEqual(paneSubs(loop.fx), READ_ONLY);
  } finally {
    loop.fx.cleanup();
  }
});

test('typeFollowUp: the target is rebuilt from the environment the registry’s process has now', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    const sock = await tmuxSocket();
    r.registry = idleNow({ TMUX: `${sock},77,0`, TMUX_PANE: '%5' });
    r.clock.on(100, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
    for (const c of fx.calls()) assert.equal(c.argv[1], sock, 'the socket of the fresh environment');
    assert.ok(fx.calls().filter((c) => c.argv[2] !== 'load-buffer').every((c) => c.argv.includes('%5')), 'the pane of the fresh environment');
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: Enter only when the box holds exactly the text and the session is still idle', async () => {
  const cases: [string, (r: Rig, fx: FakeTmux, sock: string) => void][] = [
    ['vim NORMAL mode: the letters were motions, the box is still empty', (_r, fx) => fx.setAfterPaste(box())],
    ['the box holds other text', (_r, fx) => fx.setAfterPaste(box('ok, go ahead with the second'))],
    ['a dialog replaced the box', (_r, fx) => fx.setAfterPaste(' Do you want to proceed?\n   1. Yes\n   2. No\n')],
    ['no ❯ on screen', (_r, fx) => fx.setAfterPaste(box(TEXT).replace('❯', '>'))],
    ['the registry says waiting by now', (r, fx, s) => void (r.registry = () => idleNow({ TMUX: `${s},77,0`, TMUX_PANE: '%3' }, fx.subs().includes('paste-buffer') ? { status: 'waiting', waitingFor: 'permission prompt' } : {}))],
    ['the registry says busy by now', (r, fx, s) => void (r.registry = () => idleNow({ TMUX: `${s},77,0`, TMUX_PANE: '%3' }, fx.subs().includes('paste-buffer') ? { status: 'busy' } : {}))],
    ['the registry lost it by now', (r, fx, s) => void (r.registry = () => (fx.subs().includes('paste-buffer') ? undefined : idleNow({ TMUX: `${s},77,0`, TMUX_PANE: '%3' })))],
    ['a block arrived meanwhile', (r, fx) => void (fx.setAfterPaste(box(TEXT)), (r.deps.blocked = () => fx.subs().includes('paste-buffer')))],
  ];
  for (const [name, setup] of cases) {
    const { fx, r, f, sock } = await tmuxFollowRig();
    try {
      setup(r, fx, sock);
      assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] }, name);
      assert.deepEqual(fx.subs(), TYPING.slice(0, -1), `${name}: no Enter`);
    } finally {
      fx.cleanup();
    }
  }
  const wrapped = await tmuxFollowRig();
  try {
    wrapped.fx.setAfterPaste(box(`${TEXT.slice(0, 12)}\n  ${TEXT.slice(12)}`));
    wrapped.r.clock.on(100, () => wrapped.r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(wrapped.f, TEXT, wrapped.r.deps), { kind: 'ok', lines: [TYPED] }, 'a text wrapped over two lines is the same text');
  } finally {
    wrapped.fx.cleanup();
  }
});

test('typeFollowUp on tmux: the binding is checked right before the paste and again right before Enter', async () => {
  const stopped = claudeProc({ state: 'T' });
  const before = await tmuxFollowRig();
  try {
    // Claude is suspended once the box was read for a draft: the binding check, the last call before the paste, sees it.
    before.r.deps.proc = { read: (pid) => (before.fx.subs().includes('capture-pane') && pid === CLAUDE_PID ? stopped : before.r.procs[pid]) };
    assert.deepEqual(await typeFollowUp(before.f, TEXT, before.r.deps), refused(REFUSE_FOREGROUND));
    assert.ok(!before.fx.subs().includes('paste-buffer'), 'no paste');
    assert.ok(before.fx.subs().includes('delete-buffer'), 'the loaded buffer is deleted');
  } finally {
    before.fx.cleanup();
  }
  const after = await tmuxFollowRig();
  try {
    // Claude is suspended once the text is pasted: the check before Enter sees it.
    after.r.deps.proc = { read: (pid) => (after.fx.subs().includes('paste-buffer') && pid === CLAUDE_PID ? stopped : after.r.procs[pid]) };
    assert.deepEqual(await typeFollowUp(after.f, TEXT, after.r.deps), { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] });
    assert.deepEqual(after.fx.subs(), TYPING, 'no Enter');
  } finally {
    after.fx.cleanup();
  }
  const moved = await tmuxFollowRig();
  try {
    // The pane runs something else by the time of the paste.
    moved.r.deps.proc = { read: (pid) => moved.r.procs[pid] };
    const pane = moved.fx;
    const read = moved.r.deps.registry;
    moved.r.deps.registry = () => (pane.subs().includes('capture-pane') ? undefined : read());
    assert.deepEqual(await typeFollowUp(moved.f, TEXT, moved.r.deps), refused(NOT_RUNNING), 'the registry is read again after the draft check');
    assert.ok(!pane.subs().includes('paste-buffer'), 'no paste');
  } finally {
    moved.fx.cleanup();
  }
});

test('typeFollowUp refuses a desktop session, a plain terminal, two pids and a target that fails its rules, before any call', async () => {
  const fx = fakeTmux();
  try {
    const r = rig({ PATH: fx.bin });
    const sock = await tmuxSocket();
    const tmuxEnv = { TMUX: `${sock},77,0`, TMUX_PANE: '%3' } as const;
    const bad: [string, OutsideSession][] = [
      ['desktop', facts(tmuxEnv, { host: 'desktop', entrypoint: 'claude-desktop' })],
      ['terminal', facts({}, { host: 'terminal' })],
      ['two pids', facts(tmuxEnv, { host: 'tmux', pids: 2 })],
      ['no pane', facts({ TMUX: `${sock},77,0` }, { host: 'tmux' })],
      ['a socket of another owner', facts(tmuxEnv, { host: 'tmux' })],
    ];
    for (const [name, f] of bad) {
      const deps = name === 'a socket of another owner' ? { ...r.deps, uid: UID + 1 } : r.deps;
      assert.deepEqual(await typeFollowUp(f, TEXT, deps), refused(CANNOT_MESSAGE), name);
    }
    assert.deepEqual(fx.calls(), [], 'no tmux call at all');
  } finally {
    fx.cleanup();
  }
});

test('followUpKey names the pane, not the session', async () => {
  const sock = await tmuxSocket();
  const env = { TMUX: `${sock},77,0`, TMUX_PANE: '%3' };
  assert.equal(followUpKey(facts(env, { host: 'tmux' }), UID), `tmux:${sock}:%3`);
  assert.equal(followUpKey(facts(env, { host: 'tmux', session: '0a1b2c3d-0000-4000-8000-000000000009', pid: 9 }), UID), `tmux:${sock}:%3`);
  assert.equal(followUpKey(facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' }), UID), 'herdr:maitre-other:w2:p1');
  assert.equal(followUpKey(facts({}, { host: 'terminal' }), UID), undefined);
});

test('typeFollowUp: delivery is confirmed by the transcript alone', async () => {
  const seen = async (arrange: (r: Rig) => void): Promise<{ res: FollowUp; r: Rig; enters: number }> => {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      arrange(r);
      const res = await typeFollowUp(f, TEXT, r.deps);
      return { res, r, enters: fx.calls().filter((c) => c.argv[2] === 'send-keys').length };
    } finally {
      fx.cleanup();
    }
  };
  const ok = { kind: 'ok', lines: [TYPED] };
  const unconfirmed = { kind: 'ok', lines: [TYPED_UNCONFIRMED] };

  const byTranscript = await seen((r) => r.clock.on(1_500, () => r.transcript.add(human(TEXT))));
  assert.deepEqual(byTranscript.res, ok);
  assert.ok(byTranscript.r.clock.t - NOW >= 1_500 && byTranscript.r.clock.t - NOW < 2_500, 'it stops waiting once the line is there');

  const byArrayContent = await seen((r) => r.clock.on(300, () => r.transcript.add(human('', { message: { role: 'user', content: [{ type: 'text', text: TEXT }] } }))));
  assert.deepEqual(byArrayContent.res, ok);

  const trimmed = await seen((r) => r.clock.on(300, () => r.transcript.add(human(`${TEXT}\n`))));
  assert.deepEqual(trimmed.res, ok, 'compared trimmed: a trailing newline is the same text');

  const nothing = await seen(() => {});
  assert.deepEqual(nothing.res, unconfirmed);
  assert.ok(nothing.r.clock.t - NOW >= 4_000, 'it waited the whole window');
  assert.equal(nothing.enters, 1, 'Enter is never pressed again');

  const before = await seen((r) => r.transcript.lines.push(JSON.stringify(human(TEXT))));
  assert.deepEqual(before.res, unconfirmed, 'the same text sent earlier is not this delivery');


  const peer = await seen((r) => r.clock.on(100, () => r.transcript.add(human(TEXT, { origin: { kind: 'peer', from: 'unknown' }, promptSource: 'system' }))));
  assert.deepEqual(peer.res, unconfirmed, 'a peer message with the same text is not the user');

  const meta = await seen((r) => r.clock.on(100, () => r.transcript.add(human(TEXT, { isMeta: true }))));
  assert.deepEqual(meta.res, unconfirmed);

  const other = await seen((r) => r.clock.on(100, () => r.transcript.add(human(`${TEXT} and more`))));
  assert.deepEqual(other.res, unconfirmed, 'only the exact text counts');

  const assistant = await seen((r) => r.clock.on(100, () => r.transcript.add({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: TEXT }] } })));
  assert.deepEqual(assistant.res, unconfirmed);
});

test('typeFollowUp: the confirmation window starts after the typing, however long the typing took', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    const plain = r.deps.now!;
    r.deps.now = () => plain() + (fx.subs().includes('send-keys') ? 10_000 : 0);
    r.clock.on(500, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp: with no transcript to confirm by, nothing is typed; a transcript that moves is never read from its start', async () => {
  for (const reader of [
    { path: () => undefined, size: () => 0, since: () => [] },
    { path: () => '/t/x.jsonl', size: () => -1, since: () => [] },
  ] satisfies TranscriptReader[]) {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      r.deps.transcript = reader;
      assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'notSent', lines: [NO_TRANSCRIPT] });
      assert.deepEqual(fx.subs(), [], 'not even a read of the pane');
    } finally {
      fx.cleanup();
    }
  }
  const { fx, r, f } = await tmuxFollowRig();
  try {
    let path = '/t/old.jsonl';
    const asked: [string, number][] = [];
    r.deps.transcript = { path: () => path, size: () => 7, since: (p, from) => (asked.push([p, from]), p === '/t/new.jsonl' ? [JSON.stringify(human(TEXT))] : []) };
    r.clock.on(300, () => void (path = '/t/new.jsonl'));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED_UNCONFIRMED] });
    assert.ok(asked.length > 0 && asked.every(([p, from]) => p === '/t/old.jsonl' && from === 7), 'only the file and offset found before typing');
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: a failed load or paste types nothing; a failed Enter says the text is in the terminal', async () => {
  for (const sub of ['load-buffer', 'paste-buffer']) {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      fx.failOn(sub);
      assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), refused(NOT_TYPED, 502), sub);
      assert.ok(!fx.subs().includes('send-keys'), `${sub}: no Enter`);
    } finally {
      fx.cleanup();
    }
  }
  const { fx, r, f } = await tmuxFollowRig();
  try {
    fx.failOn('send-keys');
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'notSent', lines: [NOT_SUBMITTED] });
    assert.ok(r.clock.t === NOW, 'it does not wait for a delivery that cannot come');
  } finally {
    fx.cleanup();
  }
  const lost = await tmuxFollowRig();
  try {
    lost.fx.hangOn('paste-buffer');
    assert.deepEqual(await typeFollowUp(lost.f, TEXT, lost.r.deps), { kind: 'notSent', lines: [MAYBE_TYPED] }, 'a paste killed at the timeout may be in the box');
    assert.ok(!lost.fx.subs().includes('send-keys'), 'no Enter');
  } finally {
    lost.fx.cleanup();
  }
  const late = await tmuxFollowRig();
  try {
    late.fx.hangOn('send-keys');
    assert.deepEqual(await typeFollowUp(late.f, TEXT, late.r.deps), { kind: 'ok', lines: [TYPED_UNCONFIRMED] }, 'an Enter killed at the timeout may have gone: it is checked');
    assert.ok(late.r.clock.t - NOW >= 4_000, 'it waited the window');
  } finally {
    late.fx.cleanup();
  }
  const gone = await tmuxFollowRig();
  try {
    gone.fx.failOn('display-message');
    assert.deepEqual(await typeFollowUp(gone.f, TEXT, gone.r.deps), refused(NOT_RUNNING));
    assert.deepEqual(paneSubs(gone.fx), READ_ONLY);
  } finally {
    gone.fx.cleanup();
  }
});

const HERDR_ENV = { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK } as const;
const herdrFacts = (): OutsideSession => facts(HERDR_ENV, { host: 'herdr' });
const herdrRig = (): Rig => rig({}, HERDR_ENV);
type HerdrPane = { ws: string; agent: string; echo?: boolean; afterText?: string; shellPid?: number; fg?: number; screen?: string };
const herdrState = (pane: Partial<HerdrPane> = {}) => ({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle', echo: true, ...pane } } });
const herdrLog = (sb: { log: string }): string[][] => readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
const herdrSubs = (sb: { log: string }): string[] => herdrLog(sb).map((a) => `${a[2]} ${a[3]}`);
const HERDR_TYPING = ['agent get', 'pane read', 'pane process-info', 'pane send-text', 'pane read'];

test('typeFollowUp on herdr: checked, typed with send-text, read back, then Enter, all in the session the socket names', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState(herdrState());
    const r = herdrRig();
    const text = 'two\nlines;';
    r.clock.on(500, () => r.transcript.add(human(text)));
    assert.deepEqual(await typeFollowUp(herdrFacts(), text, r.deps), { kind: 'ok', lines: [TYPED] });
    const log = herdrLog(sb);
    assert.ok(log.every((a) => a[0] === '--session' && a[1] === 'maitre-other'), 'every call in the pane’s own session');
    assert.deepEqual(log.map((a) => a.slice(2)), [
      ['agent', 'get', 'w2:p1'],
      ['pane', 'read', 'w2:p1', '--source', 'visible', '--format', 'ansi'],
      ['pane', 'process-info', '--pane', 'w2:p1'],
      ['pane', 'send-text', 'w2:p1', text],
      ['pane', 'read', 'w2:p1', '--source', 'visible', '--format', 'ansi'],
      ['pane', 'process-info', '--pane', 'w2:p1'],
      ['pane', 'send-keys', 'w2:p1', 'enter'],
    ]);
  } finally {
    sb.restore();
  }
});

test('typeFollowUp on herdr refuses, and types nothing, for each check that fails', async () => {
  const sb = herdrSandbox();
  try {
    const cases: [string, Partial<HerdrPane> | undefined, (r: Rig) => void, string, string[]][] = [
      ['blocked', { agent: 'blocked' }, () => {}, REFUSE_WAITING, ['agent get']],
      ['working', { agent: 'working' }, () => {}, REFUSE_BUSY, ['agent get']],
      ['no agent', { agent: 'shell' }, () => {}, NOT_RUNNING, ['agent get', 'pane get']],
      ['the pane runs another process', { shellPid: 999 }, (r) => void (r.procs[999] = claudeProc({ ppid: 1 })), REFUSE_PANE, ['agent get', 'pane read', 'pane process-info']],
      ['the pane is on another terminal', { shellPid: 4000 }, (r) => void ((r.procs[CLAUDE_PID] = claudeProc({ ppid: 4000 })), (r.procs[4000] = claudeProc({ stdin: '/dev/pts/8' }))), REFUSE_PANE, ['agent get', 'pane read', 'pane process-info']],
      ['another group in front, as herdr says', { fg: 5000 }, () => {}, REFUSE_FOREGROUND, ['agent get', 'pane read', 'pane process-info']],
      ['claude stopped', undefined, (r) => void (r.procs[CLAUDE_PID] = claudeProc({ state: 'T' })), REFUSE_FOREGROUND, ['agent get', 'pane read', 'pane process-info']],
      ['a draft', { screen: box('half typed') }, () => {}, REFUSE_DRAFT, ['agent get', 'pane read']],
      ['no input box', { screen: '$ \n' }, () => {}, REFUSE_PROMPT_UNKNOWN, ['agent get', 'pane read']],
      ['the registry says busy', undefined, (r) => void (r.registry = idleNow(HERDR_ENV, { status: 'busy' })), REFUSE_BUSY, []],
      ['a block in the store', undefined, (r) => void (r.blocked = true), REFUSE_WAITING, []],
    ];
    for (const [name, pane, setup, message, expected] of cases) {
      sb.setState(herdrState(pane));
      rmSync(sb.log, { force: true });
      const r = herdrRig();
      setup(r);
      assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), refused(message), name);
      assert.deepEqual(existsSync(sb.log) ? herdrSubs(sb) : [], expected, `${name}: reads only`);
    }
  } finally {
    sb.restore();
  }
});

test('typeFollowUp on herdr: the binding is checked right before send-text and again right before Enter', async () => {
  const sb = herdrSandbox();
  try {
    const stopped = claudeProc({ state: 'T' });
    sb.setState(herdrState());
    const r = herdrRig();
    // Claude is suspended once the box was read: the check right before send-text sees it.
    r.deps.proc = { read: (pid) => (existsSync(sb.log) && herdrSubs(sb).includes('pane read') && pid === CLAUDE_PID ? stopped : r.procs[pid]) };
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), refused(REFUSE_FOREGROUND));
    assert.ok(!herdrSubs(sb).includes('pane send-text'), 'nothing typed');
    assert.deepEqual(herdrSubs(sb), ['agent get', 'pane read', 'pane process-info'], 'the binding is checked after the box was read');

    sb.setState(herdrState());
    rmSync(sb.log, { force: true });
    const r2 = herdrRig();
    r2.deps.proc = { read: (pid) => (existsSync(sb.log) && herdrSubs(sb).includes('pane send-text') && pid === CLAUDE_PID ? stopped : r2.procs[pid]) };
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r2.deps), { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] });
    assert.deepEqual(herdrSubs(sb), [...HERDR_TYPING, 'pane process-info'], 'no Enter');
    const subs = herdrSubs(sb);
    assert.equal(subs[subs.indexOf('pane send-text') - 1], 'pane process-info', 'the binding is the call right before send-text');
  } finally {
    sb.restore();
  }
});

test('typeFollowUp on herdr: Enter only when the box holds exactly the text', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState(herdrState({ afterText: box() }));
    const r = herdrRig();
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] });
    assert.deepEqual(herdrSubs(sb), HERDR_TYPING, 'no Enter');
  } finally {
    sb.restore();
  }
});

test('typeFollowUp on herdr: a leading - is refused, # and ? too, before any call', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState(herdrState());
    for (const [text, message] of [['-n go', REFUSE_DASH], ['  --help', REFUSE_DASH], ['#x', REFUSE_MODE_KEY], ['?', REFUSE_MODE_KEY]] as const) {
      assert.deepEqual(await typeFollowUp(herdrFacts(), text, herdrRig().deps), refused(message, 400), text);
    }
    assert.equal(existsSync(sb.log), false, 'no herdr call');
  } finally {
    sb.restore();
  }
});

// A herdr first on PATH that runs the sandbox's fake, except for the subcommand named, which it kills with SIGKILL.
function herdrKilledOn(sb: { bin: string }, sub: string): () => void {
  const dir = tmp();
  writeExe(join(dir, 'herdr'), `#!/bin/sh\ncase "$4" in ${sub}) kill -9 $$ ;; esac\nexec "${join(sb.bin, 'herdr')}" "$@"\n`);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${saved}`;
  return () => void (process.env.PATH = saved);
}

test('typeFollowUp on herdr: what each error means for what was sent', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState(herdrState());
    let undo = herdrKilledOn(sb, 'send-text');
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, herdrRig().deps), { kind: 'notSent', lines: [NOT_TYPED] }, 'herdr killed, not at a timeout: nothing was sent');
    undo();
    assert.ok(!herdrSubs(sb).includes('pane send-keys'));

    sb.setState(herdrState());
    process.env.FAKE_HERDR_SEND_TEXT_FAIL = '1';
    const r = herdrRig();
    r.clock.on(100, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), { kind: 'ok', lines: [TYPED] }, 'an error herdr answered after typing: the read-back decides');
    delete process.env.FAKE_HERDR_SEND_TEXT_FAIL;

    sb.setState(herdrState());
    process.env.FAKE_HERDR_FAIL_pane_send_keys = 'odd';
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, herdrRig().deps), { kind: 'notSent', lines: [NOT_SUBMITTED] }, 'an Enter herdr refused, not at a timeout');
    delete process.env.FAKE_HERDR_FAIL_pane_send_keys;

    sb.setState(herdrState());
    process.env.MAITRE_HERDR_TIMEOUT_MS = '4000';
    process.env.FAKE_HERDR_HANG_pane_send_keys = '1';
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, herdrRig().deps), { kind: 'ok', lines: [TYPED_UNCONFIRMED] }, 'an Enter killed at the timeout may have gone: it is checked');
    delete process.env.FAKE_HERDR_HANG_pane_send_keys;
    sb.setState(herdrState());
    undo = herdrKilledOn(sb, 'process-info');
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, herdrRig().deps), refused(REFUSE_PROMPT_UNKNOWN), 'a check that fails types nothing');
    undo();
  } finally {
    delete process.env.MAITRE_HERDR_TIMEOUT_MS;
    sb.restore();
  }
});

test('fileTranscript reads only the session’s own regular file under the projects folder, past the offset', async () => {
  const home = tmp();
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const dir = join(home, '.claude', 'projects', '-w-api');
  mkdirSync(dir, { recursive: true });
  const own = join(dir, `${SESSION}.jsonl`);
  writeFileSync(own, 'one\ntwo\n');
  const t = fileTranscript(() => own, SESSION, env);
  assert.equal(t.size(own), 8);
  assert.deepEqual(t.since(own, 4), ['two', '']);
  const outside = join(home, `${SESSION}.jsonl`);
  writeFileSync(outside, 'x\n');
  assert.equal(t.size(outside), -1, 'outside the projects folder');
  assert.deepEqual(t.since(outside, 0), []);
  const other = join(dir, '0a1b2c3d-0000-4000-8000-0000000000aa.jsonl');
  writeFileSync(other, 'x\n');
  assert.equal(t.size(other), -1, 'another session’s file');
  const linked = join(home, '.claude', 'projects', '-w-link');
  mkdirSync(linked);
  symlinkSync(outside, join(linked, `${SESSION}.jsonl`));
  assert.equal(t.size(join(linked, `${SESSION}.jsonl`)), -1, 'a link to a file elsewhere');
  const fifoDir = join(home, '.claude', 'projects', '-w-fifo');
  mkdirSync(fifoDir);
  execFileSync('mkfifo', [join(fifoDir, `${SESSION}.jsonl`)]);
  assert.equal(t.size(join(fifoDir, `${SESSION}.jsonl`)), -1, 'a FIFO is never opened to block');
  assert.deepEqual(t.since(join(fifoDir, `${SESSION}.jsonl`), 0), []);
});

test('the strings the lounge says', () => {
  assert.equal(TYPED, 'typed into the terminal as you; the session received it');
  assert.equal(TYPED_UNCONFIRMED, 'typed into the terminal, but the session has not shown it yet; check the session');
});
